import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Window } from '@tauri-apps/api/window';
import { useWindowPersistence } from './useWindowPersistence';

const boundsMocks = vi.hoisted(() => ({
  currentMonitor: vi.fn().mockResolvedValue(null),
  persistWindowBoundsSafely: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@tauri-apps/api/window', () => ({ currentMonitor: boundsMocks.currentMonitor }));
vi.mock('../services/windowBounds', () => ({
  displayKeyFromMonitor: vi.fn().mockReturnValue(null),
  persistWindowBoundsSafely: boundsMocks.persistWindowBoundsSafely,
}));

describe('useWindowPersistence', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('attaches and removes both native window listeners for the main window', async () => {
    const unlistenMoved = vi.fn();
    const unlistenResized = vi.fn();
    const appWindow = {
      onMoved: vi.fn().mockResolvedValue(unlistenMoved),
      onResized: vi.fn().mockResolvedValue(unlistenResized),
      isFullscreen: vi.fn().mockResolvedValue(false),
      isMinimized: vi.fn().mockResolvedValue(false),
      outerPosition: vi.fn().mockResolvedValue({ x: 0, y: 0 }),
      innerSize: vi.fn().mockResolvedValue({ width: 800, height: 600 }),
    } as unknown as Window;

    const { unmount } = renderHook(() =>
      useWindowPersistence({
        appWindow,
        isMainWindow: true,
        settingsRef: { current: { rememberWindowBounds: true } } as never,
        settingsLoadedRef: { current: true },
        updateSettings: vi.fn().mockResolvedValue(true),
      })
    );

    expect(appWindow.onMoved).toHaveBeenCalledTimes(1);
    expect(appWindow.onResized).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    unmount();
    expect(unlistenMoved).toHaveBeenCalledTimes(1);
    expect(unlistenResized).toHaveBeenCalledTimes(1);
    expect(boundsMocks.persistWindowBoundsSafely).not.toHaveBeenCalled();
  });

  it('flushes pending debounced bounds save on quick unmount instead of dropping it', async () => {
    vi.useFakeTimers();
    let onMovedCallback: (() => void) | undefined;
    const appWindow = {
      onMoved: vi.fn().mockImplementation((cb: () => void) => {
        onMovedCallback = cb;
        return Promise.resolve(vi.fn());
      }),
      onResized: vi.fn().mockResolvedValue(vi.fn()),
      isFullscreen: vi.fn().mockResolvedValue(false),
      isMinimized: vi.fn().mockResolvedValue(false),
      outerPosition: vi.fn().mockResolvedValue({ x: 120, y: 80 }),
      innerSize: vi.fn().mockResolvedValue({ width: 1280, height: 720 }),
    } as unknown as Window;

    const { unmount } = renderHook(() =>
      useWindowPersistence({
        appWindow,
        isMainWindow: true,
        settingsRef: { current: { rememberWindowBounds: true } } as never,
        settingsLoadedRef: { current: true },
        updateSettings: vi.fn().mockResolvedValue(true),
      })
    );

    await Promise.resolve();
    onMovedCallback?.();
    expect(boundsMocks.persistWindowBoundsSafely).not.toHaveBeenCalled();

    unmount();
    expect(boundsMocks.persistWindowBoundsSafely).toHaveBeenCalledTimes(1);
    const callArg = boundsMocks.persistWindowBoundsSafely.mock.calls[0]?.[0];
    expect(callArg.isUnmounted()).toBe(false);
  });

  it('flushes pending debounced bounds save once on beforeunload', async () => {
    vi.useFakeTimers();
    let onResizedCallback: (() => void) | undefined;
    const appWindow = {
      onMoved: vi.fn().mockResolvedValue(vi.fn()),
      onResized: vi.fn().mockImplementation((cb: () => void) => {
        onResizedCallback = cb;
        return Promise.resolve(vi.fn());
      }),
      isFullscreen: vi.fn().mockResolvedValue(false),
      isMinimized: vi.fn().mockResolvedValue(false),
      outerPosition: vi.fn().mockResolvedValue({ x: 10, y: 20 }),
      innerSize: vi.fn().mockResolvedValue({ width: 900, height: 700 }),
    } as unknown as Window;

    const { unmount } = renderHook(() =>
      useWindowPersistence({
        appWindow,
        isMainWindow: true,
        settingsRef: { current: { rememberWindowBounds: true } } as never,
        settingsLoadedRef: { current: true },
        updateSettings: vi.fn().mockResolvedValue(true),
      })
    );

    await Promise.resolve();
    onResizedCallback?.();
    window.dispatchEvent(new Event('beforeunload'));
    expect(boundsMocks.persistWindowBoundsSafely).toHaveBeenCalledTimes(1);

    unmount();
    expect(boundsMocks.persistWindowBoundsSafely).toHaveBeenCalledTimes(1);
  });
});
