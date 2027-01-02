import { useCallback, useEffect, useRef } from 'react';
import {
  applyFolderDeltaSession,
  openFileSession,
  openFolderSession,
  replaceSessionImages,
  closeFolderSession,
  type FolderSessionSnapshot,
} from '../services/folderSession';
import { getCurrentWindow } from '@tauri-apps/api/window';
import type { ImageFile } from '../types/image';
import {
  readFolderIndex,
  refreshFolderIndex,
  scanFolder,
  type FolderWatcherChange,
} from '../services/tauriCommands';
import { invalidateImageAsset } from '../services/imageAssetCache';
import { invalidateThumbnail } from '../services/thumbnailCache';
import { sortImages } from '../services/imageSorting';
import { rememberRecentFolder } from '../types/settings';
import type { CurationFilter } from '../services/curationFilter';
import {
  beginFolderOpenTelemetry,
  clearPendingFolderOpenTelemetry,
  measurePerformanceSpan,
  recordFolderOpenBackgroundRefreshTelemetry,
  recordFolderOpenIndexReadTelemetry,
  recordFolderOpenReconcileTelemetry,
  recordFolderOpenSourceTelemetry,
  setNextImageSelectionKind,
} from '../services/performanceTelemetry';
import { getPersistedMarkedPathsForFolder } from '../services/markedSelectionPersistence';
import {
  beginMarkedSelectionHydration,
  completeMarkedSelectionHydration,
  isMarkedSelectionHydrated,
} from '../services/markedSelectionHydration';
import { useViewerStore } from '../state/viewerStore';
import { useSettingsStore } from '../state/settingsStore';
import { useShallow } from 'zustand/react/shallow';
import { useCurationStore } from '../state/curationStore';
import { mainWindowTitle } from '../services/windowTitle';
import { playBoundaryBeep } from '../services/boundaryFeedback';
import { useFolderWatcherLifecycle } from './useFolderWatcherLifecycle';

const pendingSessionRefreshIds = new Set<string>();
const pendingSettingsHydrationFolders = new Set<string>();

function normalizeHydrationFolderKey(folderPath: string | null | undefined): string | null {
  const trimmed = folderPath?.trim();
  if (!trimmed) return null;
  return /^[a-z]:[\\/]|^\\\\/i.test(trimmed) ? trimmed.replace(/\\/g, '/').toLowerCase() : trimmed;
}

function resetPendingMarkedSelectionHydration(folderPath: string) {
  beginMarkedSelectionHydration(folderPath);
  const hydrationKey = normalizeHydrationFolderKey(folderPath);
  if (hydrationKey) {
    pendingSettingsHydrationFolders.delete(hydrationKey);
  }
}

function syncFolderCuration(images: ImageFile[], replace: boolean) {
  void useCurationStore
    .getState()
    .loadCuration(
      images.map((image) => image.path),
      replace ? { replace: true } : undefined
    )
    .catch(() => undefined);
}

function reportFolderRefreshError(err: unknown, setError: (message: string) => void) {
  console.error('Failed to refresh folder:', err);
  if (isSessionInvalidationError(err)) {
    useViewerStore.getState().reset();
    setError(`Folder session unavailable. Reopen the folder to continue: ${err}`);
    return;
  }
  setError(`Failed to refresh folder: ${err}`);
}

function toDeltaChanges(changes: FolderWatcherChange[]) {
  return changes.map((change) => ({
    kind: change.kind,
    path: change.path,
    ...(change.oldPath ? { oldPath: change.oldPath } : {}),
  }));
}

async function openValidatedFileSnapshot(
  filePath: string | undefined,
  isCurrent: () => boolean
): Promise<{ snapshot: FolderSessionSnapshot; resolvedPath: string } | null> {
  const snapshot = await openFileSession(filePath);
  if (!snapshot) return null;
  const resolvedPath = isCurrent() ? resolveSnapshotFilePath(snapshot) : undefined;
  if (!resolvedPath) {
    await discardOpenedSession(snapshot);
    return null;
  }
  return { snapshot, resolvedPath };
}

async function applyLoadedFileSession(
  snapshot: FolderSessionSnapshot,
  filePath: string,
  scanInBackground: boolean,
  setCurrentImage: (path: string, index: number) => void,
  setViewMode: (mode: 'viewer' | 'grid' | 'compare') => void
) {
  resetPendingMarkedSelectionHydration(snapshot.folderPath);
  useViewerStore.getState().setSession(snapshot);
  setNextImageSelectionKind(scanInBackground ? 'startup-open' : 'open-image');
  const selectedIndex = Math.max(
    0,
    snapshot.images.findIndex((image) => image.path === filePath)
  );
  setCurrentImage(filePath, selectedIndex);
  setViewMode('viewer');
  const fileName = filePath.replace(/\\/g, '/').split('/').pop() || 'LightFrame';
  await getCurrentWindow().setTitle(mainWindowTitle(fileName));
}

function isPendingSessionRefresh(sessionId: string | null | undefined): boolean {
  return Boolean(sessionId && pendingSessionRefreshIds.has(sessionId));
}

function normalizePathKey(path: string): string {
  return path;
}

const isWindowsLikePath = (path: string): boolean => /^[a-z]:[\\/]|^\\\\/i.test(path);
const windowsLookupKey = (path: string): string => path.replace(/\\/g, '/').toLowerCase();

