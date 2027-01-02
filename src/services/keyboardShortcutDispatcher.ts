import type { NormalizedCropRect } from './cropMath';
import { nudgeCropRectInDirection } from './cropMath';
import {
  beginNavigationKeydownTelemetry,
  cancelPendingNavigationKeydownTelemetry,
} from './performanceTelemetry';
import { useViewerStore } from '../state/viewerStore';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { revealCurrentImage } from './viewerActions';

export interface KeyboardHandlers {
  openFilePicker: () => void;
  openCurrentImageInEditor: () => void | Promise<void>;
  copyCurrentImagePath: () => void | Promise<void>;
  goNext: (loop?: boolean) => boolean;
  goPrev: (loop?: boolean) => boolean;
  goFirst: () => void;
  goLast: () => void;
  refreshFolder: () => void;
  deleteCurrentImage: (options?: { skipConfirmation?: boolean }) => void | Promise<void>;
  undoLastDelete?: () => void | Promise<boolean | void>;
  startSlideshow: () => void;
  stopSlideshow: () => void | Promise<void>;
  toggleSlideshowPause: () => void;
  openCommandPalette: () => void;
  toggleGridView: () => void;
  togglePerformanceTelemetry: () => void;
  toggleFavoriteCurrent: () => void;
  toggleMarkedCurrent: () => void;
  setRatingCurrent: (rating: number) => void;
  navigateHistoryBack?: () => boolean | void | Promise<boolean | void>;
  navigateHistoryForward?: () => boolean | void | Promise<boolean | void>;
}

export interface ApplicationShortcutContext {
  currentImagePath: string | null;
  isFullscreen: boolean;
  isSlideshowActive: boolean;
  showSettings: boolean;
  showCommandPalette: boolean;
  isCompareMode: boolean;
  isCropMode: boolean;
  loopSlideshow: boolean;
  zoomMode: 'fit' | 'fill' | 'actual' | 'custom';
  setFullscreen: (fullscreen: boolean) => void;
  setShowSettings: (visible: boolean) => void;
  setZoomMode: (mode: 'fit' | 'fill' | 'actual' | 'custom') => void;
  handlers: KeyboardHandlers;
  lastUnhandledEscapeAtRef: { current: number | null };
}

function dispatchFileShortcut(event: KeyboardEvent, context: ApplicationShortcutContext): boolean {
  const { handlers } = context;
  if (!event.ctrlKey) return false;
  if (!event.shiftKey && !event.altKey && ['o', 'O'].includes(event.key)) {
    event.preventDefault();
    handlers.openFilePicker();
    return true;
  }
  if (!event.shiftKey && !event.altKey && ['e', 'E'].includes(event.key)) {
    event.preventDefault();
    if (context.currentImagePath) void handlers.openCurrentImageInEditor();
    return true;
  }
  if (event.shiftKey && !event.altKey && ['o', 'O'].includes(event.key)) {
    event.preventDefault();
    void revealCurrentImage(context.currentImagePath);
    return true;
  }
  if (event.shiftKey && ['c', 'C'].includes(event.key)) {
    event.preventDefault();
    if (context.currentImagePath) void handlers.copyCurrentImagePath();
    return true;
  }
  return false;
}

function dispatchUndoShortcut(event: KeyboardEvent, context: ApplicationShortcutContext): boolean {
  if (!event.ctrlKey || event.shiftKey || event.altKey || event.metaKey) return false;
  if (event.key !== 'z' && event.key !== 'Z') return false;
  const state = useViewerStore.getState();
  if (state.isCropMode) return false;
  event.preventDefault();
  if (context.currentImagePath && state.pendingEditsByPath[context.currentImagePath]) {
    state.undoLastEdit(context.currentImagePath);
  } else {
    void context.handlers.undoLastDelete?.();
  }
  return true;
}

function dispatchPanelShortcut(event: KeyboardEvent, context: ApplicationShortcutContext): boolean {
  const { handlers } = context;
  if (!event.ctrlKey) return false;
  if (event.key === ',') {
    event.preventDefault();
    context.setShowSettings(!context.showSettings);
    return true;
  }
  if (
    (!event.shiftKey && ['k', 'K'].includes(event.key)) ||
    (event.shiftKey && ['p', 'P'].includes(event.key))
  ) {
    event.preventDefault();
    if (!context.showCommandPalette) handlers.openCommandPalette();
    return true;
  }
  if (event.shiftKey && event.key === 'F12') {
    event.preventDefault();
    handlers.togglePerformanceTelemetry();
    return true;
  }
  return false;
}

