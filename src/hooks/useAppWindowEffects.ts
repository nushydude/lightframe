import { useCallback, useEffect, useRef, type MutableRefObject } from 'react';
import { listen } from '@tauri-apps/api/event';
import { trimIdleMediaCaches, updateRecentFoldersJumpList } from '../services/tauriCommands';
import { consumeDropSession } from '../services/folderSession';
import { beginSessionIngress, installOpenedSession } from './useImageNavigation';
import { applyThemePreference } from '../services/themePreference';
import { configureImageAssetCache, trimIdleImageAssetCache } from '../services/imageAssetCache';
import { configureThumbnailCache, trimIdleThumbnailCache } from '../services/thumbnailCache';
import { getPerformanceModeProfile } from '../services/performanceMode';
import { configureNativeMedia } from '../services/nativeMedia';
import {
  recordStartupFirstImageKnownTelemetry,
  setPerformanceTelemetryEnabled,
} from '../services/performanceTelemetry';
import { updatePersistedMarkedFolders } from '../services/markedSelectionPersistence';
import { mainWindowTitle } from '../services/windowTitle';
import { useSettingsStore } from '../state/settingsStore';
import { useViewerStore } from '../state/viewerStore';
import type { PerformanceMode } from '../types/settings';
import type { ImageCuration } from '../types/curation';

const RECENT_FOLDERS_JUMP_LIST_DELAY_MS = 3000;

type PendingMarkedSelectionSnapshot = {
  folderPath: string | null;
  markedPaths: string[];
};

export function useRecentFoldersJumpList({
  isMainWindow,
  isLoaded,
  recentFolders,
  updateSettings,
}: {
  isMainWindow: boolean;
  isLoaded: boolean;
  recentFolders: typeof useSettingsStore.getState extends () => infer State
    ? State extends { settings: { recentFolders: infer Folders } }
      ? Folders
      : never
    : never;
  updateSettings: (patch: { recentFolders: typeof recentFolders }) => Promise<unknown>;
}) {
  useEffect(() => {
    if (!isMainWindow || !isLoaded) return;

    let isCancelled = false;
    const timerId = setTimeout(() => {
      void updateRecentFoldersJumpList(recentFolders)
        .then(async (removedPaths) => {
          if (isCancelled || removedPaths.length === 0) return;

          const removedKeys = new Set(
            removedPaths.map((path) => path.replace(/\\/g, '/').toLowerCase())
          );
          const currentSettings = useSettingsStore.getState().settings;
          const nextRecentFolders = currentSettings.recentFolders.filter(
            (folder) => !removedKeys.has(folder.path.replace(/\\/g, '/').toLowerCase())
          );
          if (nextRecentFolders.length !== currentSettings.recentFolders.length) {
            await updateSettings({ recentFolders: nextRecentFolders });
          }
        })
        .catch((error) => {
          if (!isCancelled)
            console.warn('Failed to update Windows recent folders Jump List:', error);
        });
    }, RECENT_FOLDERS_JUMP_LIST_DELAY_MS);

    return () => {
      isCancelled = true;
      clearTimeout(timerId);
    };
  }, [isLoaded, isMainWindow, recentFolders, updateSettings]);
}

export function useDragAndDrop({ setIsDragOver }: { setIsDragOver: (value: boolean) => void }) {
  useEffect(() => {
    let disposed = false;
    let pendingIngress: ReturnType<typeof beginSessionIngress> | undefined;
    const unlistenDrag = listen('tauri://drag-drop', async () => {
      if (disposed) return;
      setIsDragOver(false);
      const ingress = beginSessionIngress(() => disposed);
      pendingIngress = ingress;
      try {
        const snapshot = await consumeDropSession();
        if (snapshot) await installOpenedSession(snapshot, ingress);
      } catch (error) {
        if (ingress.isCurrent()) {
          console.error('Failed to open native drop:', error);
        }
      } finally {
        if (ingress.isCurrent()) useViewerStore.getState().setFolderScanning(false);
      }
    });
    const unlistenDragEnter = listen('tauri://drag-enter', () => {
      if (!disposed) setIsDragOver(true);
    });
    const unlistenDragLeave = listen('tauri://drag-leave', () => {
      if (!disposed) setIsDragOver(false);
    });

    return () => {
      disposed = true;
      pendingIngress?.cancel();
      void unlistenDrag.then((fn) => fn());
      void unlistenDragEnter.then((fn) => fn());
      void unlistenDragLeave.then((fn) => fn());
    };
  }, [setIsDragOver]);
}

