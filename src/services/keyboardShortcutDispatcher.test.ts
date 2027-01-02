import { describe, expect, it, vi } from 'vitest';
import { useViewerStore } from '../state/viewerStore';
import {
  dispatchApplicationShortcut,
  dispatchCompareShortcut,
  dispatchCropShortcut,
  dispatchViewerShortcut,
  type KeyboardHandlers,
  type ApplicationShortcutContext,
  type ViewerShortcutContext,
} from './keyboardShortcutDispatcher';

function handlers(overrides: Partial<KeyboardHandlers> = {}): KeyboardHandlers {
  return {
    openFilePicker: vi.fn(),
    openCurrentImageInEditor: vi.fn(),
    copyCurrentImagePath: vi.fn(),
    goNext: vi.fn(() => true),
    goPrev: vi.fn(() => true),
    goFirst: vi.fn(),
    goLast: vi.fn(),
    refreshFolder: vi.fn(),
    deleteCurrentImage: vi.fn(),
    startSlideshow: vi.fn(),
    stopSlideshow: vi.fn(),
    toggleSlideshowPause: vi.fn(),
    openCommandPalette: vi.fn(),
    toggleGridView: vi.fn(),
    togglePerformanceTelemetry: vi.fn(),
    toggleFavoriteCurrent: vi.fn(),
    toggleMarkedCurrent: vi.fn(),
    setRatingCurrent: vi.fn(),
    ...overrides,
  };
}

function applicationContext(
  shortcutHandlers: KeyboardHandlers,
  overrides: Partial<ApplicationShortcutContext> = {}
): ApplicationShortcutContext {
  return {
    currentImagePath: 'C:/Images/a.jpg',
    isFullscreen: false,
    isSlideshowActive: false,
    showSettings: false,
    showCommandPalette: false,
    isCompareMode: false,
    isCropMode: false,
    loopSlideshow: false,
    zoomMode: 'fit',
    setFullscreen: vi.fn(),
    setShowSettings: vi.fn(),
    setZoomMode: vi.fn(),
    handlers: shortcutHandlers,
    lastUnhandledEscapeAtRef: { current: null },
    ...overrides,
  };
}

