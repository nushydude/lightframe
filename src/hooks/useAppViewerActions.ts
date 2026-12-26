import { useCallback, useMemo } from 'react';
import { confirm } from '@tauri-apps/plugin-dialog';
import type { Window } from '@tauri-apps/api/window';
import type { MouseEvent as ReactMouseEvent } from 'react';
import type { CurationFilter } from '../services/curationFilter';
import { createViewerCommands, type ViewerCommand } from '../services/commandRegistry';
import { closeSecondaryWindow, openSecondaryWindow } from '../services/tauriCommands';
import {
  resetPerformanceTelemetry,
  setPerformanceTelemetryEnabled,
} from '../services/performanceTelemetry';
import { useSettingsStore } from '../state/settingsStore';
import { useViewerStore } from '../state/viewerStore';
import { useViewerAnalysisStore } from '../state/viewerAnalysisStore';
import { useBurstAnalysisStore } from '../state/burstAnalysisStore';
import { useToastStore } from '../state/toastStore';
import { getNonSharpestBurstPaths, groupBurstImages } from '../services/burstCulling';
import { sampleImageRgbaBounded } from '../services/imageHistogram';
import { detectSharpestFocusPoint } from '../services/focusPoint';
import {
  openCurrentImageInEditor,
  copyCurrentImage,
  copyCurrentImagePath,
  deleteCurrentImage,
  revealCurrentFolder,
  revealCurrentImage,
  undoLastDeletedImage,
} from '../services/viewerActions';
import { toggleMarkFromUi } from '../services/directCurationActions';

type AppViewerActionsOptions = {
  appWindow: Window;
  currentImagePath: string | null;
  isFullscreen: boolean;
  isSecondary: boolean;
  isProjectorOpen: boolean;
  openFolder: (folderPath: string, options?: { curationFilter?: CurationFilter }) => Promise<void>;
  openFilePicker: () => Promise<void>;
  openFolderPicker: () => Promise<void>;
  goNext: () => boolean;
  goPrev: () => boolean;
  goFirst: () => void;
  goLast: () => void;
  refreshProjectorState: () => Promise<void>;
  startSlideshow: () => Promise<void>;
  setFullscreen: (value: boolean) => void;
  setShowPerformanceTelemetry: (value: boolean) => void;
  reset: () => void;
};

async function toggleFullscreen(appWindow: Window, setFullscreen: (value: boolean) => void) {
  const nextFullscreen = !useViewerStore.getState().isFullscreen;
  try {
    await appWindow.setFullscreen(nextFullscreen);
    setFullscreen(nextFullscreen);
  } catch (error) {
    console.error('Failed to toggle fullscreen:', error);
  }
}

async function exitGridView(
  isProjectorOpen: boolean,
  refreshProjectorState: () => Promise<unknown>
) {
  if (!isProjectorOpen) {
    useViewerStore.getState().setViewMode('viewer');
    return true;
  }

  const confirmed = await confirm('Leaving grid view will close projector mode. Continue?', {
    title: 'Projector mode',
    kind: 'warning',
  });
  if (!confirmed) return false;

  await closeSecondaryWindow();
  await refreshProjectorState();
  useViewerStore.getState().setViewMode('viewer');
  return true;
}