export function useControlsVisibility({
  isFullscreen,
  isSlideshowActive,
  setShowControls,
}: {
  isFullscreen: boolean;
  isSlideshowActive: boolean;
  setShowControls: (value: boolean) => void;
}) {
  const controlsTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handleMouseMove = useCallback(() => {
    setShowControls(true);
    if (controlsTimerRef.current) clearTimeout(controlsTimerRef.current);
    if (isFullscreen || isSlideshowActive) {
      controlsTimerRef.current = setTimeout(() => setShowControls(false), 3000);
    }
  }, [isFullscreen, isSlideshowActive, setShowControls]);

  useEffect(() => {
    if (controlsTimerRef.current) clearTimeout(controlsTimerRef.current);
    if (isFullscreen || isSlideshowActive) {
      setShowControls(true);
      controlsTimerRef.current = setTimeout(() => setShowControls(false), 3000);
    } else {
      setShowControls(true);
    }
  }, [isFullscreen, isSlideshowActive, setShowControls]);

  useEffect(() => {
    return () => {
      if (controlsTimerRef.current) clearTimeout(controlsTimerRef.current);
    };
  }, []);

  return handleMouseMove;
}

export function useMarkedSelectionPersistence({
  isMainWindow,
  isLoaded,
  folderPath,
  markedPaths,
  settingsRef,
  updateSettings,
}: {
  isMainWindow: boolean;
  isLoaded: boolean;
  folderPath: string | null;
  markedPaths: string[];
  settingsRef: MutableRefObject<ReturnType<typeof useSettingsStore.getState>['settings']>;
  updateSettings: (patch: {
    persistedMarkedFolders: ReturnType<typeof updatePersistedMarkedFolders>;
  }) => Promise<unknown>;
}) {
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRef = useRef<PendingMarkedSelectionSnapshot | null>(null);

  const persist = useCallback(
    (snapshot: PendingMarkedSelectionSnapshot | null) => {
      if (!snapshot) return;
      settingsRef.current = useSettingsStore.getState().settings;
      const nextFolders = updatePersistedMarkedFolders(
        settingsRef.current,
        snapshot.folderPath,
        snapshot.markedPaths
      );
      if (nextFolders !== settingsRef.current.persistedMarkedFolders) {
        void updateSettings({ persistedMarkedFolders: nextFolders });
      }
    },
    [settingsRef, updateSettings]
  );

  useEffect(() => {
    if (!isMainWindow || !isLoaded) return;
    const nextSnapshot = { folderPath, markedPaths: [...markedPaths] };
    const pendingSnapshot = pendingRef.current;
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
      if (pendingSnapshot && pendingSnapshot.folderPath !== nextSnapshot.folderPath)
        persist(pendingSnapshot);
    }
    pendingRef.current = nextSnapshot;
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      const snapshot = pendingRef.current;
      pendingRef.current = null;
      persist(snapshot);
    }, 250);
  }, [folderPath, isLoaded, isMainWindow, markedPaths, persist]);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      const snapshot = pendingRef.current;
      pendingRef.current = null;
      persist(snapshot);
    };
  }, [persist]);
}