describe('dispatchApplicationShortcut', () => {
  it('handles shell commands synchronously before viewer dispatch', () => {
    const openFilePicker = vi.fn();
    const setZoomMode = vi.fn();
    const shortcutHandlers = handlers({ openFilePicker });
    const context = applicationContext(shortcutHandlers, { setZoomMode });

    const openEvent = new KeyboardEvent('keydown', { key: 'o', ctrlKey: true, cancelable: true });
    expect(dispatchApplicationShortcut(openEvent, context)).toBe(true);
    expect(openEvent.defaultPrevented).toBe(true);
    expect(openFilePicker).toHaveBeenCalledTimes(1);

    const resetEvent = new KeyboardEvent('keydown', {
      key: '0',
      ctrlKey: true,
      cancelable: true,
    });
    expect(dispatchApplicationShortcut(resetEvent, context)).toBe(true);
    expect(setZoomMode).toHaveBeenCalledWith('fit');
  });

  it('dispatches direct curation actions only for unmodified keys', () => {
    const toggleFavoriteCurrent = vi.fn();
    const toggleGridView = vi.fn();
    const shortcutHandlers = handlers({ toggleFavoriteCurrent, toggleGridView });
    const context = applicationContext(shortcutHandlers);

    const event = new KeyboardEvent('keydown', { key: 'f', cancelable: true });
    expect(dispatchApplicationShortcut(event, context)).toBe(true);
    expect(toggleFavoriteCurrent).toHaveBeenCalledTimes(1);

    const ctrlG = new KeyboardEvent('keydown', { key: 'g', ctrlKey: true, cancelable: true });
    expect(dispatchApplicationShortcut(ctrlG, context)).toBe(false);
    expect(toggleGridView).not.toHaveBeenCalled();
  });

  it('blocks modifier shortcuts when command palette or settings modal is open', () => {
    const openFilePicker = vi.fn();
    const setShowSettings = vi.fn();
    const toggleGridView = vi.fn();
    const shortcutHandlers = handlers({ openFilePicker, toggleGridView });

    const paletteContext = applicationContext(shortcutHandlers, {
      showCommandPalette: true,
      setShowSettings,
    });
    const ctrlO = new KeyboardEvent('keydown', { key: 'O', ctrlKey: true, cancelable: true });
    expect(dispatchApplicationShortcut(ctrlO, paletteContext)).toBe(true);
    expect(openFilePicker).not.toHaveBeenCalled();

    const settingsContext = applicationContext(shortcutHandlers, {
      showSettings: true,
      setShowSettings,
    });
    expect(
      dispatchApplicationShortcut(
        new KeyboardEvent('keydown', { key: 'g', cancelable: true }),
        settingsContext
      )
    ).toBe(true);
    expect(toggleGridView).not.toHaveBeenCalled();

    const escapeEvent = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    expect(dispatchApplicationShortcut(escapeEvent, settingsContext)).toBe(true);
    expect(setShowSettings).toHaveBeenCalledWith(false);
  });

  it('defers Escape handling to crop mode when crop mode is active', () => {
    const setZoomMode = vi.fn();
    const setFullscreen = vi.fn();
    const setShowSettings = vi.fn();
    const stopSlideshow = vi.fn();
    const lastUnhandledEscapeAtRef = { current: 1234 };

    for (const overrides of [
      { zoomMode: 'fit' as const },
      { zoomMode: 'actual' as const },
      { isFullscreen: true },
    ]) {
      const escapeEvent = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
      const handled = dispatchApplicationShortcut(
        escapeEvent,
        applicationContext(handlers({ stopSlideshow }), {
          isCropMode: true,
          setZoomMode,
          setFullscreen,
          setShowSettings,
          lastUnhandledEscapeAtRef,
          ...overrides,
        })
      );

      expect(handled).toBe(false);
      expect(escapeEvent.defaultPrevented).toBe(false);
      expect(lastUnhandledEscapeAtRef.current).toBe(1234);
    }

    expect(setZoomMode).not.toHaveBeenCalled();
    expect(setFullscreen).not.toHaveBeenCalled();
    expect(setShowSettings).not.toHaveBeenCalled();
    expect(stopSlideshow).not.toHaveBeenCalled();

    const settingsEscape = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    expect(
      dispatchApplicationShortcut(
        settingsEscape,
        applicationContext(handlers(), {
          isCropMode: true,
          showSettings: true,
          setShowSettings,
          lastUnhandledEscapeAtRef,
        })
      )
    ).toBe(true);
    expect(setShowSettings).toHaveBeenCalledWith(false);
  });
});

function viewerContext(
  shortcutHandlers: KeyboardHandlers,
  overrides: Partial<ViewerShortcutContext> = {}
): ViewerShortcutContext {
  return {
    viewMode: 'viewer',
    currentImagePath: 'C:/Images/a.jpg',
    isSlideshowActive: false,
    loopSlideshow: false,
    handlers: shortcutHandlers,
    resetZoom: vi.fn(),
    setZoomMode: vi.fn(),
    zoomIn: vi.fn(),
    zoomOut: vi.fn(),
    ...overrides,
  };
}

describe('dispatchCropShortcut', () => {
  it('blocks viewer navigation while crop mode is waiting for a crop rectangle', () => {
    const event = new KeyboardEvent('keydown', { key: 'ArrowRight', cancelable: true });

    expect(
      dispatchCropShortcut(event, {
        isCropMode: true,
        cropRect: null,
        updateCropRect: vi.fn(),
        applyCropPreview: vi.fn(),
        exitCropMode: vi.fn(),
      })
    ).toBe('blocked');
    expect(event.defaultPrevented).toBe(false);
  });
});