function createCommandPaletteCommands(options: {
  openFilePicker: () => Promise<unknown>;
  openFolderPicker: () => Promise<unknown>;
  goNext: () => boolean;
  goPrev: () => boolean;
  goFirst: () => void;
  goLast: () => void;
  toggleFullscreen: () => Promise<void>;
  toggleProjector: () => Promise<void>;
  togglePerformanceTelemetry: () => void;
  resetPerformanceTelemetry: () => void;
  startSlideshow: () => Promise<void>;
}): ViewerCommand[] {
  return createViewerCommands({
    ...options,
    saveRotation: () => useViewerStore.getState().saveRotation(),
    revealCurrentImage: () => revealCurrentImage(useViewerStore.getState().currentImagePath),
    revealCurrentFolder: () => revealCurrentFolder(useViewerStore.getState().folderPath),
    openCurrentImageInEditor: () =>
      openCurrentImageInEditor(useViewerStore.getState().currentImagePath),
    copyCurrentImage: () => copyCurrentImage(useViewerStore.getState().currentImagePath),
    copyCurrentImagePath: () => copyCurrentImagePath(useViewerStore.getState().currentImagePath),
    deleteCurrentImage: () =>
      deleteCurrentImage({
        currentImagePath: useViewerStore.getState().currentImagePath,
        removeImagesByPaths: useViewerStore.getState().removeImagesByPaths,
      }),
    undoLastDelete: () => undoLastDeletedImage(),
    enterCropMode: () => {
      const state = useViewerStore.getState();
      if (state.viewMode === 'grid') state.setViewMode('viewer');
      state.enterCropMode();
    },
    toggleCompareMode: () => {
      const state = useViewerStore.getState();
      if (state.viewMode === 'compare') state.exitCompareMode();
      else state.enterCompareMode();
    },
    toggleMarkedCurrent: () => {
      const path = useViewerStore.getState().currentImagePath;
      if (path) toggleMarkFromUi(path);
    },
    toggleBurstAnalysis: () => {
      const burst = useBurstAnalysisStore.getState();
      const nextEnabled = !burst.enabled;
      burst.setEnabled(nextEnabled);
      useToastStore.getState().pushToast({
        kind: 'info',
        title: 'Burst analysis',
        message: nextEnabled
          ? 'Burst & sharpness analysis enabled.'
          : 'Burst & sharpness analysis disabled.',
      });
    },
    jumpToSharpestInBurst: () => {
      const viewer = useViewerStore.getState();
      const burst = useBurstAnalysisStore.getState();
      if (!burst.enabled || !viewer.currentImagePath) {
        useToastStore.getState().pushToast({
          kind: 'info',
          title: 'Burst analysis',
          message: 'Enable Burst & Sharpness Analysis first.',
        });
        return;
      }
      const { groupByPath } = groupBurstImages(viewer.images, burst.metricsByPath);
      const group = groupByPath[viewer.currentImagePath];
      if (!group) {
        useToastStore.getState().pushToast({
          kind: 'info',
          title: 'Burst analysis',
          message: 'Current image is not part of a detected burst.',
        });
        return;
      }
      const targetIndex = viewer.images.findIndex((image) => image.path === group.sharpestPath);
      if (targetIndex >= 0) {
        viewer.setCurrentIndex(targetIndex);
        useToastStore.getState().pushToast({
          kind: 'success',
          title: 'Burst analysis',
          message: 'Jumped to sharpest shot in burst.',
        });
      }
    },
    markNonSharpestInBurst: () => {
      const viewer = useViewerStore.getState();
      const burst = useBurstAnalysisStore.getState();
      if (!burst.enabled || !viewer.currentImagePath) {
        useToastStore.getState().pushToast({
          kind: 'info',
          title: 'Burst analysis',
          message: 'Enable Burst & Sharpness Analysis first.',
        });
        return;
      }
      const { groups } = groupBurstImages(viewer.images, burst.metricsByPath);
      const toMark = getNonSharpestBurstPaths(groups, viewer.currentImagePath);
      if (toMark.length === 0) {
        useToastStore.getState().pushToast({
          kind: 'info',
          title: 'Burst analysis',
          message: 'No non-sharpest shots found in current burst.',
        });
        return;
      }
      viewer.updateMarkedPaths(toMark, true);
      useToastStore.getState().pushToast({
        kind: 'success',
        title: 'Burst culling',
        message: `Marked ${toMark.length} non-sharpest ${toMark.length === 1 ? 'shot' : 'shots'} in burst.`,
      });
    },
    toggleHistogram: () => useViewerAnalysisStore.getState().toggleHistogram(),
    toggleFocusPeaking: () => useViewerAnalysisStore.getState().toggleFocusPeaking(),
    toggleClippingOverlay: () => useViewerAnalysisStore.getState().toggleClippingOverlay(),
    toggleLoupe: () => useViewerAnalysisStore.getState().toggleLoupe(),
    toggleLookPreview: () => useViewerAnalysisStore.getState().toggleLookPreview(),
    smartFocusZoom: () => runSmartFocusZoom(),
  });
}

function runSmartFocusZoom(): void {
  const viewer = useViewerStore.getState();
  if (!viewer.currentImagePath) return;

  if (viewer.zoomMode !== 'fit') {
    viewer.setZoomMode('fit');
    return;
  }

  const img = document.querySelector<HTMLImageElement>('img[data-active-viewer-image="true"]');
  if (!img || !img.naturalWidth || !img.naturalHeight) {
    viewer.setZoomMode('actual');
    return;
  }

  const sample = sampleImageRgbaBounded(img, 160);
  const focus = sample
    ? detectSharpestFocusPoint(sample.data, sample.width, sample.height)
    : { x: 0.5, y: 0.5 };

  viewer.setZoomMode('actual');
  const panX = Math.round((0.5 - focus.x) * img.naturalWidth);
  const panY = Math.round((0.5 - focus.y) * img.naturalHeight);
  viewer.setPan(panX, panY);
}

