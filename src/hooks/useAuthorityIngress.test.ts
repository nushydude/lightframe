import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import type { Window } from '@tauri-apps/api/window';
import { useDragAndDrop } from './useAppWindowEffects';
import { useProjectorSyncLifecycle } from './useProjectorSyncLifecycle';
import { useViewerStore } from '../state/viewerStore';
import { imageReference, type FolderSessionSnapshot } from '../services/folderSession';
import { useImageNavigation } from './useImageNavigation';
import { useSettingsStore } from '../state/settingsStore';
import { DEFAULT_SETTINGS } from '../types/settings';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: { payload: never }) => unknown>(),
  emit: vi.fn(),
  title: vi.fn(),
}));
vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(async (name: string, handler: (event: { payload: never }) => unknown) => {
    mocks.handlers.set(name, handler);
    return () => {
      mocks.handlers.delete(name);
    };
  }),
  emit: mocks.emit,
}));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ label: 'secondary', setTitle: mocks.title }),
}));
const snapshot: FolderSessionSnapshot = {
  sessionId: 'session',
  folderPath: 'C:/Images',
  images: ['a', 'b'].map((id) => ({
    image_id: id,

    path: `C:/Images/${id}.png`,
    file_name: `${id}.png`,
    extension: 'png',
    size_bytes: 10,
    modified_at: '1',
  })),
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function nextSnapshot(sessionId = 'new-session'): FolderSessionSnapshot {
  return {
    ...snapshot,
    sessionId,
    images: [{ ...snapshot.images[0], image_id: 'new-image' }],
  };
}

describe('native drop and projector authority', () => {
  beforeEach(() => {
    useViewerStore.getState().reset();
    vi.clearAllMocks();
    mocks.handlers.clear();
    mocks.emit.mockResolvedValue(undefined);
    mocks.title.mockResolvedValue(undefined);
    vi.mocked(invoke).mockResolvedValue(snapshot);
    useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, autoRefreshFolder: false } });
  });
  it('drop payload paths cannot grant an image; backend native drop snapshot controls selection', async () => {
    const setIsDragOver = vi.fn();
    renderHook(() => useDragAndDrop({ setIsDragOver }));
    await waitFor(() => expect(mocks.handlers.has('tauri://drag-drop')).toBe(true));
    await act(async () => {
      await mocks.handlers.get('tauri://drag-drop')?.({
        payload: { paths: ['C:/secret.png'] } as never,
      });
    });
    expect(invoke).toHaveBeenCalledWith('consume_drop_session', {});
    expect(viewerSnapshot()).toMatchObject({ sessionId: 'session', currentImageId: 'a' });
    expect(() => imageReference('C:/secret.png')).toThrow();
  });
  it('projector resolves a single shared image record then selects that image ID', async () => {
    const openImage = vi.fn();
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (command === 'get_session_image') {
        return snapshot.images[1];
      }
      return snapshot;
    });
    renderHook(() =>
      useProjectorSyncLifecycle({
        appWindow: { label: 'secondary' } as Window,
        currentImagePath: null,
        openImage,
      })
    );
    await waitFor(() => expect(mocks.handlers.has('state-sync')).toBe(true));
    await act(async () => {
      await mocks.handlers.get('state-sync')?.({
        payload: { sessionId: 'session', imageId: 'b', source: 'main' } as never,
      });
    });
    expect(invoke).toHaveBeenCalledWith('get_session_image', {
      sessionId: 'session',
      imageId: 'b',
    });
    expect(invoke).not.toHaveBeenCalledWith('get_folder_session', expect.anything());
    expect(viewerSnapshot()).toMatchObject({
      sessionId: 'session',
      currentImageId: 'b',
      currentImagePath: 'C:/Images/b.png',
    });
    expect(useViewerStore.getState().images).toHaveLength(1);
    expect(imageReference('C:/Images/b.png')).toEqual({ sessionId: 'session', imageId: 'b' });
    expect(openImage).not.toHaveBeenCalled();
  });
  it('main ignores a different session supplied by a projector payload', async () => {
    useViewerStore.getState().setSession(snapshot);
    renderHook(() =>
      useProjectorSyncLifecycle({
        appWindow: { label: 'main' } as Window,
        currentImagePath: 'C:/Images/a.png',
        openImage: vi.fn(),
      })
    );
    await waitFor(() => expect(mocks.handlers.has('state-sync')).toBe(true));
    await act(async () => {
      await mocks.handlers.get('state-sync')?.({
        payload: { sessionId: 'foreign', imageId: 'b', source: 'secondary' } as never,
      });
    });
    expect(viewerSnapshot().currentImageId).toBe('a');
    expect(invoke).not.toHaveBeenCalledWith('get_folder_session', expect.anything());
    expect(mocks.emit).toHaveBeenCalledWith('state-sync', {
      sessionId: 'session',
      imageId: 'a',
      source: 'main',
    });
  });
  it('compare panes keep both image IDs in the same authorized snapshot', () => {
    const state = useViewerStore.getState();
    state.setSession(snapshot);
    state.enterCompareMode();
    const comparing = useViewerStore.getState();
    expect(comparing.images[comparing.comparePrimaryIndex].image_id).toBe('a');
    expect(comparing.images[comparing.compareSecondaryIndex].image_id).toBe('b');
    expect(imageReference(comparing.images[comparing.compareSecondaryIndex].path)).toEqual({
      sessionId: 'session',
      imageId: 'b',
    });
  });

  it.each(['success', 'error'] as const)(
    'ignores an old refresh %s after a same-session native drop',
    async (outcome) => {
      useViewerStore.getState().setSession(snapshot);
      const refresh = deferred<FolderSessionSnapshot>();
      const dropped = nextSnapshot(snapshot.sessionId);
      vi.mocked(invoke).mockImplementation(async (command) => {
        if (command === 'refresh_folder_session') return refresh.promise;
        if (command === 'consume_drop_session') return dropped;
        return {};
      });
      const setIsDragOver = vi.fn();
      const { result } = renderHook(() => {
        const navigation = useImageNavigation();
        useDragAndDrop({ setIsDragOver });
        return navigation;
      });
      let pendingRefresh!: Promise<void>;
      act(() => {
        pendingRefresh = result.current.refreshFolder();
      });
      await act(async () => {
        await mocks.handlers.get('tauri://drag-drop')?.({ payload: undefined as never });
      });
      await act(async () => {
        if (outcome === 'success') refresh.resolve(snapshot);
        else refresh.reject(new Error('Refresh finished after the newer selection'));
        await pendingRefresh;
      });
      expect(viewerSnapshot()).toMatchObject({
        sessionId: snapshot.sessionId,
        currentImageId: 'new-image',
        errorMessage: null,
      });
      expect(imageReference(snapshot.images[0].path)).toEqual({
        sessionId: snapshot.sessionId,
        imageId: 'new-image',
      });
      expect(invoke).not.toHaveBeenCalledWith('close_folder_session', expect.anything());
    }
  );

  it('installs only the newest overlapping native drop', async () => {
    const first = deferred<FolderSessionSnapshot>();
    const second = deferred<FolderSessionSnapshot>();
    vi.mocked(invoke).mockImplementation(async (command) =>
      command === 'consume_drop_session' ? first.promise : {}
    );
    const setIsDragOver = vi.fn();
    renderHook(() => useDragAndDrop({ setIsDragOver }));
    const handler = mocks.handlers.get('tauri://drag-drop')!;
    let oldRequest: unknown;
    act(() => {
      oldRequest = handler({ payload: undefined as never });
    });
    vi.mocked(invoke).mockImplementation(async (command) =>
      command === 'consume_drop_session' ? second.promise : {}
    );
    let newRequest: unknown;
    act(() => {
      newRequest = handler({ payload: undefined as never });
    });
    await act(async () => {
      second.resolve(nextSnapshot());
      await newRequest;
    });
    mocks.title.mockClear();
    await act(async () => {
      first.resolve(snapshot);
      await oldRequest;
    });
    expect(viewerSnapshot()).toMatchObject({
      sessionId: 'new-session',
      currentImageId: 'new-image',
      errorMessage: null,
    });
    expect(mocks.title).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith('close_folder_session', {
      sessionId: snapshot.sessionId,
      discardOnly: true,
    });
    expect(invoke).not.toHaveBeenCalledWith('close_folder_session', { sessionId: 'new-session' });
  });

  it('does not install or title a native drop after cleanup', async () => {
    const pending = deferred<FolderSessionSnapshot>();
    vi.mocked(invoke).mockImplementation(async (command) =>
      command === 'consume_drop_session' ? pending.promise : {}
    );
    const { unmount } = renderHook(() => useDragAndDrop({ setIsDragOver: vi.fn() }));
    let request: unknown;
    act(() => {
      request = mocks.handlers.get('tauri://drag-drop')?.({ payload: undefined as never });
    });
    unmount();
    await act(async () => {
      pending.resolve(snapshot);
      await request;
    });
    expect(useViewerStore.getState().sessionId).toBeNull();
    expect(mocks.title).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith('close_folder_session', {
      sessionId: snapshot.sessionId,
      discardOnly: true,
    });
  });

  it('does not refresh from an older drop after a delayed title completes', async () => {
    const title = deferred<void>();
    mocks.title.mockReturnValueOnce(title.promise);
    const refreshEvent = vi.fn();
    window.addEventListener('lightframe-refresh-session', refreshEvent);
    const setIsDragOver = vi.fn();
    renderHook(() => useDragAndDrop({ setIsDragOver }));
    vi.mocked(invoke).mockImplementation(async (command) =>
      command === 'consume_drop_session' ? { ...snapshot, needsRefresh: true } : {}
    );
    const handler = mocks.handlers.get('tauri://drag-drop')!;
    let oldRequest: unknown;
    await act(async () => {
      oldRequest = handler({ payload: undefined as never });
    });
    vi.mocked(invoke).mockImplementation(async (command) =>
      command === 'consume_drop_session' ? nextSnapshot() : {}
    );
    await act(async () => {
      await handler({ payload: undefined as never });
    });
    await act(async () => {
      title.resolve();
      await oldRequest;
    });
    expect(refreshEvent).not.toHaveBeenCalled();
    expect(useViewerStore.getState().sessionId).toBe('new-session');
    window.removeEventListener('lightframe-refresh-session', refreshEvent);
  });

  it('ignores an older projector failure after the newer single-image sync succeeds', async () => {
    const previous = deferred<FolderSessionSnapshot['images'][number]>();
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === 'get_session_image') {
        return (args as { sessionId?: string } | undefined)?.sessionId === 'old-session'
          ? previous.promise
          : { ...snapshot.images[0], image_id: 'new-image' };
      }
      return nextSnapshot();
    });
    renderHook(() =>
      useProjectorSyncLifecycle({
        appWindow: { label: 'secondary' } as Window,
        currentImagePath: null,
        openImage: vi.fn(),
      })
    );
    const handler = mocks.handlers.get('state-sync')!;
    let oldRequest: unknown;
    act(() => {
      oldRequest = handler({
        payload: { sessionId: 'old-session', imageId: 'a', source: 'main' } as never,
      });
    });
    await act(async () => {
      await handler({
        payload: { sessionId: 'new-session', imageId: 'new-image', source: 'main' } as never,
      });
    });
    await act(async () => {
      previous.reject(new Error('Previous session is no longer available'));
      await oldRequest;
    });
    expect(viewerSnapshot()).toMatchObject({
      sessionId: 'new-session',
      currentImageId: 'new-image',
      errorMessage: null,
    });
    expect(useViewerStore.getState().images).toHaveLength(1);
    expect(imageReference(snapshot.images[0].path)).toEqual({
      sessionId: 'new-session',
      imageId: 'new-image',
    });
  });
});

// Assert the selected native identity without maintaining redundant production state.
function viewerSnapshot() {
  const state = useViewerStore.getState();
  return { ...state, currentImageId: state.images[state.currentIndex]?.image_id ?? null };
}
