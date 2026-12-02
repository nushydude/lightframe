import { renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useIdleMemoryTrim } from './useAppWindowEffects';

const mocks = vi.hoisted(() => ({
  trimIdleImageAssetCache: vi.fn(),
  trimIdleThumbnailCache: vi.fn(),
  trimIdleMediaCaches: vi.fn().mockResolvedValue(undefined),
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

  it('trims immediately when document visibility becomes hidden', () => {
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
  });

  it('cancels pending blur trim on unmount and does nothing for non-main windows', () => {
    const { unmount } = renderHook(() =>
      useIdleMemoryTrim({ isMainWindow: true, currentImagePath: 'C:/photos/a.jpg' })
    );

    window.dispatchEvent(new Event('blur'));
    unmount();
    vi.advanceTimersByTime(5000);
    expect(mocks.trimIdleImageAssetCache).not.toHaveBeenCalled();

    renderHook(() =>
      useIdleMemoryTrim({ isMainWindow: false, currentImagePath: 'C:/photos/a.jpg' })
    );
    window.dispatchEvent(new Event('blur'));
    vi.advanceTimersByTime(5000);
    expect(mocks.trimIdleImageAssetCache).not.toHaveBeenCalled();
  });
});