/** Owns App callbacks that coordinate viewer/projector/slideshow commands. */
export function useAppViewerActions({
  appWindow,
  currentImagePath,
  isFullscreen,
  isSecondary,
  isProjectorOpen,
  openFolder,
  openFilePicker,
  openFolderPicker,
  goNext,
  goPrev,
  goFirst,
  goLast,
  refreshProjectorState,
  startSlideshow,
  setFullscreen,
  setShowPerformanceTelemetry,
  reset,
}: AppViewerActionsOptions) {
  const handleDoubleClick = useCallback(
    async (event: ReactMouseEvent) => {
      const target = event.target as HTMLElement;
      if (
        target.closest(
          'button, .settings-panel, .top-bar, .bottom-controls, .contact-sheet-overlay, .contact-sheet-quick-preview'
        ) ||
        !currentImagePath
      )
        return;
      try {
        await appWindow.setFullscreen(!isFullscreen);
        setFullscreen(!isFullscreen);
      } catch (error) {
        console.error('Failed to toggle fullscreen:', error);
      }
    },
    [appWindow, currentImagePath, isFullscreen, setFullscreen]
  );

  const handleGoHome = useCallback(async () => {
    try {
      if (isFullscreen) {
        await appWindow.setFullscreen(false);
        setFullscreen(false);
      }
    } catch (error) {
      console.error('Failed to exit fullscreen before returning home:', error);
    } finally {
      reset();
    }
  }, [appWindow, isFullscreen, reset, setFullscreen]);

  const handleOpenRecentFolder = useCallback(
    async (folderPath: string, filter: CurationFilter = 'all') => {
      await openFolder(folderPath, { curationFilter: filter });
    },
    [openFolder]
  );

  const handleToggleFullscreen = useCallback(
    () => toggleFullscreen(appWindow, setFullscreen),
    [appWindow, setFullscreen]
  );

  const handleTogglePerformanceTelemetry = useCallback(() => {
    const nextValue = !useViewerStore.getState().showPerformanceTelemetry;
    setPerformanceTelemetryEnabled(nextValue);
    setShowPerformanceTelemetry(nextValue);
  }, [setShowPerformanceTelemetry]);

  const handleResetPerformanceTelemetry = useCallback(() => resetPerformanceTelemetry(), []);

  const handleToggleProjector = useCallback(async () => {
    const state = useViewerStore.getState();
    if (state.currentImagePath === null || isSecondary) return;

    if (isProjectorOpen) {
      await closeSecondaryWindow();
    } else {
      await openSecondaryWindow();
      const { openProjectorInGridView } = useSettingsStore.getState().settings;
      if (openProjectorInGridView && useViewerStore.getState().viewMode !== 'grid') {
        useViewerStore.getState().setViewMode('grid');
      }
    }
    await refreshProjectorState();
  }, [isProjectorOpen, isSecondary, refreshProjectorState]);

  const handleCloseProjectorWindow = useCallback(async () => {
    try {
      await closeSecondaryWindow();
      await refreshProjectorState();
    } catch (error) {
      console.error('Failed to close projector window:', error);
    }
  }, [refreshProjectorState]);

  const handleExitGridView = useCallback(
    () => exitGridView(isProjectorOpen, refreshProjectorState),
    [isProjectorOpen, refreshProjectorState]
  );

  const handleNavigateViewHistory = useCallback(
    async (direction: 'back' | 'forward') => {
      const store = useViewerStore.getState();
      const target = store.peekViewHistoryTarget(direction);
      if (!target) {
        return false;
      }

      if (store.viewMode === 'grid' && target.viewMode !== 'grid' && isProjectorOpen) {
        const confirmed = await confirm('Leaving grid view will close projector mode. Continue?', {
          title: 'Projector mode',
          kind: 'warning',
        });
        if (!confirmed) {
          return false;
        }
        await closeSecondaryWindow();
        await refreshProjectorState();
      }

      return useViewerStore.getState().navigateViewHistory(direction);
    },
    [isProjectorOpen, refreshProjectorState]
  );

  const handleStartSlideshow = useCallback(async () => {
    const state = useViewerStore.getState();
    if (state.viewMode === 'grid' && !(await handleExitGridView())) return;
    if (state.viewMode !== 'viewer') state.setViewMode('viewer');
    await startSlideshow();
  }, [handleExitGridView, startSlideshow]);

  const commandPaletteCommands = useMemo(
    () =>
      createCommandPaletteCommands({
        openFilePicker,
        openFolderPicker,
        goNext,
        goPrev,
        goFirst,
        goLast,
        toggleFullscreen: handleToggleFullscreen,
        toggleProjector: handleToggleProjector,
        togglePerformanceTelemetry: handleTogglePerformanceTelemetry,
        resetPerformanceTelemetry: handleResetPerformanceTelemetry,
        startSlideshow: handleStartSlideshow,
      }),
    [
      goFirst,
      goLast,
      goNext,
      goPrev,
      handleResetPerformanceTelemetry,
      handleStartSlideshow,
      handleToggleFullscreen,
      handleTogglePerformanceTelemetry,
      handleToggleProjector,
      openFilePicker,
      openFolderPicker,
    ]
  );

  return {
    handleDoubleClick,
    handleGoHome,
    handleOpenRecentFolder,
    handleToggleFullscreen,
    handleTogglePerformanceTelemetry,
    handleResetPerformanceTelemetry,
    handleToggleProjector,
    handleCloseProjectorWindow,
    handleExitGridView,
    handleNavigateViewHistory,
    handleStartSlideshow,
    commandPaletteCommands,
  };
}