function dispatchApplicationModifierShortcut(
  event: KeyboardEvent,
  context: ApplicationShortcutContext
): boolean {
  return (
    dispatchUndoShortcut(event, context) ||
    dispatchFileShortcut(event, context) ||
    dispatchPanelShortcut(event, context)
  );
}

function dispatchEscapeShortcut(
  event: KeyboardEvent,
  context: ApplicationShortcutContext
): boolean {
  if (event.key !== 'Escape') return false;
  const { handlers } = context;

  const clearPendingEscapeQuit = () => {
    context.lastUnhandledEscapeAtRef.current = null;
  };
  if (context.showSettings) {
    event.preventDefault();
    clearPendingEscapeQuit();
    context.setShowSettings(false);
    return true;
  }
  if (context.isCompareMode || context.isCropMode) return false;

  event.preventDefault();
  if (context.isSlideshowActive) {
    clearPendingEscapeQuit();
    void handlers.stopSlideshow();
  } else if (context.zoomMode !== 'fit') {
    clearPendingEscapeQuit();
    context.setZoomMode('fit');
  } else if (context.isFullscreen) {
    clearPendingEscapeQuit();
    void exitFullscreen(context);
  } else {
    handleEscapeQuit(context, clearPendingEscapeQuit);
  }
  return true;
}

function toggleWindowFullscreen(
  isFullscreen: boolean,
  setFullscreen: (fullscreen: boolean) => void
): void {
  try {
    const newFullscreen = !isFullscreen;
    void getCurrentWindow()
      .setFullscreen(newFullscreen)
      .then(() => setFullscreen(newFullscreen))
      .catch((error) => {
        console.error('Failed to toggle fullscreen:', error);
      });
  } catch (error) {
    console.error('Failed to toggle fullscreen:', error);
  }
}

function exitFullscreen(context: { setFullscreen: (fullscreen: boolean) => void }): Promise<void> {
  return getCurrentWindow()
    .setFullscreen(false)
    .then(() => context.setFullscreen(false))
    .catch((error) => console.error('Failed to exit fullscreen:', error));
}

function handleEscapeQuit(
  context: { lastUnhandledEscapeAtRef: { current: number | null } },
  clearPendingEscapeQuit: () => void
): void {
  const now = Date.now();
  if (
    context.lastUnhandledEscapeAtRef.current !== null &&
    now - context.lastUnhandledEscapeAtRef.current <= 500
  ) {
    clearPendingEscapeQuit();
    void getCurrentWindow()
      .close()
      .catch((error) => {
        console.error('Failed to close window after double Escape:', error);
      });
    return;
  }
  context.lastUnhandledEscapeAtRef.current = now;
}

/** Handles display-safe shortcuts (F11 fullscreen, Escape exit/close) on secondary projector windows. */
export function dispatchSecondaryWindowShortcut(
  event: KeyboardEvent,
  context: {
    isFullscreen: boolean;
    setFullscreen: (fullscreen: boolean) => void;
    lastUnhandledEscapeAtRef: { current: number | null };
  }
): boolean {
  if (event.key === 'F11' && !event.ctrlKey && !event.metaKey && !event.altKey) {
    event.preventDefault();
    toggleWindowFullscreen(context.isFullscreen, context.setFullscreen);
    return true;
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    const clearPendingEscapeQuit = () => {
      context.lastUnhandledEscapeAtRef.current = null;
    };
    if (context.isFullscreen) {
      clearPendingEscapeQuit();
      void exitFullscreen(context);
    } else {
      handleEscapeQuit(context, clearPendingEscapeQuit);
    }
    return true;
  }
  return false;
}

function dispatchWindowShortcut(
  event: KeyboardEvent,
  context: ApplicationShortcutContext
): boolean {
  const { handlers } = context;
  if (event.key === 'F11') {
    event.preventDefault();
    toggleWindowFullscreen(context.isFullscreen, context.setFullscreen);
    return true;
  }
  if (event.key === 'F5') {
    event.preventDefault();
    if (!context.isSlideshowActive) handlers.startSlideshow();
    return true;
  }
  if (event.key === 'F6') {
    event.preventDefault();
    handlers.refreshFolder();
    return true;
  }
  if (event.ctrlKey && event.key === '0') {
    event.preventDefault();
    context.setZoomMode('fit');
    return true;
  }
  if (event.ctrlKey && ['r', 'R'].includes(event.key)) {
    event.preventDefault();
    handlers.refreshFolder();
    return true;
  }
  return false;
}

