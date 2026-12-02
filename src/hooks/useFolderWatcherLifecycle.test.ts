import { renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useFolderWatcherLifecycle } from './useFolderWatcherLifecycle';
import { useViewerStore } from '../state/viewerStore';

const watcherMocks = vi.hoisted(() => ({
  listen: vi.fn().mockResolvedValue(vi.fn()),
  watch: vi.fn().mockResolvedValue(undefined),
  unwatch: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../services/tauriCommands', () => ({
  listenToFolderWatcherChanges: watcherMocks.listen,
  watchFolder: watcherMocks.watch,
  unwatchFolder: watcherMocks.unwatch,
}));
vi.mock('../services/imageAssetCache', () => ({ invalidateImageAsset: vi.fn() }));
vi.mock('../services/thumbnailCache', () => ({ invalidateThumbnail: vi.fn() }));

describe('useFolderWatcherLifecycle', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useViewerStore.getState().reset();
  });

  it('subscribes only while a main-window folder is active and auto-refresh is enabled', async () => {
    const { unmount } = renderHook(() =>
      useFolderWatcherLifecycle({
        isMainWindow: true,
        folderPath: 'C:/photos',
        autoRefreshFolder: true,
        isFolderScanning: false,
        refreshFolderFromDisk: vi.fn().mockResolvedValue(undefined),
      })
    );

    await Promise.resolve();
    expect(watcherMocks.listen).toHaveBeenCalledTimes(1);
    expect(watcherMocks.watch).toHaveBeenCalledWith('C:/photos', expect.any(String));
    unmount();
    expect(watcherMocks.unwatch).toHaveBeenCalledTimes(1);
  });

  it('routes incremental watcher payloads to applyFolderWatcherDelta and full-refresh payloads to refreshFolderFromDisk', async () => {
    let handler:
      | ((payload: {
          folderPath: string;
          changes: Array<{ kind: 'added' | 'removed' | 'modified' | 'renamed'; path: string }>;
          requiresFullRefresh: boolean;
        }) => void)
      | undefined;
    watcherMocks.listen.mockImplementationOnce(async (cb) => {
      handler = cb;
      return vi.fn();
    });

    useViewerStore.setState({ folderPath: 'C:/photos', isFolderScanning: false });
    const refreshFolderFromDisk = vi.fn().mockResolvedValue(undefined);
    const applyFolderWatcherDelta = vi.fn().mockResolvedValue(undefined);

    renderHook(() =>
      useFolderWatcherLifecycle({
        isMainWindow: true,
        folderPath: 'C:/photos',
        autoRefreshFolder: true,
        isFolderScanning: false,
        refreshFolderFromDisk,
        applyFolderWatcherDelta,
      })
    );

    await Promise.resolve();
    expect(handler).toBeDefined();

    // Incremental payload -> applyFolderWatcherDelta
    const changes = [{ kind: 'added' as const, path: 'C:/photos/new.jpg' }];
    handler?.({ folderPath: 'C:/photos', changes, requiresFullRefresh: false });
    expect(applyFolderWatcherDelta).toHaveBeenCalledTimes(1);
    expect(applyFolderWatcherDelta).toHaveBeenCalledWith(changes);
    expect(refreshFolderFromDisk).not.toHaveBeenCalled();

    // Full refresh payload -> refreshFolderFromDisk
    handler?.({ folderPath: 'C:/photos', changes: [], requiresFullRefresh: true });
    expect(refreshFolderFromDisk).toHaveBeenCalledTimes(1);
    expect(applyFolderWatcherDelta).toHaveBeenCalledTimes(1);

    // Empty changes without full refresh flag -> fallback to refreshFolderFromDisk
    handler?.({ folderPath: 'C:/photos', changes: [], requiresFullRefresh: false });
    expect(refreshFolderFromDisk).toHaveBeenCalledTimes(2);
    expect(applyFolderWatcherDelta).toHaveBeenCalledTimes(1);
  });
});
