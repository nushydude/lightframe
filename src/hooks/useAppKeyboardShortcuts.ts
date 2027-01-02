import { useMemo, useRef } from 'react';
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

export interface UseAppKeyboardShortcutsOptions {
  isSecondary?: boolean;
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
}

export function useAppKeyboardShortcuts(options: UseAppKeyboardShortcutsOptions) {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const handlers = useMemo<KeyboardHandlers>(
    () => ({
      openFilePicker: () => optionsRef.current.openFilePicker(),
      openCurrentImageInEditor: () =>
        openCurrentImageInEditor(useViewerStore.getState().currentImagePath),
      copyCurrentImagePath: () => copyCurrentImagePath(useViewerStore.getState().currentImagePath),
      goNext: (loop) => optionsRef.current.goNext(loop),
      goPrev: (loop) => optionsRef.current.goPrev(loop),
      goFirst: () => optionsRef.current.goFirst(),
      goLast: () => optionsRef.current.goLast(),
      refreshFolder: () => optionsRef.current.refreshFolder(),
      deleteCurrentImage: (deleteOptions) =>
        deleteCurrentImage({
          currentImagePath: useViewerStore.getState().currentImagePath,
          removeImagesByPaths: useViewerStore.getState().removeImagesByPaths,
          skipConfirmation: deleteOptions?.skipConfirmation,
        }),
      undoLastDelete: () => undoLastDeletedImage(),
      startSlideshow: () => optionsRef.current.startSlideshow(),
      stopSlideshow: () => optionsRef.current.stopSlideshow(),
      toggleSlideshowPause: () => optionsRef.current.toggleSlideshowPause(),
      openCommandPalette: () => optionsRef.current.openCommandPalette(),
      toggleGridView: () => {
        const state = useViewerStore.getState();
        if (state.viewMode === 'viewer') {
          state.setViewMode('grid');
          return;
        }
        void optionsRef.current.handleExitGridView();
      },
      togglePerformanceTelemetry: () => optionsRef.current.togglePerformanceTelemetry(),
      toggleFavoriteCurrent: () => {
        const path = useViewerStore.getState().currentImagePath;
        if (path) void toggleFavoriteFromUi(path, undefined, optionsRef.current.toggleFavorite);
      },
      toggleMarkedCurrent: () => {
        const path = useViewerStore.getState().currentImagePath;
        if (path) toggleMarkFromUi(path);
      },
      setRatingCurrent: (rating) => {
        const path = useViewerStore.getState().currentImagePath;
        if (path) void optionsRef.current.setRating(path, rating);
      },
      navigateHistoryBack: () =>
        optionsRef.current.navigateHistoryBack
          ? optionsRef.current.navigateHistoryBack()
          : useViewerStore.getState().navigateViewHistory('back'),
      navigateHistoryForward: () =>
        optionsRef.current.navigateHistoryForward
          ? optionsRef.current.navigateHistoryForward()
          : useViewerStore.getState().navigateViewHistory('forward'),
    }),
    []
  );

  useKeyboardShortcuts(handlers, { isSecondary: options.isSecondary });
}
