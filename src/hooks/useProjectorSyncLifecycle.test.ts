import { act, renderHook, waitFor } from '@testing-library/react';
import type { Window } from '@tauri-apps/api/window';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useProjectorSyncLifecycle } from './useProjectorSyncLifecycle';
import { useProjectorState } from './useProjectorState';
import { useViewerStore } from '../state/viewerStore';
import type { FolderSessionSnapshot } from '../services/folderSession';

type EventHandler = (event: { payload: unknown }) => unknown;

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, EventHandler>(),
  listenMock: vi.fn(),
  emitStateSyncMock: vi.fn(),
  emitMediaInvalidatedMock: vi.fn(),
  requestStateSyncMock: vi.fn(),
  isSecondaryWindowOpenMock: vi.fn(),
  getSessionImageMock: vi.fn(),
  invalidateImageAssetMock: vi.fn(),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: mocks.listenMock,
}));

vi.mock('../services/tauriCommands', async (original) => ({
  ...(await original()),
  emitStateSync: mocks.emitStateSyncMock,
  emitMediaInvalidated: mocks.emitMediaInvalidatedMock,
  requestStateSync: mocks.requestStateSyncMock,
  isSecondaryWindowOpen: mocks.isSecondaryWindowOpenMock,
}));

vi.mock('../services/imageAssetCache', async (original) => ({
  ...(await original()),
  invalidateImageAsset: mocks.invalidateImageAssetMock,
}));

vi.mock('../services/folderSession', async (original) => ({
  ...(await original()),
  getSessionImage: mocks.getSessionImageMock,
}));

const sampleSnapshot: FolderSessionSnapshot = {
  sessionId: 'session-1',
  folderPath: 'C:/Images',
  images: [
    {
      image_id: 'img-a',
      path: 'C:/Images/a.png',
      file_name: 'a.png',
      extension: 'png',
      size_bytes: 100,
      modified_at: '1',
    },
    {
      image_id: 'img-b',
      path: 'C:/Images/b.png',
      file_name: 'b.png',
      extension: 'png',
      size_bytes: 100,
      modified_at: '2',
    },
  ],
};

