import { useCallback, useRef, useState } from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { useImageNavigation } from './useImageNavigation';
import { useSlideshow } from './useSlideshow';
import { useAppKeyboardShortcuts } from './useAppKeyboardShortcuts';
import { useMouseHistoryNavigation } from './useMouseHistoryNavigation';
import { useProjectorState } from './useProjectorState';
import { useProjectorSyncLifecycle } from './useProjectorSyncLifecycle';
import { useAppLifecycleEffects } from './useAppLifecycleEffects';
import { useAppViewerActions } from './useAppViewerActions';
import { useSettingsStore } from '../state/settingsStore';
import type { ViewMode } from '../state/viewerStore';
import type { ImageCuration } from '../types/curation';
import type { AppSettings, PerformanceMode, RecentFolder } from '../types/settings';

export function useAppRuntimeLifecycle({
  currentImagePath,
  markedPaths,
  folderPath,
  viewMode,
  showPerformanceTelemetry,
  isFullscreen,
  isSlideshowActive,
  setError,
  setShowControls,
  setShowCommandPalette,
  setShowPerformanceTelemetry,
  setFullscreen,
  setDefaultZoomMode,
  resetZoom,
  syncFavoriteFilter,
  reset,
  theme,
  recentFolders,
  performanceMode,
  defaultFitMode,
  showThumbnails,
  isLoaded,
  loadSettings,
  updateSettings,
  toggleFavorite,
  setRating,
  curationByPath,
  favoriteCurationPaths,
}: {
  currentImagePath: string | null;
  markedPaths: string[];
  folderPath: string | null;
  viewMode: ViewMode;
  showPerformanceTelemetry: boolean;
  isFullscreen: boolean;
  isSlideshowActive: boolean;
  setError: (error: string | null) => void;
  setShowControls: (value: boolean) => void;
  setShowCommandPalette: (value: boolean) => void;
  setShowPerformanceTelemetry: (value: boolean) => void;
  setFullscreen: (value: boolean) => void;
  setDefaultZoomMode: (mode: 'fit' | 'fill' | 'actual' | 'custom') => void;
  resetZoom: () => void;
  syncFavoriteFilter: (
    curationByPath: Record<string, ImageCuration>,
    favoritePaths: Set<string>
  ) => void;
  reset: () => void;
  theme: AppSettings['theme'];
  recentFolders: RecentFolder[];
  performanceMode: PerformanceMode;
  defaultFitMode: 'fit' | 'fill' | 'actual' | 'custom';
  showThumbnails: boolean;
  isLoaded: boolean;
  loadSettings: () => Promise<void>;
  updateSettings: (patch: Partial<AppSettings>) => Promise<unknown>;
  toggleFavorite: (path: string) => Promise<unknown>;
  setRating: (path: string, rating: number) => Promise<unknown>;
  curationByPath: Record<string, ImageCuration>;
  favoriteCurationPaths: Set<string>;
}) {
  const {
    openImage,
    openFolder,
    openFilePicker,
    openFolderPicker,
    refreshFolder,
    goNext,
    goPrev,
    goFirst,
    goLast,
  } = useImageNavigation();
  const {
    start: startSlideshow,
    stop: stopSlideshow,
    togglePause: toggleSlideshowPause,
  } = useSlideshow();
  const [isDragOver, setIsDragOver] = useState(false);
  const appWindowRef = useRef(getCurrentWindow());
  const isMainWindowRef = useRef(appWindowRef.current.label === 'main');
  const settingsRef = useRef(useSettingsStore.getState().settings);
  const settingsLoadedRef = useRef(isLoaded);
  const { isProjectorOpen, refreshProjectorState } = useProjectorState();
  const isProjectorWindow = appWindowRef.current.label === 'secondary';
  const isSecondary = useProjectorSyncLifecycle({
    appWindow: appWindowRef.current,
    currentImagePath,
    openImage,
  });
  const handleMouseMove = useAppLifecycleEffects({
    appWindow: appWindowRef.current,
    isMainWindow: isMainWindowRef.current,
    isProjectorWindow,
    viewMode,
    isLoaded,
    settingsLoadedRef,
    theme,
    recentFolders,
    performanceMode,
    defaultFitMode,
    setDefaultZoomMode,
    currentImagePath,
    folderPath,
    markedPaths,
    settingsRef,
    isFullscreen,
    isSlideshowActive,
    setShowControls,
    setIsDragOver,
    openImage,
    showPerformanceTelemetry,
    curationByPath,
    favoriteCurationPaths,
    resetZoom,
    syncFavoriteFilter,
    loadSettings,
    setError,
    updateSettings,
    isSecondary,
  });
  const handleGoNext = useCallback(() => goNext(), [goNext]);
  const handleGoPrev = useCallback(() => goPrev(), [goPrev]);
  const actions = useAppViewerActions({
    appWindow: appWindowRef.current,
    currentImagePath,
    isFullscreen,
    isSecondary,
    isProjectorOpen,
    openFolder,
    openFilePicker,
    openFolderPicker,
    goNext: handleGoNext,
    goPrev: handleGoPrev,
    goFirst,
    goLast,
    refreshProjectorState,
    startSlideshow,
    setFullscreen,
    setShowPerformanceTelemetry,
    reset,
  });
  const { handleNavigateViewHistory } = actions;
  const handleOpenCommandPalette = useCallback(
    () => setShowCommandPalette(true),
    [setShowCommandPalette]
  );
  const handleNavigateHistoryBack = useCallback(
    () => handleNavigateViewHistory('back'),
    [handleNavigateViewHistory]
  );
  const handleNavigateHistoryForward = useCallback(
    () => handleNavigateViewHistory('forward'),
    [handleNavigateViewHistory]
  );
  useAppKeyboardShortcuts({
    isSecondary,
    openFilePicker,
    goNext,
    goPrev,
    goFirst,
    goLast,
    refreshFolder,
    startSlideshow: actions.handleStartSlideshow,
    stopSlideshow,
    toggleSlideshowPause,
    openCommandPalette: handleOpenCommandPalette,
    togglePerformanceTelemetry: actions.handleTogglePerformanceTelemetry,
    handleExitGridView: actions.handleExitGridView,
    navigateHistoryBack: handleNavigateHistoryBack,
    navigateHistoryForward: handleNavigateHistoryForward,
    toggleFavorite,
    setRating,
  });

  useMouseHistoryNavigation(
    isMainWindowRef.current && !isSecondary,
    actions.handleNavigateViewHistory
  );
  return {
    ...actions,
    handleMouseMove,
    isSecondary,
    isDragOver,
    goNext,
    goPrev,
    goFirst,
    goLast,
    openFilePicker,
    openFolderPicker,
    refreshFolder,
    stopSlideshow,
    toggleSlideshowPause,
    showThumbnails,
  };
}