describe('dispatchViewerShortcut', () => {
  it('dispatches viewer commands synchronously so browser defaults can be prevented', () => {
    const resetZoom = vi.fn();
    const event = new KeyboardEvent('keydown', { key: '0', cancelable: true });

    dispatchViewerShortcut(event, viewerContext(handlers(), { resetZoom }));

    expect(event.defaultPrevented).toBe(true);
    expect(resetZoom).toHaveBeenCalledTimes(1);
  });

  it('forwards the slideshow loop setting when navigating with an arrow key', () => {
    const goNext = vi.fn(() => true);
    const shortcutHandlers = handlers({ goNext });
    const event = new KeyboardEvent('keydown', { key: 'ArrowRight', cancelable: true });

    dispatchViewerShortcut(event, viewerContext(shortcutHandlers, { loopSlideshow: true }));

    expect(event.defaultPrevented).toBe(true);
    expect(goNext).toHaveBeenCalledWith(true);
  });

  it('pauses an active slideshow instead of advancing on Space', () => {
    const toggleSlideshowPause = vi.fn();
    const goNext = vi.fn(() => true);
    const shortcutHandlers = handlers({ goNext, toggleSlideshowPause });
    const event = new KeyboardEvent('keydown', { key: ' ', code: 'Space', cancelable: true });

    dispatchViewerShortcut(event, viewerContext(shortcutHandlers, { isSlideshowActive: true }));

    expect(toggleSlideshowPause).toHaveBeenCalledTimes(1);
    expect(goNext).not.toHaveBeenCalled();
  });

  it('dispatches Ctrl+Z to undoLastDelete when no pending edit exists', () => {
    useViewerStore.getState().reset();
    const undoLastDelete = vi.fn();
    const event = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, cancelable: true });

    const handled = dispatchApplicationShortcut(
      event,
      applicationContext(handlers({ undoLastDelete }), { currentImagePath: 'C:/images/a.jpg' })
    );

    expect(handled).toBe(true);
    expect(event.defaultPrevented).toBe(true);
    expect(undoLastDelete).toHaveBeenCalledTimes(1);
  });

  it('prefers undoLastEdit over undoLastDelete when current image has pending edits', () => {
    useViewerStore.getState().reset();
    useViewerStore.setState({
      currentImagePath: 'C:/images/a.jpg',
      pendingEditsByPath: {
        'C:/images/a.jpg': {
          rotationDegrees: 90,
          cropRect: null,
          pendingCropPreview: null,
          updatedAt: Date.now(),
          history: [{ rotationDegrees: 0, cropRect: null, pendingCropPreview: null }],
        },
      },
    });
    const undoLastDelete = vi.fn();
    const event = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, cancelable: true });

    const handled = dispatchApplicationShortcut(
      event,
      applicationContext(handlers({ undoLastDelete }), { currentImagePath: 'C:/images/a.jpg' })
    );

    expect(handled).toBe(true);
    expect(event.defaultPrevented).toBe(true);
    expect(undoLastDelete).not.toHaveBeenCalled();
    expect(useViewerStore.getState().pendingEditsByPath['C:/images/a.jpg']).toBeUndefined();
  });

  it('does not dispatch Ctrl+Z while in crop mode', () => {
    useViewerStore.getState().reset();
    useViewerStore.setState({ isCropMode: true });
    const undoLastDelete = vi.fn();
    const event = new KeyboardEvent('keydown', { key: 'z', ctrlKey: true, cancelable: true });

    const handled = dispatchApplicationShortcut(
      event,
      applicationContext(handlers({ undoLastDelete }), { currentImagePath: 'C:/images/a.jpg' })
    );

    expect(handled).toBe(false);
    expect(undoLastDelete).not.toHaveBeenCalled();
  });

  it('dispatches Alt+ArrowLeft and Alt+ArrowRight to view history navigation', () => {
    const navigateHistoryBack = vi.fn();
    const navigateHistoryForward = vi.fn();
    const context = applicationContext(handlers({ navigateHistoryBack, navigateHistoryForward }));

    const backEvent = new KeyboardEvent('keydown', {
      key: 'ArrowLeft',
      altKey: true,
      cancelable: true,
    });
    expect(dispatchApplicationShortcut(backEvent, context)).toBe(true);
    expect(backEvent.defaultPrevented).toBe(true);
    expect(navigateHistoryBack).toHaveBeenCalledTimes(1);

    const forwardEvent = new KeyboardEvent('keydown', {
      key: 'ArrowRight',
      altKey: true,
      cancelable: true,
    });
    expect(dispatchApplicationShortcut(forwardEvent, context)).toBe(true);
    expect(forwardEvent.defaultPrevented).toBe(true);
    expect(navigateHistoryForward).toHaveBeenCalledTimes(1);

    const plainArrow = new KeyboardEvent('keydown', { key: 'ArrowLeft', cancelable: true });
    expect(dispatchApplicationShortcut(plainArrow, context)).toBe(false);
    expect(navigateHistoryBack).toHaveBeenCalledTimes(1);

    const ctrlAltArrow = new KeyboardEvent('keydown', {
      key: 'ArrowLeft',
      altKey: true,
      ctrlKey: true,
      cancelable: true,
    });
    expect(dispatchApplicationShortcut(ctrlAltArrow, context)).toBe(false);
    expect(navigateHistoryBack).toHaveBeenCalledTimes(1);
  });

  it('dispatches Delete and Shift+Delete with skipConfirmation flag and ignores Ctrl/Alt/Meta+Delete', () => {
    const deleteCurrentImage = vi.fn();
    const shortcutHandlers = handlers({ deleteCurrentImage });

    const plainDelete = new KeyboardEvent('keydown', { key: 'Delete', cancelable: true });
    dispatchViewerShortcut(plainDelete, viewerContext(shortcutHandlers));
    expect(plainDelete.defaultPrevented).toBe(true);
    expect(deleteCurrentImage).toHaveBeenLastCalledWith({ skipConfirmation: false });

    const shiftDelete = new KeyboardEvent('keydown', {
      key: 'Delete',
      shiftKey: true,
      cancelable: true,
    });
    dispatchViewerShortcut(shiftDelete, viewerContext(shortcutHandlers));
    expect(shiftDelete.defaultPrevented).toBe(true);
    expect(deleteCurrentImage).toHaveBeenLastCalledWith({ skipConfirmation: true });

    const ctrlDelete = new KeyboardEvent('keydown', {
      key: 'Delete',
      ctrlKey: true,
      cancelable: true,
    });
    dispatchViewerShortcut(ctrlDelete, viewerContext(shortcutHandlers));
    expect(ctrlDelete.defaultPrevented).toBe(false);
    expect(deleteCurrentImage).toHaveBeenCalledTimes(2);
  });

  it('closes Settings on Escape even when Crop Mode or Compare Mode is active', () => {
    const setShowSettings = vi.fn();
    const shortcutHandlers = handlers();

    const cropSettingsContext = applicationContext(shortcutHandlers, {
      isCropMode: true,
      showSettings: true,
      setShowSettings,
    });
    const escapeInCrop = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    expect(dispatchApplicationShortcut(escapeInCrop, cropSettingsContext)).toBe(true);
    expect(escapeInCrop.defaultPrevented).toBe(true);
    expect(setShowSettings).toHaveBeenCalledWith(false);

    setShowSettings.mockClear();
    const compareSettingsContext = applicationContext(shortcutHandlers, {
      isCompareMode: true,
      showSettings: true,
      setShowSettings,
    });
    const escapeInCompare = new KeyboardEvent('keydown', { key: 'Escape', cancelable: true });
    expect(dispatchApplicationShortcut(escapeInCompare, compareSettingsContext)).toBe(true);
    expect(escapeInCompare.defaultPrevented).toBe(true);
    expect(setShowSettings).toHaveBeenCalledWith(false);
  });
});