function dispatchCurationActionShortcut(
  event: KeyboardEvent,
  context: ApplicationShortcutContext
): boolean {
  const { handlers } = context;
  if (
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    ['g', 'G'].includes(event.key) &&
    context.currentImagePath
  ) {
    event.preventDefault();
    handlers.toggleGridView();
    return true;
  }
  if (!event.ctrlKey && !event.metaKey && !event.altKey && ['f', 'F'].includes(event.key)) {
    event.preventDefault();
    if (context.currentImagePath) handlers.toggleFavoriteCurrent();
    return true;
  }
  if (!event.ctrlKey && !event.metaKey && !event.altKey && ['m', 'M'].includes(event.key)) {
    event.preventDefault();
    if (context.currentImagePath) handlers.toggleMarkedCurrent();
    return true;
  }
  return false;
}

function dispatchRatingShortcut(
  event: KeyboardEvent,
  context: ApplicationShortcutContext
): boolean {
  if (
    !event.ctrlKey &&
    !event.metaKey &&
    event.altKey &&
    !event.shiftKey &&
    /^[0-5]$/.test(event.key)
  ) {
    event.preventDefault();
    if (context.currentImagePath) context.handlers.setRatingCurrent(Number(event.key));
    return true;
  }
  return false;
}

function dispatchViewHistoryShortcut(
  event: KeyboardEvent,
  context: ApplicationShortcutContext
): boolean {
  if (!event.altKey || event.ctrlKey || event.shiftKey || event.metaKey) {
    return false;
  }
  if (event.key === 'ArrowLeft') {
    event.preventDefault();
    void context.handlers.navigateHistoryBack?.();
    return true;
  }
  if (event.key === 'ArrowRight') {
    event.preventDefault();
    void context.handlers.navigateHistoryForward?.();
    return true;
  }
  return false;
}

function dispatchDirectApplicationShortcut(
  event: KeyboardEvent,
  context: ApplicationShortcutContext
): boolean {
  return (
    dispatchViewHistoryShortcut(event, context) ||
    dispatchCurationActionShortcut(event, context) ||
    dispatchRatingShortcut(event, context)
  );
}

/** Handles shortcuts owned by the application shell rather than the viewer. */
export function dispatchApplicationShortcut(
  event: KeyboardEvent,
  context: ApplicationShortcutContext
): boolean {
  if (context.showCommandPalette) return true;
  if (context.showSettings) {
    if (event.ctrlKey && !event.shiftKey && !event.altKey && event.key === ',') {
      event.preventDefault();
      context.setShowSettings(false);
      return true;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      context.lastUnhandledEscapeAtRef.current = null;
      context.setShowSettings(false);
      return true;
    }
    return true;
  }
  if (dispatchApplicationModifierShortcut(event, context)) return true;
  if (dispatchEscapeShortcut(event, context)) return true;
  if (dispatchWindowShortcut(event, context)) return true;
  return dispatchDirectApplicationShortcut(event, context);
}

