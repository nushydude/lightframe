import { useEffect, useCallback, useRef } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useViewerStore } from '../state/viewerStore';
import { useSettingsStore } from '../state/settingsStore';
import {
  dispatchApplicationShortcut,
  dispatchCompareShortcut,
  dispatchCropShortcut,
  dispatchSecondaryWindowShortcut,
  dispatchViewerShortcut,
  type KeyboardHandlers,
} from '../services/keyboardShortcutDispatcher';

const MODAL_DIALOG_SELECTOR =
  '[role="dialog"], [role="alertdialog"], [aria-modal="true"], dialog[open]';
const CONTENT_EDITABLE_SELECTOR =
  '[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';

function isEditableShortcutTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  return (
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT' ||
    target.isContentEditable ||
    Boolean(target.closest(CONTENT_EDITABLE_SELECTOR))
  );
}

function hasActiveModalDialog(): boolean {
  return Boolean(document.querySelector(MODAL_DIALOG_SELECTOR));
}

/** Hook for handling all keyboard shortcuts */
export function useKeyboardShortcuts(
  handlers: KeyboardHandlers,
  options?: { isSecondary?: boolean }
) {
  const isSecondary = options?.isSecondary ?? false;
  const viewerState = useViewerStore(
    useShallow((state) => ({
      isFullscreen: state.isFullscreen,
      isSlideshowActive: state.isSlideshowActive,
      showSettings: state.showSettings,
      showCommandPalette: state.showCommandPalette,
      currentImagePath: state.currentImagePath,
      viewMode: state.viewMode,
      isCropMode: state.isCropMode,
      setFullscreen: state.setFullscreen,
      setShowSettings: state.setShowSettings,
      zoomIn: state.zoomIn,
      zoomOut: state.zoomOut,
      resetZoom: state.resetZoom,
      zoomMode: state.zoomMode,
      setZoomMode: state.setZoomMode,
      updateCropRect: state.updateCropRect,
      applyCropPreview: state.applyCropPreview,
      exitCropMode: state.exitCropMode,
      exitCompareMode: state.exitCompareMode,
      switchCompareFocus: state.switchCompareFocus,
      moveCompareFocusedCandidate: state.moveCompareFocusedCandidate,
      promoteFocusedComparePane: state.promoteFocusedComparePane,
    }))
  );
  const {
    isFullscreen,
    isSlideshowActive,
    showSettings,
    showCommandPalette,
    currentImagePath,
    viewMode,
    isCropMode,
    setFullscreen,
    setShowSettings,
    zoomIn,
    zoomOut,
    resetZoom,
    zoomMode,
    setZoomMode,
    updateCropRect,
    applyCropPreview,
    exitCropMode,
    exitCompareMode,
    switchCompareFocus,
    moveCompareFocusedCandidate,
    promoteFocusedComparePane,
  } = viewerState;

  const loopSlideshow = useSettingsStore((state) => state.settings.loopSlideshow);
  const lastUnhandledEscapeAtRef = useRef<number | null>(null);

  const handleKeyDown = useCallback(
    // fallow-ignore-next-line complexity -- keyboard command dispatch boundary
    (e: KeyboardEvent) => {
      // Don't handle shortcuts when typing in inputs or contentEditable elements
      if (isEditableShortcutTarget(e.target)) {
        return;
      }

      const modalDialogActive = hasActiveModalDialog();
      if (modalDialogActive && !showSettings && !showCommandPalette) {
        return;
      }

      if (isSecondary) {
        dispatchSecondaryWindowShortcut(e, {
          isFullscreen,
          setFullscreen,
          lastUnhandledEscapeAtRef,
        });
        return;
      }

      if (
        dispatchApplicationShortcut(e, {
          currentImagePath,
          isFullscreen,
          isSlideshowActive,
          showSettings,
          showCommandPalette,
          isCompareMode: viewMode === 'compare',
          isCropMode,
          loopSlideshow,
          zoomMode,
          setFullscreen,
          setShowSettings,
          setZoomMode,
          handlers,
          lastUnhandledEscapeAtRef,
        })
      )
        return;

      if (showSettings || showCommandPalette || modalDialogActive) {
        return;
      }

      const cropResult = dispatchCropShortcut(e, {
        isCropMode,
        cropRect: useViewerStore.getState().cropRect,
        updateCropRect,
        applyCropPreview,
        exitCropMode,
      });
      if (cropResult !== 'unmatched') {
        if (e.key === 'Escape') {
          lastUnhandledEscapeAtRef.current = null;
        }
        return;
      }

      if (
        dispatchCompareShortcut(e, {
          isCompareMode: viewMode === 'compare',
          exitCompareMode,
          switchCompareFocus,
          moveCompareFocusedCandidate,
          promoteFocusedComparePane,
        })
      ) {
        return;
      }

      dispatchViewerShortcut(e, {
        viewMode,
        currentImagePath,
        isSlideshowActive,
        loopSlideshow,
        handlers,
        resetZoom,
        setZoomMode,
        zoomIn,
        zoomOut,
      });
    },
    [
      handlers,
      isSecondary,
      isFullscreen,
      isSlideshowActive,
      showSettings,
      showCommandPalette,
      currentImagePath,
      viewMode,
      isCropMode,
      loopSlideshow,
      setFullscreen,
      setShowSettings,
      zoomMode,
      setZoomMode,
      zoomIn,
      zoomOut,
      resetZoom,
      updateCropRect,
      applyCropPreview,
      exitCropMode,
      exitCompareMode,
      switchCompareFocus,
      moveCompareFocusedCandidate,
      promoteFocusedComparePane,
    ]
  );

  useEffect(() => {
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [handleKeyDown]);
}