describe('dispatchCompareShortcut', () => {
  function compareContext() {
    return {
      isCompareMode: true,
      exitCompareMode: vi.fn(),
      switchCompareFocus: vi.fn(),
      moveCompareFocusedCandidate: vi.fn(),
      promoteFocusedComparePane: vi.fn(),
    };
  }

  it('switches compare focus on Tab from body/pane and yields on Shift+Tab or toolbar controls', () => {
    const context = compareContext();
    const toolbar = document.createElement('div');
    toolbar.className = 'compare-toolbar';
    const button = document.createElement('button');
    toolbar.appendChild(button);
    document.body.appendChild(toolbar);

    try {
      const bodyTab = new KeyboardEvent('keydown', { key: 'Tab', cancelable: true });
      Object.defineProperty(bodyTab, 'target', { value: document.body });
      expect(dispatchCompareShortcut(bodyTab, context)).toBe(true);
      expect(bodyTab.defaultPrevented).toBe(true);
      expect(context.switchCompareFocus).toHaveBeenCalledTimes(1);

      const shiftTab = new KeyboardEvent('keydown', {
        key: 'Tab',
        shiftKey: true,
        cancelable: true,
      });
      Object.defineProperty(shiftTab, 'target', { value: document.body });
      expect(dispatchCompareShortcut(shiftTab, context)).toBe(false);
      expect(shiftTab.defaultPrevented).toBe(false);

      const toolbarTab = new KeyboardEvent('keydown', { key: 'Tab', cancelable: true });
      Object.defineProperty(toolbarTab, 'target', { value: button });
      expect(dispatchCompareShortcut(toolbarTab, context)).toBe(false);
      expect(toolbarTab.defaultPrevented).toBe(false);
      expect(context.switchCompareFocus).toHaveBeenCalledTimes(1);
    } finally {
      toolbar.remove();
    }
  });

  it('yields Enter on focused interactive controls', () => {
    const context = compareContext();
    const button = document.createElement('button');
    document.body.appendChild(button);

    try {
      const buttonEnter = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true });
      Object.defineProperty(buttonEnter, 'target', { value: button });
      expect(dispatchCompareShortcut(buttonEnter, context)).toBe(false);
      expect(buttonEnter.defaultPrevented).toBe(false);
      expect(context.promoteFocusedComparePane).not.toHaveBeenCalled();

      const bodyEnter = new KeyboardEvent('keydown', { key: 'Enter', cancelable: true });
      Object.defineProperty(bodyEnter, 'target', { value: document.body });
      expect(dispatchCompareShortcut(bodyEnter, context)).toBe(true);
      expect(context.promoteFocusedComparePane).toHaveBeenCalledTimes(1);
    } finally {
      button.remove();
    }
  });

  it('yields ArrowLeft and ArrowRight on range sliders and separators', () => {
    const context = compareContext();
    const slider = document.createElement('input');
    slider.type = 'range';
    const separator = document.createElement('div');
    separator.setAttribute('role', 'separator');
    document.body.append(slider, separator);

    try {
      for (const target of [slider, separator]) {
        for (const key of ['ArrowLeft', 'ArrowRight']) {
          const event = new KeyboardEvent('keydown', { key, cancelable: true });
          Object.defineProperty(event, 'target', { value: target });
          expect(dispatchCompareShortcut(event, context)).toBe(false);
          expect(event.defaultPrevented).toBe(false);
        }
      }
      expect(context.moveCompareFocusedCandidate).not.toHaveBeenCalled();
    } finally {
      slider.remove();
      separator.remove();
    }
  });
});
