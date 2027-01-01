import { renderHook, act } from '@testing-library/react';
import { useZoomPan } from './useZoomPan';
import { CANCEL_CANVAS_DRAG_EVENT } from '../services/longPress';
import { useViewerStore } from '../state/viewerStore';
import { useSettingsStore } from '../state/settingsStore';
import { vi, describe, it, expect, beforeEach } from 'vitest';
import type React from 'react';

describe('useZoomPan', () => {
  let containerRef: React.RefObject<HTMLDivElement>;

  beforeEach(() => {
    useViewerStore.getState().reset();
    containerRef = { current: document.createElement('div') } as any;
    vi.clearAllMocks();
    vi.useRealTimers();
  });

  it('should handle wheel zoom in zoom mode', () => {
    act(() => {
      useSettingsStore.setState({
        settings: { ...useSettingsStore.getState().settings, mouseWheelBehavior: 'zoom' },
      });
    });

    const { result } = renderHook(() => useZoomPan(containerRef));

    const wheelEvent = new WheelEvent('wheel', { deltaY: -100 }); // Zoom in
    act(() => {
      result.current.handleWheel(wheelEvent);
    });

    expect(useViewerStore.getState().zoomLevel).toBeGreaterThan(1);
    expect(useViewerStore.getState().zoomMode).toBe('custom');
  });

  it('does not rerender when unrelated persisted mark settings change', () => {
    act(() => {
      useSettingsStore.setState({
        settings: { ...useSettingsStore.getState().settings, mouseWheelBehavior: 'zoom' },
      });
    });

    let renderCount = 0;
    renderHook(() => {
      renderCount++;
      return useZoomPan(containerRef);
    });

    expect(renderCount).toBe(1);

    act(() => {
      useSettingsStore.setState((state) => ({
        settings: {
          ...state.settings,
          persistedMarkedFolders: [
            {
              folderPath: 'c:/images',
              markedPaths: ['c:/images/one.jpg'],
              updatedAt: 1,
            },
          ],
        },
      }));
    });

    expect(renderCount).toBe(1);
  });

  it('should navigate next/prev in navigate mode', () => {
    const onWheelNext = vi.fn();
    const onWheelPrev = vi.fn();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-07T00:00:00.000Z'));

    act(() => {
      useSettingsStore.setState({
        settings: { ...useSettingsStore.getState().settings, mouseWheelBehavior: 'navigate' },
      });
    });

    const { result } = renderHook(() => useZoomPan(containerRef, { onWheelNext, onWheelPrev }));

    act(() => {
      result.current.handleWheel(new WheelEvent('wheel', { deltaY: 100 }));
      vi.advanceTimersByTime(221);
    });
    act(() => {
      result.current.handleWheel(new WheelEvent('wheel', { deltaY: -100 }));
    });

    expect(onWheelNext).toHaveBeenCalledTimes(1);
    expect(onWheelPrev).toHaveBeenCalledTimes(1);
  });

  it('should ignore mostly horizontal wheel in navigate mode', () => {
    const onWheelNext = vi.fn();
    const onWheelPrev = vi.fn();

    act(() => {
      useSettingsStore.setState({
        settings: { ...useSettingsStore.getState().settings, mouseWheelBehavior: 'navigate' },
      });
    });

    const { result } = renderHook(() => useZoomPan(containerRef, { onWheelNext, onWheelPrev }));

    act(() => {
      result.current.handleWheel(new WheelEvent('wheel', { deltaX: 120, deltaY: 50 }));
    });

    expect(onWheelNext).not.toHaveBeenCalled();
    expect(onWheelPrev).not.toHaveBeenCalled();
  });

  it('should throttle rapid navigate wheel events', () => {
    const onWheelNext = vi.fn();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-05-07T00:00:00.000Z'));

    act(() => {
      useSettingsStore.setState({
        settings: { ...useSettingsStore.getState().settings, mouseWheelBehavior: 'navigate' },
      });
    });

    const { result } = renderHook(() => useZoomPan(containerRef, { onWheelNext }));

    act(() => {
      result.current.handleWheel(new WheelEvent('wheel', { deltaY: 100 }));
      result.current.handleWheel(new WheelEvent('wheel', { deltaY: 100 }));
    });
    expect(onWheelNext).toHaveBeenCalledTimes(1);

    act(() => {
      vi.advanceTimersByTime(221);
      result.current.handleWheel(new WheelEvent('wheel', { deltaY: 100 }));
    });
    expect(onWheelNext).toHaveBeenCalledTimes(2);
  });

  it('should handle dragging (panning)', () => {
    act(() => {
      useViewerStore.getState().setZoomLevel(2); // Must be zoomed in to pan
    });

    const { result } = renderHook(() => useZoomPan(containerRef));

    // Start drag
    act(() => {
      result.current.handleMouseDown({
        button: 0,
        clientX: 100,
        clientY: 100,
        preventDefault: vi.fn(),
      } as any);
    });
    expect(result.current.isDragging).toBe(true);

    // Move
    act(() => {
      result.current.handleMouseMove({ clientX: 150, clientY: 150 } as any);
    });
    expect(useViewerStore.getState().panX).toBe(50);
    expect(useViewerStore.getState().panY).toBe(50);

    // Stop drag
    act(() => {
      result.current.handleMouseUp();
    });
    expect(result.current.isDragging).toBe(false);
  });

  it('should not pan if not zoomed in', () => {
    act(() => {
      useViewerStore.getState().setZoomMode('fit');
    });

    const { result } = renderHook(() => useZoomPan(containerRef));

    act(() => {
      result.current.handleMouseDown({
        button: 0,
        clientX: 100,
        clientY: 100,
        preventDefault: vi.fn(),
      } as any);
    });
    expect(result.current.isDragging).toBe(false);
  });

  it('should ignore non-primary buttons in handleMouseDown', () => {
    act(() => {
      useViewerStore.getState().setZoomLevel(2);
    });

    const { result } = renderHook(() => useZoomPan(containerRef));
    const preventDefault = vi.fn();

    act(() => {
      result.current.handleMouseDown({
        button: 2,
        clientX: 100,
        clientY: 100,
        preventDefault,
      } as any);
    });

    expect(result.current.isDragging).toBe(false);
    expect(preventDefault).not.toHaveBeenCalled();
  });

  it('should cancel dragging on CANCEL_CANVAS_DRAG_EVENT and window blur', () => {
    act(() => {
      useViewerStore.getState().setZoomLevel(2);
    });

    const { result } = renderHook(() => useZoomPan(containerRef));

    act(() => {
      result.current.handleMouseDown({
        button: 0,
        clientX: 100,
        clientY: 100,
        preventDefault: vi.fn(),
      } as any);
    });
    expect(result.current.isDragging).toBe(true);

    act(() => {
      window.dispatchEvent(new CustomEvent(CANCEL_CANVAS_DRAG_EVENT));
    });
    expect(result.current.isDragging).toBe(false);

    act(() => {
      result.current.handleMouseDown({
        button: 0,
        clientX: 100,
        clientY: 100,
        preventDefault: vi.fn(),
      } as any);
    });
    expect(result.current.isDragging).toBe(true);

    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    expect(result.current.isDragging).toBe(false);
  });

  it('clears dragging when mouseup or pointerup occurs outside the element', () => {
    act(() => {
      useViewerStore.getState().setZoomLevel(2);
    });

    const { result } = renderHook(() => useZoomPan(containerRef));

    act(() => {
      result.current.handleMouseDown({
        button: 0,
        clientX: 100,
        clientY: 100,
        preventDefault: vi.fn(),
      } as any);
    });
    expect(result.current.isDragging).toBe(true);

    act(() => {
      window.dispatchEvent(new MouseEvent('mouseup'));
    });
    expect(result.current.isDragging).toBe(false);

    act(() => {
      result.current.handleMouseDown({
        button: 0,
        clientX: 100,
        clientY: 100,
        preventDefault: vi.fn(),
      } as any);
    });
    expect(result.current.isDragging).toBe(true);

    act(() => {
      window.dispatchEvent(new Event('pointerup'));
    });
    expect(result.current.isDragging).toBe(false);
  });

  it('handles native non-passive wheel zoom on containerRef without double-zooming via handleWheel', () => {
    act(() => {
      useSettingsStore.setState({
        settings: { ...useSettingsStore.getState().settings, mouseWheelBehavior: 'zoom' },
      });
    });

    const { result } = renderHook(() => useZoomPan(containerRef));
    const nativeWheel = new WheelEvent('wheel', { deltaY: -100, cancelable: true });

    act(() => {
      containerRef.current.dispatchEvent(nativeWheel);
    });

    expect(nativeWheel.defaultPrevented).toBe(true);
    const levelAfterNative = useViewerStore.getState().zoomLevel;
    expect(levelAfterNative).toBeGreaterThan(1);

    // Passing a React-like synthetic wrapper around the same native event must not double-zoom.
    act(() => {
      result.current.handleWheel({
        nativeEvent: nativeWheel,
        deltaY: -100,
        deltaX: 0,
        cancelable: true,
        preventDefault: vi.fn(),
      } as any);
    });

    expect(useViewerStore.getState().zoomLevel).toBe(levelAfterNative);
  });

  it('compounds rapid same-frame wheel events accurately without re-attaching the native wheel listener', () => {
    act(() => {
      useSettingsStore.setState({
        settings: { ...useSettingsStore.getState().settings, mouseWheelBehavior: 'zoom' },
      });
    });

    const addListenerSpy = vi.spyOn(containerRef.current, 'addEventListener');
    const removeListenerSpy = vi.spyOn(containerRef.current, 'removeEventListener');

    renderHook(() => useZoomPan(containerRef));

    const wheelAddsBefore = addListenerSpy.mock.calls.filter(([type]) => type === 'wheel').length;
    expect(wheelAddsBefore).toBe(1);

    // Fire 3 rapid wheel zoom-in events in the same React batch.
    act(() => {
      containerRef.current.dispatchEvent(
        new WheelEvent('wheel', { deltaY: -100, cancelable: true })
      );
      containerRef.current.dispatchEvent(
        new WheelEvent('wheel', { deltaY: -100, cancelable: true })
      );
      containerRef.current.dispatchEvent(
        new WheelEvent('wheel', { deltaY: -100, cancelable: true })
      );
    });

    expect(useViewerStore.getState().zoomLevel).toBeCloseTo(1.1 ** 3, 5);
    expect(addListenerSpy.mock.calls.filter(([type]) => type === 'wheel')).toHaveLength(1);
    expect(removeListenerSpy.mock.calls.filter(([type]) => type === 'wheel')).toHaveLength(0);
  });

  it('does not initiate drag-pan when mousedown starts on interactive controls or HUD cards', () => {
    act(() => {
      useViewerStore.getState().setZoomLevel(2);
    });

    const { result } = renderHook(() => useZoomPan(containerRef));

    const input = document.createElement('input');
    const button = document.createElement('button');
    const slider = document.createElement('div');
    slider.setAttribute('role', 'slider');
    const lookCard = document.createElement('div');
    lookCard.className = 'look-preview-card';
    const lookCardChild = document.createElement('span');
    lookCard.appendChild(lookCardChild);
    const hud = document.createElement('div');
    hud.className = 'viewer-analysis-hud';
    const hudChild = document.createElement('span');
    hud.appendChild(hudChild);

    for (const target of [input, button, slider, lookCardChild, hudChild]) {
      const preventDefault = vi.fn();
      act(() => {
        result.current.handleMouseDown({
          button: 0,
          clientX: 100,
          clientY: 100,
          target,
          preventDefault,
        } as any);
      });
      expect(result.current.isDragging).toBe(false);
      expect(preventDefault).not.toHaveBeenCalled();
    }
  });
});
