import { act, fireEvent, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CANCEL_CANVAS_DRAG_EVENT,
  LONG_PRESS_CLICK_SUPPRESS_MS,
  LONG_PRESS_CONTEXT_MENU_SUPPRESS_MS,
  LONG_PRESS_DELAY_MS,
  LONG_PRESS_FEEDBACK_DELAY_MS,
} from '../services/longPress';
import { useLongPressContextMenu } from './useLongPressContextMenu';

describe('useLongPressContextMenu', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('triggers after 500ms for primary mouse and touch pointers with feedback at 180ms', () => {
    const onLongPress = vi.fn();
    const cancelDragListener = vi.fn();
    window.addEventListener(CANCEL_CANVAS_DRAG_EVENT, cancelDragListener);

    const { result, unmount } = renderHook(() =>
      useLongPressContextMenu({
        enabled: true,
        resolveTarget: () => ({ id: 'image-1' }),
        onLongPress,
      })
    );

    try {
      for (const pointerType of ['mouse', 'touch'] as const) {
        onLongPress.mockClear();
        cancelDragListener.mockClear();

        act(() => {
          fireEvent.pointerDown(document.body, {
            button: 0,
            pointerId: 1,
            pointerType,
            isPrimary: true,
            clientX: 120,
            clientY: 240,
          });
        });

        act(() => {
          vi.advanceTimersByTime(LONG_PRESS_FEEDBACK_DELAY_MS - 1);
        });
        expect(result.current.holdFeedback).toBeNull();

        act(() => {
          vi.advanceTimersByTime(1);
        });
        expect(result.current.holdFeedback).toEqual({ x: 120, y: 240 });
        expect(onLongPress).not.toHaveBeenCalled();

        act(() => {
          vi.advanceTimersByTime(LONG_PRESS_DELAY_MS - LONG_PRESS_FEEDBACK_DELAY_MS);
        });

        expect(result.current.holdFeedback).toBeNull();
        expect(cancelDragListener).toHaveBeenCalledTimes(1);
        expect(onLongPress).toHaveBeenCalledWith({
          x: 120,
          y: 240,
          resolved: { id: 'image-1' },
        });
        expect(result.current.shouldSuppressNativeContextMenu()).toBe(true);

        // Release and verify trailing click is suppressed
        const clickHandler = vi.fn();
        document.body.addEventListener('click', clickHandler);
        act(() => {
          fireEvent.pointerUp(window, { pointerId: 1, button: 0 });
          fireEvent.click(document.body);
        });
        expect(clickHandler).not.toHaveBeenCalled();

        // Subsequent click after tick is NOT suppressed
        act(() => {
          vi.advanceTimersByTime(1);
          fireEvent.click(document.body);
        });
        expect(clickHandler).toHaveBeenCalledTimes(1);
        document.body.removeEventListener('click', clickHandler);
      }

      act(() => {
        vi.advanceTimersByTime(LONG_PRESS_CONTEXT_MENU_SUPPRESS_MS);
      });
      expect(result.current.shouldSuppressNativeContextMenu()).toBe(false);
    } finally {
      window.removeEventListener(CANCEL_CANVAS_DRAG_EVENT, cancelDragListener);
      unmount();
    }
  });

  it('ignores non-primary buttons and secondary pointers', () => {
    const onLongPress = vi.fn();
    renderHook(() =>
      useLongPressContextMenu({
        enabled: true,
        resolveTarget: () => 'target',
        onLongPress,
      })
    );

    act(() => {
      fireEvent.pointerDown(document.body, { button: 2, isPrimary: true, pointerId: 1 });
      fireEvent.pointerDown(document.body, { button: 0, isPrimary: false, pointerId: 2 });
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS);
    });

    expect(onLongPress).not.toHaveBeenCalled();
  });

  it('cancels on move >10px, early release, second pointer, wheel, scroll, blur, Escape, and disable', () => {
    const onLongPress = vi.fn();
    const { result, rerender } = renderHook(
      ({ enabled }) =>
        useLongPressContextMenu({
          enabled,
          resolveTarget: () => 'target',
          onLongPress,
        }),
      { initialProps: { enabled: true } }
    );

    const startHold = () => {
      act(() => {
        fireEvent.pointerDown(document.body, {
          button: 0,
          pointerId: 1,
          isPrimary: true,
          clientX: 100,
          clientY: 100,
        });
        vi.advanceTimersByTime(LONG_PRESS_FEEDBACK_DELAY_MS);
      });
      expect(result.current.holdFeedback).toEqual({ x: 100, y: 100 });
    };

    const cancellations: Array<() => void> = [
      () => fireEvent.pointerMove(window, { pointerId: 1, clientX: 112, clientY: 100 }),
      () => fireEvent.pointerUp(window, { pointerId: 1, button: 0 }),
      () => fireEvent.pointerDown(window, { pointerId: 2, button: 0, isPrimary: false }),
      () => fireEvent.wheel(window, { deltaY: 10 }),
      () => fireEvent.scroll(window),
      () => fireEvent.blur(window),
      () => fireEvent.keyDown(window, { key: 'Escape' }),
    ];

    for (const cancel of cancellations) {
      startHold();
      act(() => {
        cancel();
        vi.advanceTimersByTime(LONG_PRESS_DELAY_MS);
      });
      expect(result.current.holdFeedback).toBeNull();
      expect(onLongPress).not.toHaveBeenCalled();
    }

    startHold();
    rerender({ enabled: false });
    act(() => {
      vi.advanceTimersByTime(LONG_PRESS_DELAY_MS);
    });
    expect(result.current.holdFeedback).toBeNull();
    expect(onLongPress).not.toHaveBeenCalled();
  });

  it('cancels active hold in capture phase even when a child pointerup calls stopPropagation', () => {
    const onLongPress = vi.fn();
    const child = document.createElement('div');
    child.addEventListener('pointerup', (event) => {
      event.stopPropagation();
    });
    document.body.appendChild(child);

    const { result, unmount } = renderHook(() =>
      useLongPressContextMenu({
        enabled: true,
        resolveTarget: () => 'target',
        onLongPress,
      })
    );

    try {
      act(() => {
        fireEvent.pointerDown(child, {
          button: 0,
          pointerId: 1,
          pointerType: 'touch',
          isPrimary: true,
          clientX: 100,
          clientY: 100,
        });
        vi.advanceTimersByTime(LONG_PRESS_FEEDBACK_DELAY_MS);
      });
      expect(result.current.holdFeedback).toEqual({ x: 100, y: 100 });

      act(() => {
        fireEvent.pointerUp(child, {
          button: 0,
          pointerId: 1,
          pointerType: 'touch',
          clientX: 100,
          clientY: 100,
        });
        vi.advanceTimersByTime(LONG_PRESS_DELAY_MS);
      });

      expect(result.current.holdFeedback).toBeNull();
      expect(onLongPress).not.toHaveBeenCalled();
    } finally {
      unmount();
      child.remove();
    }
  });

  it('cancels active hold on resetKey change, released-button pointermove, and dblclick', () => {
    const onLongPress = vi.fn();
    const { result, rerender, unmount } = renderHook(
      ({ resetKey }) =>
        useLongPressContextMenu({
          enabled: true,
          resetKey,
          resolveTarget: () => 'target',
          onLongPress,
        }),
      { initialProps: { resetKey: 'img-1.jpg' } }
    );

    try {
      // resetKey change cancels active hold and clears holdFeedback
      act(() => {
        fireEvent.pointerDown(document.body, {
          button: 0,
          buttons: 1,
          pointerId: 1,
          isPrimary: true,
          clientX: 50,
          clientY: 60,
        });
        vi.advanceTimersByTime(LONG_PRESS_FEEDBACK_DELAY_MS);
      });
      expect(result.current.holdFeedback).toEqual({ x: 50, y: 60 });

      rerender({ resetKey: 'img-2.jpg' });
      act(() => {
        vi.advanceTimersByTime(LONG_PRESS_DELAY_MS);
      });
      expect(result.current.holdFeedback).toBeNull();
      expect(onLongPress).not.toHaveBeenCalled();

      // pointermove with buttons === 0 after buttons === 1 cancels active hold
      act(() => {
        fireEvent.pointerDown(document.body, {
          button: 0,
          buttons: 1,
          pointerId: 2,
          isPrimary: true,
          clientX: 80,
          clientY: 90,
        });
        vi.advanceTimersByTime(LONG_PRESS_FEEDBACK_DELAY_MS);
      });
      expect(result.current.holdFeedback).toEqual({ x: 80, y: 90 });

      act(() => {
        fireEvent.pointerMove(window, {
          pointerId: 2,
          buttons: 0,
          clientX: 82,
          clientY: 91,
        });
        vi.advanceTimersByTime(LONG_PRESS_DELAY_MS);
      });
      expect(result.current.holdFeedback).toBeNull();
      expect(onLongPress).not.toHaveBeenCalled();

      // dblclick cancels active hold
      act(() => {
        fireEvent.pointerDown(document.body, {
          button: 0,
          pointerId: 3,
          isPrimary: true,
          clientX: 90,
          clientY: 90,
        });
        vi.advanceTimersByTime(LONG_PRESS_FEEDBACK_DELAY_MS);
        fireEvent.doubleClick(document.body);
        vi.advanceTimersByTime(LONG_PRESS_DELAY_MS);
      });
      expect(result.current.holdFeedback).toBeNull();
      expect(onLongPress).not.toHaveBeenCalled();
    } finally {
      unmount();
    }
  });

  it('keeps native contextmenu suppressed through extended hold until release + 800ms', () => {
    const onLongPress = vi.fn();
    const { result, unmount } = renderHook(() =>
      useLongPressContextMenu({
        enabled: true,
        resolveTarget: () => 'target',
        onLongPress,
      })
    );

    try {
      for (const releaseEvent of ['pointerUp', 'pointerCancel'] as const) {
        onLongPress.mockClear();
        act(() => {
          fireEvent.pointerDown(document.body, {
            button: 0,
            pointerId: 10,
            pointerType: 'touch',
            isPrimary: true,
            clientX: 100,
            clientY: 100,
          });
          vi.advanceTimersByTime(LONG_PRESS_DELAY_MS);
        });
        expect(onLongPress).toHaveBeenCalledTimes(1);
        expect(result.current.shouldSuppressNativeContextMenu()).toBe(true);

        // Hold for 1500ms past trigger (> 800ms): still suppressed before release
        act(() => {
          vi.advanceTimersByTime(1500);
        });
        expect(result.current.shouldSuppressNativeContextMenu()).toBe(true);

        // Release pointer: suppression refreshes for 800ms
        act(() => {
          fireEvent[releaseEvent](window, { pointerId: 10, button: 0 });
          vi.advanceTimersByTime(LONG_PRESS_CONTEXT_MENU_SUPPRESS_MS - 1);
        });
        expect(result.current.shouldSuppressNativeContextMenu()).toBe(true);

        act(() => {
          vi.advanceTimersByTime(1);
        });
        expect(result.current.shouldSuppressNativeContextMenu()).toBe(false);
      }
    } finally {
      unmount();
    }
  });

  it('blocks trailing right-click pointerdown and contextmenu while allowing fresh primary pointerdown immediately', () => {
    const onLongPress = vi.fn();
    const child = document.createElement('div');
    document.body.appendChild(child);

    const pointerDownSpy = vi.fn();
    const contextMenuSpy = vi.fn();
    const clickSpy = vi.fn();
    child.addEventListener('pointerdown', pointerDownSpy);
    child.addEventListener('contextmenu', contextMenuSpy);
    child.addEventListener('click', clickSpy);

    const { unmount } = renderHook(() =>
      useLongPressContextMenu({
        enabled: true,
        resolveTarget: () => 'target',
        onLongPress,
      })
    );

    try {
      act(() => {
        fireEvent.pointerDown(child, {
          button: 0,
          pointerId: 5,
          pointerType: 'touch',
          isPrimary: true,
          clientX: 120,
          clientY: 120,
        });
        vi.advanceTimersByTime(LONG_PRESS_DELAY_MS);
      });

      pointerDownSpy.mockClear();
      contextMenuSpy.mockClear();
      clickSpy.mockClear();

      // Trailing button=2 pointerdown and contextmenu are blocked in capture phase
      act(() => {
        fireEvent.pointerDown(child, { button: 2, pointerId: 6 });
        fireEvent.contextMenu(child);
      });
      expect(pointerDownSpy).not.toHaveBeenCalled();
      expect(contextMenuSpy).not.toHaveBeenCalled();

      // Release pointer, then fire a fresh primary pointerdown -> passes through and disarms click suppression
      act(() => {
        fireEvent.pointerUp(window, { pointerId: 5, button: 0 });
        fireEvent.pointerDown(child, { button: 0, pointerId: 7, isPrimary: true });
        fireEvent.click(child);
      });
      expect(pointerDownSpy).toHaveBeenCalledTimes(1);
      expect(clickSpy).toHaveBeenCalledTimes(1);
    } finally {
      unmount();
      child.remove();
    }
  });

  it('suppresses delayed trailing click within 400ms after pointerup or pointercancel and allows clicks after expiry', () => {
    const onLongPress = vi.fn();
    const clickSpy = vi.fn();
    document.body.addEventListener('click', clickSpy);

    const { unmount } = renderHook(() =>
      useLongPressContextMenu({
        enabled: true,
        resolveTarget: () => 'target',
        onLongPress,
      })
    );

    try {
      for (const releaseEvent of ['pointerUp', 'pointerCancel'] as const) {
        clickSpy.mockClear();
        act(() => {
          fireEvent.pointerDown(document.body, {
            button: 0,
            pointerId: 20,
            pointerType: 'touch',
            isPrimary: true,
            clientX: 100,
            clientY: 100,
          });
          vi.advanceTimersByTime(LONG_PRESS_DELAY_MS);
          fireEvent[releaseEvent](window, { pointerId: 20, button: 0 });
          vi.advanceTimersByTime(150);
          fireEvent.click(document.body);
        });
        expect(clickSpy).not.toHaveBeenCalled();

        // Wait for suppression window to clear before next iteration
        act(() => {
          vi.advanceTimersByTime(LONG_PRESS_CONTEXT_MENU_SUPPRESS_MS);
        });
      }

      // Click arriving after LONG_PRESS_CLICK_SUPPRESS_MS is not suppressed
      clickSpy.mockClear();
      act(() => {
        fireEvent.pointerDown(document.body, {
          button: 0,
          pointerId: 21,
          pointerType: 'touch',
          isPrimary: true,
          clientX: 100,
          clientY: 100,
        });
        vi.advanceTimersByTime(LONG_PRESS_DELAY_MS);
        fireEvent.pointerUp(window, { pointerId: 21, button: 0 });
        vi.advanceTimersByTime(LONG_PRESS_CLICK_SUPPRESS_MS + 10);
        fireEvent.click(document.body);
      });
      expect(clickSpy).toHaveBeenCalledTimes(1);
    } finally {
      document.body.removeEventListener('click', clickSpy);
      unmount();
    }
  });
});
