import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CANCEL_CANVAS_DRAG_EVENT,
  LONG_PRESS_CLICK_SUPPRESS_MS,
  LONG_PRESS_CONTEXT_MENU_SUPPRESS_MS,
  LONG_PRESS_DELAY_MS,
  LONG_PRESS_FEEDBACK_DELAY_MS,
  LONG_PRESS_MOVE_TOLERANCE_PX,
  LONG_PRESS_PENDING_RELEASE_TIMEOUT_MS,
  extractFileNameFromPath,
  getContextMenuPointerType,
  hasExceededLongPressTolerance,
  isCoarsePointerDevice,
  isLongPressCandidatePointer,
  shouldUseTouchMenuPresentation,
} from './longPress';

describe('longPress helpers', () => {
  const originalMatchMedia = window.matchMedia;

  function mockPointerMatchMedia(matches: boolean) {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: vi.fn((query: string) => ({
        matches: query === '(pointer: coarse)' ? matches : false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  }

  afterEach(() => {
    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: originalMatchMedia,
    });
  });

  it('exports expected timing, tolerance, and event constants', () => {
    expect(LONG_PRESS_DELAY_MS).toBe(500);
    expect(LONG_PRESS_FEEDBACK_DELAY_MS).toBe(180);
    expect(LONG_PRESS_MOVE_TOLERANCE_PX).toBe(10);
    expect(LONG_PRESS_CONTEXT_MENU_SUPPRESS_MS).toBe(800);
    expect(LONG_PRESS_CLICK_SUPPRESS_MS).toBe(400);
    expect(LONG_PRESS_PENDING_RELEASE_TIMEOUT_MS).toBe(10_000);
    expect(CANCEL_CANVAS_DRAG_EVENT).toBe('lightframe:cancel-canvas-drag');
  });

  it('extracts pointerType from contextmenu events safely', () => {
    expect(getContextMenuPointerType({ pointerType: 'touch' })).toBe('touch');
    expect(getContextMenuPointerType({ pointerType: 'pen' })).toBe('pen');
    expect(getContextMenuPointerType({ pointerType: 'mouse' })).toBe('mouse');
    expect(getContextMenuPointerType({ pointerType: '' })).toBeUndefined();
    expect(getContextMenuPointerType({})).toBeUndefined();
  });

  it('checks long-press pointer candidacy', () => {
    expect(isLongPressCandidatePointer({ button: 0, isPrimary: true })).toBe(true);
    expect(isLongPressCandidatePointer({ button: 0 })).toBe(true);
    expect(isLongPressCandidatePointer({ button: 0, isPrimary: false })).toBe(false);
    expect(isLongPressCandidatePointer({ button: 2, isPrimary: true })).toBe(false);
    expect(isLongPressCandidatePointer({ button: 1, isPrimary: true })).toBe(false);
  });

  it('checks movement tolerance using euclidean distance', () => {
    expect(hasExceededLongPressTolerance(10, 10, 10, 20)).toBe(false);
    expect(hasExceededLongPressTolerance(10, 10, 16, 18)).toBe(false);
    expect(hasExceededLongPressTolerance(10, 10, 16, 19)).toBe(true);
    expect(hasExceededLongPressTolerance(0, 0, 6, 0, 5)).toBe(true);
    expect(hasExceededLongPressTolerance(0, 0, 5, 0, 5)).toBe(false);
  });

  it('detects coarse vs fine pointer devices safely', () => {
    mockPointerMatchMedia(true);
    expect(isCoarsePointerDevice()).toBe(true);

    mockPointerMatchMedia(false);
    expect(isCoarsePointerDevice()).toBe(false);

    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      writable: true,
      value: undefined,
    });
    expect(isCoarsePointerDevice()).toBe(false);
  });

  it('determines touch menu presentation from trigger and pointer capability', () => {
    mockPointerMatchMedia(false);
    expect(shouldUseTouchMenuPresentation('long-press')).toBe(true);
    expect(shouldUseTouchMenuPresentation('actions-button')).toBe(true);
    expect(shouldUseTouchMenuPresentation('contextmenu')).toBe(false);
    expect(shouldUseTouchMenuPresentation('contextmenu', 'touch')).toBe(true);
    expect(shouldUseTouchMenuPresentation('contextmenu', 'pen')).toBe(true);
    expect(shouldUseTouchMenuPresentation('contextmenu', 'mouse')).toBe(false);

    mockPointerMatchMedia(true);
    expect(shouldUseTouchMenuPresentation('contextmenu')).toBe(true);
  });

  it('extracts filenames from windows and posix paths', () => {
    expect(extractFileNameFromPath('C:\\photos\\trip\\sunset.jpg')).toBe('sunset.jpg');
    expect(extractFileNameFromPath('/photos/trip/sunset.png')).toBe('sunset.png');
    expect(extractFileNameFromPath('photo.webp')).toBe('photo.webp');
    expect(extractFileNameFromPath('C:\\photos\\')).toBe('');
    expect(extractFileNameFromPath(null)).toBe('');
    expect(extractFileNameFromPath('')).toBe('');
  });
});