export function dispatchCropShortcut(
  event: KeyboardEvent,
  context: {
    isCropMode: boolean;
    cropRect: NormalizedCropRect | null;
    updateCropRect: (rect: NormalizedCropRect) => void;
    applyCropPreview: () => void;
    exitCropMode: () => void;
  }
): 'handled' | 'blocked' | 'unmatched' {
  if (!context.isCropMode) return 'unmatched';
  if (event.key === 'Escape') {
    event.preventDefault();
    context.exitCropMode();
    return 'handled';
  }
  if (event.key === 'Enter') {
    event.preventDefault();
    context.applyCropPreview();
    return 'handled';
  }
  if (!context.cropRect) return 'blocked';
  if (!['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) {
    return 'unmatched';
  }

  event.preventDefault();
  const image = document.querySelector('.image-canvas img') as HTMLImageElement | null;
  const imageWidth = image?.naturalWidth ?? image?.width ?? 1;
  const imageHeight = image?.naturalHeight ?? image?.height ?? 1;
  context.updateCropRect(
    nudgeCropRectInDirection(
      context.cropRect,
      event.key as 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight',
      event.shiftKey ? 10 : 1,
      imageWidth,
      imageHeight
    )
  );
  return 'handled';
}

const COMPARE_ENTER_PASSTHROUGH_SELECTOR =
  'button, a[href], summary, [role="button"], [role="menuitem"]';
const COMPARE_ARROW_PASSTHROUGH_SELECTOR =
  'input[type="range"], [role="slider"], [role="separator"]';
const COMPARE_TAB_PASSTHROUGH_SELECTOR =
  '.compare-toolbar, .compare-header, button, a[href], summary, input, select, [role="toolbar"], [role="slider"], [role="button"]';

export function dispatchCompareShortcut(
  event: KeyboardEvent,
  context: {
    isCompareMode: boolean;
    exitCompareMode: () => void;
    switchCompareFocus: () => void;
    moveCompareFocusedCandidate: (offset: -1 | 1) => void;
    promoteFocusedComparePane: () => void;
  }
): boolean {
  if (!context.isCompareMode) return false;
  const target = event.target instanceof Element ? event.target : null;
  if (event.key === 'Enter' && target?.closest(COMPARE_ENTER_PASSTHROUGH_SELECTOR)) {
    return false;
  }
  if (
    (event.key === 'ArrowLeft' || event.key === 'ArrowRight') &&
    target?.closest(COMPARE_ARROW_PASSTHROUGH_SELECTOR)
  ) {
    return false;
  }
  if (
    event.key === 'Tab' &&
    (event.shiftKey || target?.closest(COMPARE_TAB_PASSTHROUGH_SELECTOR))
  ) {
    return false;
  }
  const action = {
    Escape: context.exitCompareMode,
    Tab: context.switchCompareFocus,
    ArrowLeft: () => context.moveCompareFocusedCandidate(-1),
    ArrowRight: () => context.moveCompareFocusedCandidate(1),
    Enter: context.promoteFocusedComparePane,
  }[event.key];
  if (!action) return false;
  event.preventDefault();
  action();
  return true;
}

export interface ViewerShortcutContext {
  viewMode: 'viewer' | 'grid' | 'compare';
  currentImagePath: string | null;
  isSlideshowActive: boolean;
  loopSlideshow: boolean;
  handlers: KeyboardHandlers;
  resetZoom: () => void;
  setZoomMode: (mode: 'fit' | 'fill' | 'actual' | 'custom') => void;
  zoomIn: () => void;
  zoomOut: () => void;
}

function dispatchDeleteShortcut(event: KeyboardEvent, context: ViewerShortcutContext): boolean {
  if (event.key !== 'Delete' || event.ctrlKey || event.metaKey || event.altKey) return false;
  event.preventDefault();
  if (context.currentImagePath) {
    void context.handlers.deleteCurrentImage({ skipConfirmation: event.shiftKey });
  }
  return true;
}

function dispatchSpaceShortcut(event: KeyboardEvent, context: ViewerShortcutContext): boolean {
  if (event.key !== ' ' && event.code !== 'Space') return false;
  event.preventDefault();
  if (context.isSlideshowActive) {
    context.handlers.toggleSlideshowPause();
  } else {
    beginNavigationKeydownTelemetry('next');
    if (!context.handlers.goNext()) cancelPendingNavigationKeydownTelemetry();
  }
  return true;
}

function dispatchDirectionalNavigationShortcut(
  event: KeyboardEvent,
  context: ViewerShortcutContext
): boolean {
  if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return false;
  event.preventDefault();
  const direction = event.key === 'ArrowRight' ? 'next' : 'prev';
  beginNavigationKeydownTelemetry(direction);
  const moved =
    direction === 'next'
      ? context.handlers.goNext(context.loopSlideshow)
      : context.handlers.goPrev(context.loopSlideshow);
  if (!moved) cancelPendingNavigationKeydownTelemetry();
  return true;
}

function dispatchNavigationShortcut(event: KeyboardEvent, context: ViewerShortcutContext): boolean {
  if (dispatchDeleteShortcut(event, context)) return true;
  if (dispatchSpaceShortcut(event, context)) return true;
  return dispatchDirectionalNavigationShortcut(event, context);
}

function dispatchViewerCommandShortcut(event: KeyboardEvent, context: ViewerShortcutContext): void {
  if (event.ctrlKey || event.metaKey || event.altKey) {
    return;
  }
  const { handlers } = context;
  const action = {
    Home: handlers.goFirst,
    End: handlers.goLast,
    '0': context.resetZoom,
    '1': () => context.setZoomMode('actual'),
    '+': context.zoomIn,
    '=': context.zoomIn,
    '-': context.zoomOut,
    i: () => window.dispatchEvent(new CustomEvent('toggle-exif')),
    I: () => window.dispatchEvent(new CustomEvent('toggle-exif')),
    l: () => useViewerStore.getState().rotateCounterClockwise(),
    L: () => useViewerStore.getState().rotateCounterClockwise(),
    r: () => useViewerStore.getState().rotateClockwise(),
    R: () => useViewerStore.getState().rotateClockwise(),
  }[event.key];

  if (!action) {
    return;
  }
  event.preventDefault();
  action();
}

export function dispatchViewerShortcut(event: KeyboardEvent, context: ViewerShortcutContext): void {
  if (context.viewMode === 'grid') return;
  if (dispatchNavigationShortcut(event, context)) return;
  dispatchViewerCommandShortcut(event, context);
}
