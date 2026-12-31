import { act, fireEvent, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CANCEL_CANVAS_DRAG_EVENT,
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
});
