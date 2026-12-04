import { useKeyboardShortcuts } from './useKeyboardShortcuts';
import { useViewerStore } from '../state/viewerStore';
import type { KeyboardHandlers } from '../services/keyboardShortcutDispatcher';
import {
  copyCurrentImagePath,
  deleteCurrentImage,
  openCurrentImageInEditor,
  undoLastDeletedImage,
} from '../services/viewerActions';
import { toggleFavoriteFromUi, toggleMarkFromUi } from '../services/directCurationActions';

export function useAppKeyboardShortcuts({
  openFilePicker,
  goNext,
  goPrev,
  goFirst,
  goLast,
  refreshFolder,
  startSlideshow,
  stopSlideshow,
  toggleSlideshowPause,
  openCommandPalette,
  togglePerformanceTelemetry,
  handleExitGridView,
  navigateHistoryBack,
  navigateHistoryForward,
  toggleFavorite,
  setRating,
}: {
  openFilePicker: KeyboardHandlers['openFilePicker'];
  goNext: KeyboardHandlers['goNext'];
  goPrev: KeyboardHandlers['goPrev'];
  goFirst: KeyboardHandlers['goFirst'];
  goLast: KeyboardHandlers['goLast'];
  refreshFolder: KeyboardHandlers['refreshFolder'];
  startSlideshow: KeyboardHandlers['startSlideshow'];
  stopSlideshow: KeyboardHandlers['stopSlideshow'];
  toggleSlideshowPause: KeyboardHandlers['toggleSlideshowPause'];
  openCommandPalette: KeyboardHandlers['openCommandPalette'];
  togglePerformanceTelemetry: KeyboardHandlers['togglePerformanceTelemetry'];
  handleExitGridView: () => Promise<boolean>;
  navigateHistoryBack?: KeyboardHandlers['navigateHistoryBack'];
  navigateHistoryForward?: KeyboardHandlers['navigateHistoryForward'];
  toggleFavorite: (path: string) => Promise<unknown>;
  setRating: (path: string, rating: number) => Promise<unknown>;
}) {
  const handlers: KeyboardHandlers = {
    openFilePicker,
    openCurrentImageInEditor: () =>
      openCurrentImageInEditor(useViewerStore.getState().currentImagePath),
    copyCurrentImagePath: () => copyCurrentImagePath(useViewerStore.getState().currentImagePath),
    goNext,
    goPrev,
    goFirst,
    goLast,
    refreshFolder,
    deleteCurrentImage: (options) =>
      deleteCurrentImage({
        currentImagePath: useViewerStore.getState().currentImagePath,
        removeImagesByPaths: useViewerStore.getState().removeImagesByPaths,
        skipConfirmation: options?.skipConfirmation,
      }),
    undoLastDelete: () => undoLastDeletedImage(),
    startSlideshow,
    stopSlideshow,
    toggleSlideshowPause,
    openCommandPalette,
    toggleGridView: () => {
      const state = useViewerStore.getState();
      if (state.viewMode === 'viewer') {
        state.setViewMode('grid');
        return;
      }
      void handleExitGridView();
    },
    togglePerformanceTelemetry,
    toggleFavoriteCurrent: () => {
      const path = useViewerStore.getState().currentImagePath;
      if (path) void toggleFavoriteFromUi(path, undefined, toggleFavorite);
    },
    toggleMarkedCurrent: () => {
      const path = useViewerStore.getState().currentImagePath;
      if (path) toggleMarkFromUi(path);
    },
    setRatingCurrent: (rating) => {
      const path = useViewerStore.getState().currentImagePath;
      if (path) void setRating(path, rating);
    },
    navigateHistoryBack:
      navigateHistoryBack ?? (() => useViewerStore.getState().navigateViewHistory('back')),
    navigateHistoryForward:
      navigateHistoryForward ?? (() => useViewerStore.getState().navigateViewHistory('forward')),
  };

  useKeyboardShortcuts(handlers);
}
