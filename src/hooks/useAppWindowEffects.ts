import { useCallback, useEffect, useRef, type MutableRefObject } from 'react';
import { listen } from '@tauri-apps/api/event';
import {
  setWebviewMemoryUsageTarget,
  trimIdleMediaCaches,
  updateRecentFoldersJumpList,
  type WebviewMemoryTarget,
} from '../services/tauriCommands';
import { consumeDropSession } from '../services/folderSession';
import { beginSessionIngress, installOpenedSession } from './useImageNavigation';
import { applyThemePreference } from '../services/themePreference';
import { configureImageAssetCache, trimIdleImageAssetCache } from '../services/imageAssetCache';
import { configureThumbnailCache, trimIdleThumbnailCache } from '../services/thumbnailCache';
import { getPerformanceModeProfile } from '../services/performanceMode';
import { configureNativeMedia } from '../services/nativeMedia';
import { recordStartupFirstImageKnownTelemetry } from '../services/performanceTelemetry';
import { updatePersistedMarkedFolders } from '../services/markedSelectionPersistence';
import { useMarkedSelectionHydrated } from '../services/markedSelectionHydration';
import { mainWindowTitle } from '../services/windowTitle';
import { useSettingsStore } from '../state/settingsStore';
import { useViewerStore, type ViewMode } from '../state/viewerStore';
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