describe('useProjectorSyncLifecycle', () => {
  beforeEach(() => {
    mocks.handlers.clear();
    vi.clearAllMocks();
    useViewerStore.getState().reset();
    mocks.emitStateSyncMock.mockResolvedValue(undefined);
    mocks.emitMediaInvalidatedMock.mockResolvedValue(undefined);
    mocks.requestStateSyncMock.mockResolvedValue(undefined);
    mocks.isSecondaryWindowOpenMock.mockResolvedValue(false);
    mocks.listenMock.mockImplementation(async (eventName: string, handler: EventHandler) => {
      mocks.handlers.set(eventName, handler);
      return () => {
        mocks.handlers.delete(eventName);
      };
    });
  });

  it('waits until the secondary state-sync listener is registered before requesting initial sync', async () => {
    let resolveListen!: (unlisten: () => void) => void;
    mocks.listenMock.mockImplementationOnce(
      (eventName: string, handler: EventHandler) =>
        new Promise<() => void>((resolve) => {
          mocks.handlers.set(eventName, handler);
          resolveListen = resolve;
        })
    );

    renderHook(() =>
      useProjectorSyncLifecycle({
        appWindow: { label: 'secondary' } as Window,
        currentImagePath: null,
        openImage: vi.fn(),
      })
    );

    expect(mocks.requestStateSyncMock).not.toHaveBeenCalled();

    await act(async () => {
      resolveListen(() => {
        mocks.handlers.delete('state-sync');
      });
      await Promise.resolve();
    });

    expect(mocks.requestStateSyncMock).toHaveBeenCalledTimes(1);
  });

  it('clears the projector when main returns Home or deletes the last image', async () => {
    useViewerStore.getState().setSession(sampleSnapshot);

    const { rerender } = renderHook(
      ({ currentImagePath }: { currentImagePath: string | null }) =>
        useProjectorSyncLifecycle({
          appWindow: { label: 'main' } as Window,
          currentImagePath,
          openImage: vi.fn(),
        }),
      { initialProps: { currentImagePath: 'C:/Images/a.png' as string | null } }
    );

    expect(mocks.emitStateSyncMock).toHaveBeenCalledWith('C:/Images/a.png', 'main');
    mocks.emitStateSyncMock.mockClear();

    rerender({ currentImagePath: null });
    expect(mocks.emitStateSyncMock).toHaveBeenCalledWith(null, 'main');

    // Secondary receiving a null sync payload resets its viewer store without echoing back.
    useViewerStore.getState().setSession(sampleSnapshot);
    mocks.emitStateSyncMock.mockClear();

    renderHook(() =>
      useProjectorSyncLifecycle({
        appWindow: { label: 'secondary' } as Window,
        currentImagePath: 'C:/Images/a.png',
        openImage: vi.fn(),
      })
    );

    await waitFor(() => expect(mocks.handlers.has('state-sync')).toBe(true));
    mocks.emitStateSyncMock.mockClear();

    await act(async () => {
      await mocks.handlers.get('state-sync')?.({
        payload: { sessionId: null, imageId: null, source: 'main' },
      });
    });

    expect(useViewerStore.getState().currentImagePath).toBeNull();
    expect(useViewerStore.getState().images).toEqual([]);
    expect(mocks.emitStateSyncMock).not.toHaveBeenCalled();
  });

  it('suppresses echo loops when secondary applies a remote state-sync update', async () => {
    mocks.getSessionImageMock.mockResolvedValueOnce(sampleSnapshot.images[1]);

    const { rerender } = renderHook(
      ({ currentImagePath }: { currentImagePath: string | null }) =>
        useProjectorSyncLifecycle({
          appWindow: { label: 'secondary' } as Window,
          currentImagePath,
          openImage: vi.fn(),
        }),
      { initialProps: { currentImagePath: null as string | null } }
    );

    await waitFor(() => expect(mocks.handlers.has('state-sync')).toBe(true));
    mocks.emitStateSyncMock.mockClear();

    await act(async () => {
      await mocks.handlers.get('state-sync')?.({
        payload: { sessionId: 'session-1', imageId: 'img-b', source: 'main' },
      });
    });

    rerender({ currentImagePath: 'C:/Images/b.png' });
    expect(mocks.emitStateSyncMock).not.toHaveBeenCalled();
  });

  it('unsubscribes cleanly on unmount before listen resolves and ignores late state-sync events', async () => {
    let resolveListen!: (unlisten: () => void) => void;
    const unlistenSpy = vi.fn();
    let capturedHandler!: EventHandler;

    mocks.listenMock.mockImplementationOnce(
      (_eventName: string, handler: EventHandler) =>
        new Promise<() => void>((resolve) => {
          capturedHandler = handler;
          resolveListen = resolve;
        })
    );

    const { unmount } = renderHook(() =>
      useProjectorSyncLifecycle({
        appWindow: { label: 'secondary' } as Window,
        currentImagePath: null,
        openImage: vi.fn(),
      })
    );

    unmount();

    await act(async () => {
      resolveListen(unlistenSpy);
      await Promise.resolve();
    });

    expect(unlistenSpy).toHaveBeenCalledTimes(1);
    expect(mocks.requestStateSyncMock).not.toHaveBeenCalled();

    // A late state-sync event arriving after unmount must not mutate viewerStore.
    await act(async () => {
      await capturedHandler({
        payload: { sessionId: 'session-1', imageId: 'img-b', source: 'main' },
      });
    });

    expect(mocks.getSessionImageMock).not.toHaveBeenCalled();
    expect(useViewerStore.getState().currentImagePath).toBeNull();
  });

  it('propagates cacheBuster invalidation from main to secondary and invalidates secondary asset cache', async () => {
    useViewerStore.getState().setSession(sampleSnapshot);

    const { unmount: unmountMain } = renderHook(() =>
      useProjectorSyncLifecycle({
        appWindow: { label: 'main' } as Window,
        currentImagePath: 'C:/Images/a.png',
        openImage: vi.fn(),
      })
    );

    act(() => {
      useViewerStore.getState().incrementCacheBuster();
    });

    const nextCacheBuster = useViewerStore.getState().cacheBuster;
    expect(mocks.emitMediaInvalidatedMock).toHaveBeenCalledWith(
      'C:/Images/a.png',
      nextCacheBuster,
      'main'
    );
    unmountMain();

    // Now simulate secondary receiving that invalidation event while displaying a.png.
    useViewerStore.setState({ cacheBuster: 0 });
    renderHook(() =>
      useProjectorSyncLifecycle({
        appWindow: { label: 'secondary' } as Window,
        currentImagePath: 'C:/Images/a.png',
        openImage: vi.fn(),
      })
    );

    await waitFor(() => expect(mocks.handlers.has('media-invalidated')).toBe(true));

    await act(async () => {
      await mocks.handlers.get('media-invalidated')?.({
        payload: {
          sessionId: 'session-1',
          imageId: 'img-a',
          cacheBuster: nextCacheBuster,
          source: 'main',
        },
      });
    });

    expect(mocks.invalidateImageAssetMock).toHaveBeenCalledWith('C:/Images/a.png');
    expect(useViewerStore.getState().cacheBuster).toBeGreaterThan(0);
  });
});

describe('useProjectorState', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('ignores stale out-of-order projector state responses', async () => {
    let resolveFirst!: (value: boolean) => void;
    let resolveSecond!: (value: boolean) => void;

    mocks.isSecondaryWindowOpenMock
      .mockReturnValueOnce(
        new Promise<boolean>((resolve) => {
          resolveFirst = resolve;
        })
      )
      .mockReturnValueOnce(
        new Promise<boolean>((resolve) => {
          resolveSecond = resolve;
        })
      );

    const { result } = renderHook(() => useProjectorState());

    act(() => {
      void result.current.refreshProjectorState();
    });

    await act(async () => {
      resolveSecond(true);
      await Promise.resolve();
    });
    expect(result.current.isProjectorOpen).toBe(true);

    await act(async () => {
      resolveFirst(false);
      await Promise.resolve();
    });
    expect(result.current.isProjectorOpen).toBe(true);
  });
});