function createCanonicalPathResolver(
  paths: Iterable<string>
): (rawPath: string) => string | undefined {
  const exactPaths = new Set<string>();
  const windowsAliases = new Map<string, string | null>();
  for (const path of paths) {
    exactPaths.add(path);
    if (isWindowsLikePath(path)) {
      const alias = windowsLookupKey(path);
      const previous = windowsAliases.get(alias);
      windowsAliases.set(alias, previous === undefined || previous === path ? path : null);
    }
  }
  return (rawPath: string) => {
    if (exactPaths.has(rawPath)) return rawPath;
    if (!isWindowsLikePath(rawPath)) return undefined;
    const resolved = windowsAliases.get(windowsLookupKey(rawPath));
    return resolved ?? undefined;
  };
}

function collectWatcherDeltaPaths(
  changes: FolderWatcherChange[],
  previousImagesByPath: Map<string, ImageFile>,
  sortedImages: ImageFile[]
): { invalidatedPaths: Set<string>; discoveredPaths: string[] } {
  const resolvePreviousPath = createCanonicalPathResolver(
    Array.from(previousImagesByPath.values(), (image) => image.path)
  );
  const resolveSortedPath = createCanonicalPathResolver(sortedImages.map((image) => image.path));

  const invalidatedPaths = new Set<string>();
  const addInvalidatedPath = (rawPath: string) => {
    const previousMatch = resolvePreviousPath(rawPath);
    const sortedMatch = resolveSortedPath(rawPath);
    if (previousMatch) invalidatedPaths.add(previousMatch);
    if (sortedMatch) invalidatedPaths.add(sortedMatch);
    if (!previousMatch && !sortedMatch) invalidatedPaths.add(rawPath);
  };

  const discoveredPaths = new Set<string>();
  for (const change of changes) {
    addInvalidatedPath(change.path);
    if (change.oldPath) addInvalidatedPath(change.oldPath);
    if (change.kind === 'added' || change.kind === 'renamed') {
      const canonicalPath = resolveSortedPath(change.path);
      if (canonicalPath) discoveredPaths.add(canonicalPath);
    }
  }

  return { invalidatedPaths, discoveredPaths: Array.from(discoveredPaths) };
}

function rememberOpenedFolder(folderPath: string) {
  const { settings, updateSettings } = useSettingsStore.getState();
  const recentFolders = rememberRecentFolder(settings, folderPath);
  if (recentFolders === settings.recentFolders) {
    return;
  }

  void updateSettings({ recentFolders });
}

function hasImageRecordChanged(previous: ImageFile, next: ImageFile): boolean {
  return previous.size_bytes !== next.size_bytes || previous.modified_at !== next.modified_at;
}

interface FolderRefreshSnapshot {
  activeFolderPath: string;
  previousImagePath: string | null;
  previousIndex: number;
  previousImagesByPath: Map<string, ImageFile>;
}

function getFolderRefreshSnapshot(): FolderRefreshSnapshot | null {
  const state = useViewerStore.getState();
  if (!state.folderPath) {
    return null;
  }

  return {
    activeFolderPath: state.folderPath,
    previousImagePath: state.currentImagePath,
    previousIndex: state.currentIndex,
    previousImagesByPath: new Map(
      (state.allImages.length > 0 ? state.allImages : state.images).map((image) => [
        normalizePathKey(image.path),
        image,
      ])
    ),
  };
}

function collectFullRefreshInvalidatedPaths(
  previousImagesByPath: Map<string, ImageFile>,
  refreshedImages: ImageFile[]
): Set<string> {
  const refreshedImagesByPath = new Map(
    refreshedImages.map((image) => [normalizePathKey(image.path), image])
  );
  const invalidatedPaths = new Set<string>();

  for (const previousImage of previousImagesByPath.values()) {
    if (!refreshedImagesByPath.has(normalizePathKey(previousImage.path))) {
      invalidatedPaths.add(previousImage.path);
    }
  }

  for (const refreshedImage of refreshedImages) {
    const previousImage = previousImagesByPath.get(normalizePathKey(refreshedImage.path));
    if (previousImage && hasImageRecordChanged(previousImage, refreshedImage)) {
      invalidatedPaths.add(refreshedImage.path);
    }
  }

  return invalidatedPaths;
}

function invalidateFolderRefreshAssets(
  invalidatedPaths: Set<string>,
  previousImagePath: string | null
) {
  for (const path of invalidatedPaths) {
    invalidateThumbnail(path);
    invalidateImageAsset(path);
  }

  if (previousImagePath && invalidatedPaths.has(previousImagePath)) {
    useViewerStore.setState({ cacheBuster: Date.now() });
  }
}