export function useViewerSynchronization({
  currentImagePath,
  isSecondary,
  showPerformanceTelemetry,
  curationByPath,
  favoriteCurationPaths,
  resetZoom,
  syncFavoriteFilter,
}: {
  currentImagePath: string | null;
  isSecondary: boolean;
  showPerformanceTelemetry: boolean;
  curationByPath: Record<string, ImageCuration>;
  favoriteCurationPaths: Set<string>;
  resetZoom: () => void;
  syncFavoriteFilter: (
    curationByPath: Record<string, ImageCuration>,
    favoritePaths: Set<string>
  ) => void;
}) {
  const firstImagePathTelemetryRecordedRef = useRef(false);

  useEffect(() => {
    setPerformanceTelemetryEnabled(showPerformanceTelemetry);
  }, [showPerformanceTelemetry]);
  useEffect(() => {
    syncFavoriteFilter(curationByPath, favoriteCurationPaths);
  }, [curationByPath, favoriteCurationPaths, syncFavoriteFilter]);
  useEffect(() => {
    if (isSecondary && currentImagePath) resetZoom();
  }, [currentImagePath, isSecondary, resetZoom]);
  useEffect(() => {
    if (firstImagePathTelemetryRecordedRef.current || !currentImagePath) return;
    firstImagePathTelemetryRecordedRef.current = true;
    recordStartupFirstImageKnownTelemetry();
  }, [currentImagePath]);
}

export function useAppWindowTitle({
  isMainWindow,
  isProjectorWindow,
  currentImagePath,
  folderPath,
  appWindow,
}: {
  isMainWindow: boolean;
  isProjectorWindow: boolean;
  currentImagePath: string | null;
  folderPath: string | null;
  appWindow: { setTitle: (title: string) => Promise<void> };
}) {
  useEffect(() => {
    if (!isMainWindow || isProjectorWindow || currentImagePath || folderPath) return;
    void appWindow.setTitle(mainWindowTitle()).catch((error) => {
      console.error('Failed to reset window title:', error);
    });
  }, [appWindow, currentImagePath, folderPath, isMainWindow, isProjectorWindow]);
}

export function usePerformanceCacheConfiguration(performanceMode: PerformanceMode) {
  useEffect(() => {
    const profile = getPerformanceModeProfile(performanceMode);
    void configureNativeMedia(profile.nativeMediaCapacity).catch((error) => {
      console.warn('Failed to configure native media capacity:', error);
    });
    configureImageAssetCache({ previewCacheBudgetBytes: profile.previewCacheBudgetBytes });
    configureThumbnailCache({ cacheBudgetBytes: profile.thumbnailCacheBudgetBytes });
  }, [performanceMode]);
}

export function useThemePreference(theme: Parameters<typeof applyThemePreference>[0]) {
  useEffect(() => applyThemePreference(theme), [theme]);
}

const IDLE_MEMORY_TRIM_BLUR_DELAY_MS = 5000;

export function useIdleMemoryTrim({
  isMainWindow,
  currentImagePath,
}: {
  isMainWindow: boolean;
  currentImagePath: string | null;
}) {
  const currentImagePathRef = useRef(currentImagePath);
  useEffect(() => {
    currentImagePathRef.current = currentImagePath;
  }, [currentImagePath]);

  useEffect(() => {
    if (!isMainWindow) return;

    let blurTimerId: ReturnType<typeof setTimeout> | null = null;

    const cancelBlurTimer = () => {
      if (blurTimerId !== null) {
        clearTimeout(blurTimerId);
        blurTimerId = null;
      }
    };

    const runIdleTrim = () => {
      cancelBlurTimer();
      trimIdleImageAssetCache(currentImagePathRef.current);
      trimIdleThumbnailCache();
      void trimIdleMediaCaches().catch(() => undefined);
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        runIdleTrim();
      } else if (document.visibilityState === 'visible') {
        cancelBlurTimer();
      }
    };

    const handleBlur = () => {
      cancelBlurTimer();
      blurTimerId = setTimeout(runIdleTrim, IDLE_MEMORY_TRIM_BLUR_DELAY_MS);
    };

    const handleFocus = () => {
      cancelBlurTimer();
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('blur', handleBlur);
    window.addEventListener('focus', handleFocus);

    return () => {
      cancelBlurTimer();
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('focus', handleFocus);
    };
  }, [isMainWindow]);
}
