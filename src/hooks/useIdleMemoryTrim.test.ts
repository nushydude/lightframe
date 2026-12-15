import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useIdleMemoryTrim } from './useAppWindowEffects';

const mocks = vi.hoisted(() => ({
  trimIdleImageAssetCache: vi.fn(),
  trimIdleThumbnailCache: vi.fn(),
  trimIdleMediaCaches: vi.fn().mockResolvedValue(undefined),
  setWebviewMemoryUsageTarget: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../services/imageAssetCache', () => ({
  configureImageAssetCache: vi.fn(),
  trimIdleImageAssetCache: mocks.trimIdleImageAssetCache,
}));

vi.mock('../services/thumbnailCache', () => ({
  configureThumbnailCache: vi.fn(),
  trimIdleThumbnailCache: mocks.trimIdleThumbnailCache,
}));

vi.mock('../services/tauriCommands', () => ({
  trimIdleMediaCaches: mocks.trimIdleMediaCaches,
  setWebviewMemoryUsageTarget: mocks.setWebviewMemoryUsageTarget,
  updateRecentFoldersJumpList: vi.fn().mockResolvedValue([]),
}));

describe('useIdleMemoryTrim', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('trims immediately when document visibility becomes hidden and restores normal target when visible', () => {
    renderHook(() =>
      useIdleMemoryTrim({ isMainWindow: true, currentImagePath: 'C:/photos/current.jpg' })
    );

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    });
    document.dispatchEvent(new Event('visibilitychange'));

    expect(mocks.trimIdleImageAssetCache).toHaveBeenCalledTimes(1);
    expect(mocks.trimIdleImageAssetCache).toHaveBeenCalledWith('C:/photos/current.jpg');
    expect(mocks.trimIdleThumbnailCache).toHaveBeenCalledTimes(1);
    expect(mocks.trimIdleMediaCaches).toHaveBeenCalledTimes(1);
    expect(mocks.setWebviewMemoryUsageTarget).toHaveBeenCalledWith('low');

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(mocks.setWebviewMemoryUsageTarget).toHaveBeenLastCalledWith('normal');
  });

  it('trims 5000ms after window blur and cancels on focus or visibility visible', () => {
    renderHook(() =>
      useIdleMemoryTrim({ isMainWindow: true, currentImagePath: 'C:/photos/active.jpg' })
    );

    window.dispatchEvent(new Event('blur'));
    vi.advanceTimersByTime(4999);
    expect(mocks.trimIdleImageAssetCache).not.toHaveBeenCalled();

    // Focusing before 5000ms cancels the scheduled trim.
    window.dispatchEvent(new Event('focus'));
    vi.advanceTimersByTime(5000);
    expect(mocks.trimIdleImageAssetCache).not.toHaveBeenCalled();

    // Blurring and waiting the full 5000ms triggers the trim.
    window.dispatchEvent(new Event('blur'));
    vi.advanceTimersByTime(5000);
    expect(mocks.trimIdleImageAssetCache).toHaveBeenCalledTimes(1);
    expect(mocks.trimIdleImageAssetCache).toHaveBeenCalledWith('C:/photos/active.jpg');
    expect(mocks.trimIdleThumbnailCache).toHaveBeenCalledTimes(1);
    expect(mocks.trimIdleMediaCaches).toHaveBeenCalledTimes(1);
    expect(mocks.setWebviewMemoryUsageTarget).toHaveBeenLastCalledWith('low');
  });

  it('trims after 60s of focused inactivity and resets on interaction or navigation', () => {
    const { rerender } = renderHook(
      ({ path }: { path: string | null }) =>
        useIdleMemoryTrim({ isMainWindow: true, currentImagePath: path }),
      { initialProps: { path: 'C:/photos/a.jpg' } }
    );

    vi.advanceTimersByTime(59_000);
    expect(mocks.trimIdleImageAssetCache).not.toHaveBeenCalled();

    window.dispatchEvent(new Event('mousemove'));
    vi.advanceTimersByTime(59_000);
    expect(mocks.trimIdleImageAssetCache).not.toHaveBeenCalled();

    rerender({ path: 'C:/photos/b.jpg' });
    vi.advanceTimersByTime(59_000);
    expect(mocks.trimIdleImageAssetCache).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1000);
    expect(mocks.trimIdleImageAssetCache).toHaveBeenCalledTimes(1);
    expect(mocks.trimIdleImageAssetCache).toHaveBeenCalledWith('C:/photos/b.jpg');
    expect(mocks.setWebviewMemoryUsageTarget).toHaveBeenLastCalledWith('low');
  });

  it('evicts all preview/full caches in non-viewer modes and supports secondary windows', () => {
    renderHook(() =>
      useIdleMemoryTrim({
        isMainWindow: false,
        isSecondary: true,
        currentImagePath: 'C:/photos/projector.jpg',
        viewMode: 'grid',
      })
    );

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    });
    document.dispatchEvent(new Event('visibilitychange'));

    expect(mocks.trimIdleImageAssetCache).toHaveBeenCalledWith(null);
    expect(mocks.setWebviewMemoryUsageTarget).toHaveBeenCalledWith('low');
  });

  it('cancels pending timers on unmount and ignores unflagged windows', () => {
    const { unmount } = renderHook(() =>
      useIdleMemoryTrim({ isMainWindow: true, currentImagePath: 'C:/photos/a.jpg' })
    );

    window.dispatchEvent(new Event('blur'));
    unmount();
    vi.advanceTimersByTime(60_000);
    expect(mocks.trimIdleImageAssetCache).not.toHaveBeenCalled();

    renderHook(() =>
      useIdleMemoryTrim({
        isMainWindow: false,
        isSecondary: false,
        currentImagePath: 'C:/photos/a.jpg',
      })
    );
    window.dispatchEvent(new Event('blur'));
    vi.advanceTimersByTime(60_000);
    expect(mocks.trimIdleImageAssetCache).not.toHaveBeenCalled();
  });
});