function getNow(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

const SESSION_INVALIDATION_PATTERN =
  /AUTHORITY_(SESSION_EXPIRED|ROOT_CHANGED|PATH_UNAVAILABLE|WINDOW_DENIED)|session_expired|folder session expired|root_changed|does not exist|no such file or directory|cannot find the (file|path)|not found|ENOENT|os error (2|3)\b/i;

function isSessionInvalidationError(error: unknown): boolean {
  return SESSION_INVALIDATION_PATTERN.test(String(error));
}

function resolveSnapshotFilePath(snapshot: FolderSessionSnapshot): string | undefined {
  return (
    snapshot.images.find((image) => image.image_id === snapshot.selectedImageId)?.path ??
    snapshot.images[0]?.path
  );
}

/** A superseded native open cannot replace the live viewer session. */
export async function discardOpenedSession(snapshot: FolderSessionSnapshot) {
  // A newer request may reuse this session; leave its installed identities intact.
  if (useViewerStore.getState().sessionId === snapshot.sessionId) return;
  await closeFolderSession(snapshot.sessionId, { discardOnly: true }).catch(() => undefined);
}

async function openCurrentFolderSession(folderPath: string | undefined, generation: number) {
  const snapshot = await openFolderSession(folderPath);
  if (snapshot && useViewerStore.getState().loadGeneration !== generation) {
    await discardOpenedSession(snapshot);
    return null;
  }
  return snapshot;
}

/** One request token covers native discovery, installation, title, and follow-up refresh. */
export function beginSessionIngress(isDisposed: () => boolean = () => false) {
  const generation = useViewerStore.getState().beginLoadGeneration();
  useViewerStore.getState().setFolderScanning(true);
  const isCurrent = () => !isDisposed() && useViewerStore.getState().loadGeneration === generation;
  return {
    isCurrent,
    cancel: () => {
      if (useViewerStore.getState().loadGeneration !== generation) return;
      useViewerStore.getState().beginLoadGeneration();
      useViewerStore.getState().setFolderScanning(false);
    },
  };
}

/** Applies backend-issued startup/drop snapshots without reopening display paths. */
export async function installOpenedSession(
  snapshot: FolderSessionSnapshot,
  ingress = beginSessionIngress()
) {
  if (!ingress.isCurrent()) {
    await discardOpenedSession(snapshot);
    return;
  }
  const state = useViewerStore.getState();
  const { sortOrder, sortDirection } = useSettingsStore.getState().settings;
  const sortedSnapshot =
    snapshot.images.length > 1
      ? { ...snapshot, images: sortImages(snapshot.images, sortOrder, sortDirection) }
      : snapshot;
  setNextImageSelectionKind('startup-open');
  beginMarkedSelectionHydration(sortedSnapshot.folderPath);
  const hydrationKey = normalizeHydrationFolderKey(sortedSnapshot.folderPath);
  if (hydrationKey) {
    pendingSettingsHydrationFolders.delete(hydrationKey);
  }
  if (sortedSnapshot.needsRefresh) {
    pendingSessionRefreshIds.add(sortedSnapshot.sessionId);
  } else {
    pendingSessionRefreshIds.delete(sortedSnapshot.sessionId);
  }
  state.setSession(sortedSnapshot);
  state.setViewMode('viewer');
  if (!sortedSnapshot.needsRefresh) {
    if (useSettingsStore.getState().isLoaded) {
      state.setMarkedPaths(
        getPersistedMarkedPathsForFolder(
          useSettingsStore.getState().settings,
          sortedSnapshot.folderPath
        )
      );
      completeMarkedSelectionHydration(sortedSnapshot.folderPath);
    } else if (hydrationKey) {
      pendingSettingsHydrationFolders.add(hydrationKey);
    }
  }
  rememberOpenedFolder(sortedSnapshot.folderPath);
  void useCurationStore
    .getState()
    .loadCuration(
      sortedSnapshot.images.map((image) => image.path),
      { replace: true }
    )
    .catch(() => undefined);
  if (!sortedSnapshot.images.length)
    state.setError('No supported images found in the selected folder');
  const selected = sortedSnapshot.images.find(
    (image) => image.image_id === sortedSnapshot.selectedImageId
  );
  if (!ingress.isCurrent()) {
    await discardOpenedSession(snapshot);
    return;
  }
  await getCurrentWindow().setTitle(
    mainWindowTitle(
      selected?.file_name ??
        `[Folder] ${sortedSnapshot.folderPath.replace(/\\/g, '/').split('/').pop()}`
    )
  );
  if (!ingress.isCurrent()) {
    await discardOpenedSession(snapshot);
    return;
  }
  state.setFolderScanning(false);
  if (sortedSnapshot.needsRefresh) window.dispatchEvent(new Event('lightframe-refresh-session'));
}

/** Hook for image navigation and file opening */
// fallow-ignore-next-line complexity -- preserve the v8.7.5 folder/navigation orchestration during rollback
export function useImageNavigation() {
  const emptyFolderOpenMessage = 'No supported images found in the selected folder';
  const {
    images,
    allImages,
    currentIndex,
    currentImagePath,
    folderPath,
    sessionId,
    isFolderScanning,
    setCurrentImage,
    setImages,
    setFolderPath,
    setFolderScanning,
    setCurrentIndex,
    prepareCurationFilter,
    setMarkedPaths,
    navigateNext,
    navigatePrev,
    navigateFirst,
    navigateLast,
    setError,
    beginLoadGeneration,
    setViewMode,
  } = useViewerStore(
    useShallow((state) => ({
      images: state.images,
      allImages: state.allImages,
      currentIndex: state.currentIndex,
      currentImagePath: state.currentImagePath,
      folderPath: state.folderPath,
      sessionId: state.sessionId,
      isFolderScanning: state.isFolderScanning,
      setCurrentImage: state.setCurrentImage,
      setImages: state.setImages,
      setFolderPath: state.setFolderPath,
      setFolderScanning: state.setFolderScanning,
      setCurrentIndex: state.setCurrentIndex,
      prepareCurationFilter: state.prepareCurationFilter,
      setMarkedPaths: state.setMarkedPaths,
      navigateNext: state.navigateNext,
      navigatePrev: state.navigatePrev,
      navigateFirst: state.navigateFirst,
      navigateLast: state.navigateLast,
      setError: state.setError,
      beginLoadGeneration: state.beginLoadGeneration,
      setViewMode: state.setViewMode,
    }))
  );

  const { sortOrder, sortDirection, autoRefreshFolder, settingsLoaded } = useSettingsStore(
    useShallow((state) => ({
      sortOrder: state.settings.sortOrder,
      sortDirection: state.settings.sortDirection,
      autoRefreshFolder: state.settings.autoRefreshFolder,
      settingsLoaded: state.isLoaded,
    }))
  );
  const isMainWindowRef = useRef(getCurrentWindow().label === 'main');
  const randomOrderRef = useRef<string[] | null>(null);
  const randomSortKeyRef = useRef<string | null>(null);
  const randomFolderRef = useRef<string | null>(null);
  const lastSortedRef = useRef<{
    source: ImageFile[];
    folderPath: string | null;
    sortKey: string;
  } | null>(null);

  const isCurrentGeneration = useCallback(
    (generation: number) => useViewerStore.getState().loadGeneration === generation,
    []
  );

  const sortSourceImages = allImages.length > 0 ? allImages : images;

  useEffect(() => {
    if (sortSourceImages.length === 0) return;

    const sortKey = `${sortOrder}:${sortDirection}`;
    if (
      lastSortedRef.current &&
      lastSortedRef.current.source === sortSourceImages &&
      lastSortedRef.current.folderPath === folderPath &&
      lastSortedRef.current.sortKey === sortKey
    ) {
      return;
    }

    if (randomFolderRef.current !== folderPath) {
      randomFolderRef.current = folderPath;
      randomOrderRef.current = null;
      randomSortKeyRef.current = null;
    }
    if (randomSortKeyRef.current !== sortKey) {
      randomSortKeyRef.current = sortKey;
      randomOrderRef.current = null;
    }

    const sorted = sortImages(sortSourceImages, sortOrder, sortDirection, randomOrderRef.current);
    if (sortOrder === 'random' && randomOrderRef.current === null) {
      randomOrderRef.current = sorted.map((image) => image.path);
    }
    const hasOrderChanged = sorted.some(
      (image, index) => image.path !== sortSourceImages[index]?.path
    );
    if (!hasOrderChanged) {
      lastSortedRef.current = { source: sortSourceImages, folderPath, sortKey };
      return;
    }

    lastSortedRef.current = { source: sorted, folderPath, sortKey };
    setImages(sorted);
  }, [folderPath, setImages, sortDirection, sortOrder, sortSourceImages]);

  useEffect(() => {
    const handleReshuffle = () => {
      if (useSettingsStore.getState().settings.sortOrder !== 'random') return;
      randomOrderRef.current = null;
      const viewerState = useViewerStore.getState();
      const source = viewerState.allImages.length > 0 ? viewerState.allImages : viewerState.images;
      const sorted = sortImages(source, 'random');
      randomOrderRef.current = sorted.map((image) => image.path);
      lastSortedRef.current = {
        source: sorted,
        folderPath: viewerState.folderPath,
        sortKey: `random:${useSettingsStore.getState().settings.sortDirection}`,
      };
      setImages(sorted);
    };
    window.addEventListener('lightframe-reshuffle-folder', handleReshuffle);
    return () => window.removeEventListener('lightframe-reshuffle-folder', handleReshuffle);
  }, [setImages]);

  const applyActiveSortOrder = useCallback((folderImages: ImageFile[], nextFolderPath?: string) => {
    const resolvedFolderPath = nextFolderPath ?? useViewerStore.getState().folderPath;
    if (nextFolderPath !== undefined && randomFolderRef.current !== nextFolderPath) {
      randomFolderRef.current = nextFolderPath;
      randomOrderRef.current = null;
      randomSortKeyRef.current = null;
    }

    const settings = useSettingsStore.getState().settings;
    const sortKey = `${settings.sortOrder}:${settings.sortDirection}`;
    if (randomSortKeyRef.current !== sortKey) {
      randomSortKeyRef.current = sortKey;
      randomOrderRef.current = null;
    }
    const sorted = sortImages(
      folderImages,
      settings.sortOrder,
      settings.sortDirection,
      randomOrderRef.current
    );
    if (settings.sortOrder === 'random') {
      randomOrderRef.current = sorted.map((image) => image.path);
    }
    lastSortedRef.current = {
      source: sorted,
      folderPath: resolvedFolderPath,
      sortKey,
    };
    return sorted;
  }, []);

  const applyFolderImages = useCallback(
    (
      folderImages: ImageFile[],
      options: {
        emptyMessage: string;
        preferredIndex: number;
        preferredPath: string | null;
        preserveCurrentSelectionOnMissingPreferredPath?: boolean;
        preserveLiveSelection?: boolean;
      }
    ) => {
      const previousCurrentPath = useViewerStore.getState().currentImagePath;
      const sessionId = useViewerStore.getState().sessionId;
      if (sessionId) replaceSessionImages(sessionId, folderImages);
      setImages(folderImages);
      const visibleImages = useViewerStore.getState().images;

      if (visibleImages.length === 0) {
        setMarkedPaths([]);
        useViewerStore.setState({ currentImagePath: null, currentIndex: -1 });
        setError(
          useViewerStore.getState().showOnlyFavorites && folderImages.length > 0
            ? 'No favorite images found in the current folder'
            : options.emptyMessage
        );
        return;
      }

      const state = useViewerStore.getState();
      // Full refreshes may finish after navigation or deletion. setImages reconciles the
      // live selection against the new list, including a nearest-surviving fallback when
      // the selected path disappeared; retain that result instead of the refresh-start snapshot.
      const preferredPath = options.preserveLiveSelection
        ? state.currentImagePath
        : options.preferredPath;
      const matchedIndex = preferredPath
        ? visibleImages.findIndex(
            (image) => normalizePathKey(image.path) === normalizePathKey(preferredPath)
          )
        : -1;
      const currentPathWasRemoved =
        options.preserveCurrentSelectionOnMissingPreferredPath &&
        previousCurrentPath !== null &&
        !folderImages.some(
          (image) => normalizePathKey(image.path) === normalizePathKey(previousCurrentPath)
        );
      const nextIndex =
        matchedIndex >= 0
          ? matchedIndex
          : currentPathWasRemoved
            ? Math.min(Math.max(state.currentIndex, 0), visibleImages.length - 1)
            : Math.min(Math.max(options.preferredIndex, 0), visibleImages.length - 1);
      const nextPath = visibleImages[nextIndex]?.path ?? null;

      if (state.currentIndex !== nextIndex || state.currentImagePath !== nextPath) {
        setCurrentIndex(nextIndex);
      }
    },
    [setCurrentIndex, setError, setImages, setMarkedPaths]
  );

  const scanIndexedFolder = useCallback(
    async (loadGeneration: number, nextFolderPath: string) => {
      let folderImages = await measurePerformanceSpan('folderScan', () =>
        refreshFolderIndex(nextFolderPath)
      );
      if (!isCurrentGeneration(loadGeneration)) {
        return null;
      }

      folderImages = applyActiveSortOrder(folderImages, nextFolderPath);
      if (!isCurrentGeneration(loadGeneration)) {
        return null;
      }

      return folderImages;
    },
    [applyActiveSortOrder, isCurrentGeneration]
  );

  const readCachedFolderImages = useCallback(
    async (nextFolderPath: string, authorizedImages?: ImageFile[]) => {
      try {
        const indexReadStartedAt = getNow();
        const cachedResult = await measurePerformanceSpan('folderIndexRead', () =>
          Promise.resolve(authorizedImages ?? readFolderIndex(nextFolderPath))
        );
        recordFolderOpenIndexReadTelemetry(getNow() - indexReadStartedAt);
        const folderImages = Array.isArray(cachedResult) ? cachedResult : [];
        return applyActiveSortOrder(folderImages, nextFolderPath);
      } catch (err) {
        console.warn('Failed to read folder index, falling back to live scan:', err);
        return [];
      }
    },
    [applyActiveSortOrder]
  );

  const setFolderWindowTitle = useCallback(async (nextFolderPath: string) => {
    const appWindow = getCurrentWindow();
    const folderName = nextFolderPath.replace(/\\/g, '/').split('/').pop() || 'LightFrame';
    await appWindow.setTitle(mainWindowTitle(`[Folder] ${folderName}`));
  }, []);

  const applyOpenedFolderImages = useCallback(
    async (loadGeneration: number, nextFolderPath: string, folderImages: ImageFile[]) => {
      if (folderImages.length === 0) {
        applyFolderImages(folderImages, {
          emptyMessage: emptyFolderOpenMessage,
          preferredIndex: 0,
          preferredPath: null,
        });
        completeMarkedSelectionHydration(nextFolderPath);
        setFolderPath(nextFolderPath);
        clearPendingFolderOpenTelemetry(loadGeneration);
        return false;
      }

      setNextImageSelectionKind('folder-open');
      const reconcileStartedAt = getNow();
      applyFolderImages(folderImages, {
        emptyMessage: emptyFolderOpenMessage,
        preferredIndex: 0,
        preferredPath: null,
      });
      void useCurationStore
        .getState()
        .loadCuration(
          folderImages.map((image) => image.path),
          { replace: true }
        )
        .catch(() => undefined);
      setMarkedPaths(
        getPersistedMarkedPathsForFolder(useSettingsStore.getState().settings, nextFolderPath)
      );
      completeMarkedSelectionHydration(nextFolderPath);
      setFolderPath(nextFolderPath);
      recordFolderOpenReconcileTelemetry(getNow() - reconcileStartedAt);

      await setFolderWindowTitle(nextFolderPath);
      if (!isCurrentGeneration(loadGeneration)) {
        clearPendingFolderOpenTelemetry(loadGeneration);
        return false;
      }

      return true;
    },
    [applyFolderImages, isCurrentGeneration, setFolderPath, setFolderWindowTitle, setMarkedPaths]
  );

  const startBackgroundFolderRefresh = useCallback(
    (loadGeneration: number, nextFolderPath: string) => {
      void (async () => {
        const backgroundRefreshStartedAt = getNow();
        try {
          const verifiedImages = await scanIndexedFolder(loadGeneration, nextFolderPath);
          if (!verifiedImages || !isCurrentGeneration(loadGeneration)) {
            if (!verifiedImages) {
              clearPendingFolderOpenTelemetry(loadGeneration);
            }
            return;
          }

          const state = useViewerStore.getState();
          invalidateFolderRefreshAssets(
            collectFullRefreshInvalidatedPaths(
              new Map(state.allImages.map((image) => [normalizePathKey(image.path), image])),
              verifiedImages
            ),
            state.currentImagePath
          );
          applyFolderImages(verifiedImages, {
            emptyMessage: emptyFolderOpenMessage,
            preferredIndex: state.currentIndex >= 0 ? state.currentIndex : 0,
            preferredPath: state.currentImagePath,
          });
          void useCurationStore
            .getState()
            .loadCuration(
              verifiedImages.map((image) => image.path),
              { replace: true }
            )
            .catch(() => undefined);
          recordFolderOpenBackgroundRefreshTelemetry(getNow() - backgroundRefreshStartedAt);
        } catch (err) {
          console.error('Failed to refresh folder:', err);
          if (isCurrentGeneration(loadGeneration)) {
            setError(`Failed to refresh folder: ${err}`);
          }
        } finally {
          if (isCurrentGeneration(loadGeneration)) {
            setFolderScanning(false);
          }
        }
      })();
    },
    [applyFolderImages, isCurrentGeneration, scanIndexedFolder, setError, setFolderScanning]
  );

  const hydrateMarkedSelectionForFolder = useCallback(
    (targetFolderPath: string, options?: { mergeLiveMarks?: boolean }) => {
      const persisted = getPersistedMarkedPathsForFolder(
        useSettingsStore.getState().settings,
        targetFolderPath
      );
      const nextPaths = options?.mergeLiveMarks
        ? [...persisted, ...useViewerStore.getState().markedPaths]
        : persisted;
      setMarkedPaths(nextPaths);
      completeMarkedSelectionHydration(targetFolderPath);
    },
    [setMarkedPaths]
  );

  const hydrateOrDeferFolderMarks = useCallback(
    (targetFolderPath: string) => {
      if (isMarkedSelectionHydrated(targetFolderPath)) {
        return;
      }
      const hydrationKey = normalizeHydrationFolderKey(targetFolderPath);
      if (useSettingsStore.getState().isLoaded) {
        if (hydrationKey) {
          pendingSettingsHydrationFolders.delete(hydrationKey);
        }
        hydrateMarkedSelectionForFolder(targetFolderPath, { mergeLiveMarks: true });
        return;
      }
      if (hydrationKey) {
        pendingSettingsHydrationFolders.add(hydrationKey);
      }
    },
    [hydrateMarkedSelectionForFolder]
  );

  const hydratePartialMarkedSelectionOnScanError = useCallback(
    (targetFolderPath: string) => {
      const persisted = getPersistedMarkedPathsForFolder(
        useSettingsStore.getState().settings,
        targetFolderPath
      );
      const liveMarks = useViewerStore.getState().markedPaths;
      setMarkedPaths([...persisted, ...liveMarks]);
      const visibleKeys = new Set(
        useViewerStore.getState().images.map((image) => normalizePathKey(image.path))
      );
      const allPersistedVisible = persisted.every((path) =>
        visibleKeys.has(normalizePathKey(path))
      );
      if (allPersistedVisible) {
        completeMarkedSelectionHydration(targetFolderPath);
      }
    },
    [setMarkedPaths]
  );

  const scanFolderForImage = useCallback(
    async (loadGeneration: number, filePath: string, parentFolder: string) => {
      try {
        let folderImages = await measurePerformanceSpan('folderScan', () =>
          scanFolder(parentFolder)
        );
        if (!isCurrentGeneration(loadGeneration)) return;

        folderImages = applyActiveSortOrder(folderImages, parentFolder);
        if (!isCurrentGeneration(loadGeneration)) return;

        const normalizedPath = filePath;
        const index = folderImages.findIndex((image) => image.path === normalizedPath);
        applyFolderImages(folderImages, {
          emptyMessage: emptyFolderOpenMessage,
          preferredIndex: index >= 0 ? index : 0,
          preferredPath: filePath,
        });
        void useCurationStore
          .getState()
          .loadCuration(
            folderImages.map((image) => image.path),
            { replace: true }
          )
          .catch(() => undefined);
        hydrateMarkedSelectionForFolder(parentFolder, { mergeLiveMarks: true });
        setFolderPath(parentFolder);
      } catch (err) {
        console.error('Failed to scan folder:', err);
        if (isCurrentGeneration(loadGeneration)) {
          hydratePartialMarkedSelectionOnScanError(parentFolder);
          setError(`Failed to scan folder: ${err}`);
        }
      } finally {
        if (isCurrentGeneration(loadGeneration)) {
          setFolderScanning(false);
        }
      }
    },
    [
      isCurrentGeneration,
      setError,
      setFolderScanning,
      applyActiveSortOrder,
      applyFolderImages,
      emptyFolderOpenMessage,
      setFolderPath,
      hydrateMarkedSelectionForFolder,
      hydratePartialMarkedSelectionOnScanError,
    ]
  );

  const loadImageFile = useCallback(
    async (filePath?: string, scanInBackground = false) => {
      const loadGeneration = beginLoadGeneration();
      let startedParentFolder: string | null = null;

      try {
        const opened = await openValidatedFileSnapshot(filePath, () =>
          isCurrentGeneration(loadGeneration)
        );
        if (!opened) return;

        const { snapshot, resolvedPath } = opened;
        startedParentFolder = snapshot.folderPath;
        await applyLoadedFileSession(
          snapshot,
          resolvedPath,
          scanInBackground,
          setCurrentImage,
          setViewMode
        );
        if (!isCurrentGeneration(loadGeneration)) return;

        syncFolderCuration(snapshot.images, true);
        if (!snapshot.needsRefresh) {
          hydrateMarkedSelectionForFolder(startedParentFolder, { mergeLiveMarks: true });
          setFolderScanning(false);
          return;
        }
        setFolderScanning(true);
        const scanPromise = scanFolderForImage(loadGeneration, resolvedPath, startedParentFolder);
        if (scanInBackground) {
          void scanPromise;
        } else {
          await scanPromise;
        }
      } catch (err) {
        if (isCurrentGeneration(loadGeneration)) {
          if (startedParentFolder) {
            hydratePartialMarkedSelectionOnScanError(startedParentFolder);
          }
          setError(`Could not open image: ${err}`);
        }
      }
    },
    [
      beginLoadGeneration,
      isCurrentGeneration,
      scanFolderForImage,
      setCurrentImage,
      setError,
      setFolderScanning,
      setViewMode,
      hydrateMarkedSelectionForFolder,
      hydratePartialMarkedSelectionOnScanError,
    ]
  );

  /** Open and display a specific image file */
  const openImage = useCallback(
    async (filePath: string) => {
      await loadImageFile(filePath);
    },
    [loadImageFile]
  );

  /** Open an image for startup and continue folder scan in the background */
  const openImageForStartup = useCallback(
    async (filePath: string) => {
      await loadImageFile(filePath, true);
    },
    [loadImageFile]
  );

  /** Native selection is performed by Rust before a session is issued. */
  const openFilePicker = useCallback(async () => {
    await loadImageFile();
  }, [loadImageFile]);

  const resolveInitialCachedFolderImages = useCallback(
    async (snapshot: FolderSessionSnapshot) => {
      if (!snapshot.needsRefresh) {
        return [];
      }
      if (snapshot.images.length > 0) {
        return snapshot.images;
      }
      return readCachedFolderImages(snapshot.folderPath);
    },
    [readCachedFolderImages]
  );

  /** Open a specific folder */
  const openFolder = useCallback(
    async (nextFolderPath?: string, options?: { curationFilter?: CurationFilter }) => {
      const loadGeneration = beginLoadGeneration();
      let backgroundRefreshStarted = false;

      try {
        setFolderScanning(true);
        const snapshot = await openCurrentFolderSession(nextFolderPath, loadGeneration);
        if (!snapshot) return;
        resetPendingMarkedSelectionHydration(snapshot.folderPath);
        const initialSortedImages = applyActiveSortOrder(snapshot.images, snapshot.folderPath);
        const sortedSnapshot = { ...snapshot, images: initialSortedImages };
        useViewerStore.getState().setSession(sortedSnapshot);
        nextFolderPath = sortedSnapshot.folderPath;
        setViewMode('viewer');
        await setFolderWindowTitle(nextFolderPath);
        if (options?.curationFilter) {
          prepareCurationFilter(options.curationFilter);
        }

        beginFolderOpenTelemetry(loadGeneration);
        const cachedImages = await resolveInitialCachedFolderImages(sortedSnapshot);
        if (!isCurrentGeneration(loadGeneration)) {
          clearPendingFolderOpenTelemetry(loadGeneration);
          return;
        }

        if (cachedImages.length > 0) {
          recordFolderOpenSourceTelemetry('cache');
          if (await applyOpenedFolderImages(loadGeneration, nextFolderPath, cachedImages)) {
            rememberOpenedFolder(nextFolderPath);
            backgroundRefreshStarted = true;
            startBackgroundFolderRefresh(loadGeneration, nextFolderPath);
          }
          return;
        }

        recordFolderOpenSourceTelemetry('scan');
        if (await applyOpenedFolderImages(loadGeneration, nextFolderPath, initialSortedImages)) {
          rememberOpenedFolder(nextFolderPath);
        }
      } catch (err) {
        console.error('Failed to open folder:', err);
        clearPendingFolderOpenTelemetry(loadGeneration);
        if (isCurrentGeneration(loadGeneration)) {
          setError(`Failed to open folder: ${err}`);
        }
      } finally {
        if (!backgroundRefreshStarted && isCurrentGeneration(loadGeneration)) {
          setFolderScanning(false);
        }
      }
    },
    [
      beginLoadGeneration,
      isCurrentGeneration,
      setError,
      setFolderScanning,
      setViewMode,
      prepareCurationFilter,
      applyOpenedFolderImages,
      resolveInitialCachedFolderImages,
      applyActiveSortOrder,
      startBackgroundFolderRefresh,
      setFolderWindowTitle,
    ]
  );

  const openFolderPicker = useCallback(async () => {
    await openFolder();
  }, [openFolder]);

  const refreshFolderFromDisk = useCallback(
    async (loadDiscoveredCuration = false) => {
      const snapshot = getFolderRefreshSnapshot();
      if (!snapshot) {
        setError('No folder is currently open to refresh');
        return;
      }

      const loadGeneration = beginLoadGeneration();

      try {
        setFolderScanning(true);

        const rawImages = await measurePerformanceSpan('folderScan', () =>
          refreshFolderIndex(snapshot.activeFolderPath)
        );
        if (!isCurrentGeneration(loadGeneration)) return;

        const refreshedImages = applyActiveSortOrder(rawImages, snapshot.activeFolderPath);
        if (!isCurrentGeneration(loadGeneration)) return;

        invalidateFolderRefreshAssets(
          collectFullRefreshInvalidatedPaths(snapshot.previousImagesByPath, refreshedImages),
          snapshot.previousImagePath
        );

        applyFolderImages(refreshedImages, {
          emptyMessage: 'No supported images found in the current folder',
          preferredIndex: snapshot.previousIndex,
          preferredPath: snapshot.previousImagePath,
          preserveLiveSelection: true,
        });
        const refreshedSessionId = useViewerStore.getState().sessionId;
        if (refreshedSessionId) {
          pendingSessionRefreshIds.delete(refreshedSessionId);
        }
        hydrateOrDeferFolderMarks(snapshot.activeFolderPath);
        if (loadDiscoveredCuration) {
          syncFolderCuration(refreshedImages, true);
        }
      } catch (err) {
        if (isCurrentGeneration(loadGeneration)) {
          reportFolderRefreshError(err, setError);
        }
      } finally {
        if (isCurrentGeneration(loadGeneration)) {
          setFolderScanning(false);
        }
      }
    },
    [
      beginLoadGeneration,
      isCurrentGeneration,
      setError,
      setFolderScanning,
      applyActiveSortOrder,
      applyFolderImages,
      hydrateOrDeferFolderMarks,
    ]
  );

  const applyFolderWatcherDelta = useCallback(
    async (changes: FolderWatcherChange[]) => {
      const snapshot = getFolderRefreshSnapshot();
      const sessionId = useViewerStore.getState().sessionId;
      if (!snapshot || !sessionId || changes.length === 0) {
        await refreshFolderFromDisk();
        return;
      }

      const loadGeneration = beginLoadGeneration();
      let fellBackToFullRefresh = false;

      try {
        setFolderScanning(true);

        const updatedSnapshot = await applyFolderDeltaSession(sessionId, toDeltaChanges(changes));
        if (!isCurrentGeneration(loadGeneration)) return;

        const sortedImages = applyActiveSortOrder(
          updatedSnapshot.images,
          snapshot.activeFolderPath
        );
        if (!isCurrentGeneration(loadGeneration)) return;

        const { invalidatedPaths, discoveredPaths } = collectWatcherDeltaPaths(
          changes,
          snapshot.previousImagesByPath,
          sortedImages
        );
        invalidateFolderRefreshAssets(invalidatedPaths, snapshot.previousImagePath);

        applyFolderImages(sortedImages, {
          emptyMessage: 'No supported images found in the current folder',
          preferredIndex: snapshot.previousIndex,
          preferredPath: snapshot.previousImagePath,
          preserveLiveSelection: true,
        });
        hydrateOrDeferFolderMarks(snapshot.activeFolderPath);

        if (discoveredPaths.length > 0) {
          void useCurationStore
            .getState()
            .loadCuration(discoveredPaths)
            .catch(() => undefined);
        }
      } catch (err) {
        if (isCurrentGeneration(loadGeneration)) {
          console.warn('Incremental folder delta failed, falling back to full refresh:', err);
          fellBackToFullRefresh = true;
          await refreshFolderFromDisk();
        }
      } finally {
        if (!fellBackToFullRefresh && isCurrentGeneration(loadGeneration)) {
          setFolderScanning(false);
        }
      }
    },
    [
      applyActiveSortOrder,
      applyFolderImages,
      beginLoadGeneration,
      hydrateOrDeferFolderMarks,
      isCurrentGeneration,
      refreshFolderFromDisk,
      setFolderScanning,
    ]
  );

  /** Rescan current folder and preserve selection when possible */
  const refreshFolder = useCallback(async () => {
    await refreshFolderFromDisk();
  }, [refreshFolderFromDisk]);

  useEffect(() => {
    if (
      !settingsLoaded ||
      !folderPath ||
      isFolderScanning ||
      isPendingSessionRefresh(sessionId) ||
      isMarkedSelectionHydrated(folderPath)
    ) {
      return;
    }
    const hydrationKey = normalizeHydrationFolderKey(folderPath);
    if (!hydrationKey || !pendingSettingsHydrationFolders.has(hydrationKey)) {
      return;
    }
    pendingSettingsHydrationFolders.delete(hydrationKey);
    hydrateMarkedSelectionForFolder(folderPath, { mergeLiveMarks: true });
  }, [folderPath, hydrateMarkedSelectionForFolder, isFolderScanning, sessionId, settingsLoaded]);

  useEffect(() => {
    const refresh = () => {
      void refreshFolderFromDisk(true);
    };
    window.addEventListener('lightframe-refresh-session', refresh);
    return () => window.removeEventListener('lightframe-refresh-session', refresh);
  }, [refreshFolderFromDisk]);

  useFolderWatcherLifecycle({
    isMainWindow: isMainWindowRef.current,
    folderPath,
    autoRefreshFolder,
    isFolderScanning,
    refreshFolderFromDisk,
    applyFolderWatcherDelta,
  });

  /** Navigate to the next image */
  const goNext = useCallback(
    (loop?: boolean) => {
      const success = navigateNext(loop);
      if (!success && images.length > 1) {
        void playBoundaryBeep();
      }
      return success;
    },
    [images.length, navigateNext]
  );

  /** Navigate to the previous image */
  const goPrev = useCallback(
    (loop?: boolean) => {
      const success = navigatePrev(loop);
      if (!success && images.length > 1) {
        void playBoundaryBeep();
      }
      return success;
    },
    [images.length, navigatePrev]
  );

  return {
    images,
    currentIndex,
    currentImagePath,
    folderPath,
    isFolderScanning,
    openImage,
    openImageForStartup,
    openFolder,
    openFilePicker,
    openFolderPicker,
    refreshFolder,
    goNext,
    goPrev,
    goFirst: navigateFirst,
    goLast: navigateLast,
  };
}