export function useDragAndDrop({
  enabled = true,
  setIsDragOver,
}: {
  enabled?: boolean;
  setIsDragOver: (value: boolean) => void;
}) {
  useEffect(() => {
    if (!enabled) {
      setIsDragOver(false);
      return;
    }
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
  }, [enabled, setIsDragOver]);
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
  const isFolderScanning = useViewerStore((state) => state.isFolderScanning);
  const isHydrated = useMarkedSelectionHydrated(folderPath);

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
    const pendingSnapshot = pendingRef.current;
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (pendingSnapshot && pendingSnapshot.folderPath !== folderPath) {
      pendingRef.current = null;
      if (isMainWindow && isLoaded) {
        persist(pendingSnapshot);
      }
    }

    if (!isMainWindow || !isLoaded || !folderPath || isFolderScanning || !isHydrated) {
      if (pendingRef.current) {
        const snapshotToFlush = pendingRef.current;
        pendingRef.current = null;
        if (isMainWindow && isLoaded) {
          persist(snapshotToFlush);
        }
      }
      return;
    }

    const nextSnapshot = { folderPath, markedPaths: [...markedPaths] };
    pendingRef.current = nextSnapshot;
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      const snapshot = pendingRef.current;
      pendingRef.current = null;
      persist(snapshot);
    }, 250);
  }, [folderPath, isHydrated, isFolderScanning, isLoaded, isMainWindow, markedPaths, persist]);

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
  curationByPath,
  favoriteCurationPaths,
  resetZoom,
  syncFavoriteFilter,
}: {
  currentImagePath: string | null;
  isSecondary: boolean;
  showPerformanceTelemetry?: boolean;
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

export function usePerformanceCacheConfiguration(
  performanceMode: PerformanceMode,
  isMainWindow = true
) {
  useEffect(() => {
    const profile = getPerformanceModeProfile(performanceMode);
    if (isMainWindow) {
      void configureNativeMedia(profile.nativeMediaCapacity).catch((error) => {
        console.warn('Failed to configure native media capacity:', error);
      });
    }
    configureImageAssetCache({
      previewCacheBudgetBytes: profile.previewCacheBudgetBytes,
      fullAssetCacheBudgetBytes: profile.fullAssetCacheBudgetBytes,
      maxFullAssetEntries: profile.maxFullAssetEntries,
      maxRetainedPreviewImages: profile.maxRetainedPreviewImages,
    });
    configureThumbnailCache({ cacheBudgetBytes: profile.thumbnailCacheBudgetBytes });
  }, [isMainWindow, performanceMode]);
}

export function useThemePreference(theme: Parameters<typeof applyThemePreference>[0]) {
  useEffect(() => applyThemePreference(theme), [theme]);
}

const IDLE_MEMORY_TRIM_BLUR_DELAY_MS = 5000;
const IDLE_MEMORY_TRIM_FOCUSED_DELAY_MS = 60_000;
const IDLE_INTERACTION_WINDOW_EVENTS = ['mousemove', 'pointerdown', 'keydown', 'wheel'] as const;

function clearIdleTimer(timerId: ReturnType<typeof setTimeout> | null): null {
  if (timerId !== null) {
    clearTimeout(timerId);
  }
  return null;
}

export function useIdleMemoryTrim({
  isMainWindow,
  isSecondary = false,
  currentImagePath,
  viewMode = 'viewer',
}: {
  isMainWindow: boolean;
  isSecondary?: boolean;
  currentImagePath: string | null;
  viewMode?: ViewMode;
}) {
  const isEnabled = isMainWindow || isSecondary;
  const currentImagePathRef = useRef(currentImagePath);
  const viewModeRef = useRef(viewMode);
  const memoryTargetRef = useRef<WebviewMemoryTarget>('normal');
  const notifyActivityRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    currentImagePathRef.current = currentImagePath;
    viewModeRef.current = viewMode;
    notifyActivityRef.current?.();
  }, [currentImagePath, viewMode]);

  useEffect(() => {
    if (!isEnabled) return;

    let blurTimerId: ReturnType<typeof setTimeout> | null = null;
    let focusedIdleTimerId: ReturnType<typeof setTimeout> | null = null;

    const applyMemoryTarget = (target: WebviewMemoryTarget) => {
      if (memoryTargetRef.current === target) {
        return;
      }
      memoryTargetRef.current = target;
      void setWebviewMemoryUsageTarget(target).catch(() => undefined);
    };

    const runIdleTrim = () => {
      blurTimerId = clearIdleTimer(blurTimerId);
      focusedIdleTimerId = clearIdleTimer(focusedIdleTimerId);
      const keepPath = viewModeRef.current === 'viewer' ? currentImagePathRef.current : null;
      trimIdleImageAssetCache(keepPath);
      trimIdleThumbnailCache();
      window.dispatchEvent(new CustomEvent('lightframe:idle-memory-trim'));
      if (isMainWindow) {
        void trimIdleMediaCaches().catch(() => undefined);
      }
      applyMemoryTarget('low');
    };

    const scheduleFocusedIdleTrim = () => {
      focusedIdleTimerId = clearIdleTimer(focusedIdleTimerId);
      if (document.visibilityState === 'hidden') {
        return;
      }
      focusedIdleTimerId = setTimeout(runIdleTrim, IDLE_MEMORY_TRIM_FOCUSED_DELAY_MS);
    };

    const handleUserActivity = () => {
      if (document.visibilityState === 'hidden') {
        return;
      }
      applyMemoryTarget('normal');
      scheduleFocusedIdleTrim();
    };

    notifyActivityRef.current = () => {
      if (document.visibilityState === 'hidden' || blurTimerId !== null) {
        return;
      }
      applyMemoryTarget('normal');
      scheduleFocusedIdleTrim();
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        runIdleTrim();
        return;
      }
      blurTimerId = clearIdleTimer(blurTimerId);
      applyMemoryTarget('normal');
      scheduleFocusedIdleTrim();
    };

    const handleBlur = () => {
      blurTimerId = clearIdleTimer(blurTimerId);
      focusedIdleTimerId = clearIdleTimer(focusedIdleTimerId);
      blurTimerId = setTimeout(runIdleTrim, IDLE_MEMORY_TRIM_BLUR_DELAY_MS);
    };

    const handleFocus = () => {
      blurTimerId = clearIdleTimer(blurTimerId);
      applyMemoryTarget('normal');
      scheduleFocusedIdleTrim();
    };

    scheduleFocusedIdleTrim();
    document.addEventListener('visibilitychange', handleVisibilityChange);
    document.addEventListener('scroll', handleUserActivity, { capture: true, passive: true });
    window.addEventListener('blur', handleBlur);
    window.addEventListener('focus', handleFocus);
    for (const eventName of IDLE_INTERACTION_WINDOW_EVENTS) {
      window.addEventListener(eventName, handleUserActivity, { passive: true });
    }

    return () => {
      notifyActivityRef.current = null;
      blurTimerId = clearIdleTimer(blurTimerId);
      focusedIdleTimerId = clearIdleTimer(focusedIdleTimerId);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      document.removeEventListener('scroll', handleUserActivity, { capture: true });
      window.removeEventListener('blur', handleBlur);
      window.removeEventListener('focus', handleFocus);
      for (const eventName of IDLE_INTERACTION_WINDOW_EVENTS) {
        window.removeEventListener(eventName, handleUserActivity);
      }
    };
  }, [isEnabled, isMainWindow]);
}
