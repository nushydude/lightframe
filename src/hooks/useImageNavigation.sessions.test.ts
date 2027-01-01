import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import {
  beginSessionIngress,
  installOpenedSession,
  useImageNavigation,
} from './useImageNavigation';
import { useCurationStore } from '../state/curationStore';
import { useViewerStore } from '../state/viewerStore';
import { useSettingsStore } from '../state/settingsStore';
import { DEFAULT_SETTINGS } from '../types/settings';
import { imageReference, type FolderSessionSnapshot } from '../services/folderSession';
import type { FolderWatcherPayload } from '../services/tauriCommands';
import { listenToFolderWatcherChanges } from '../services/tauriCommands';

vi.mock(import('../services/tauriCommands'), async (original) => ({
  ...(await original()),
  listenToFolderWatcherChanges: vi.fn().mockResolvedValue(vi.fn()),
}));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ label: 'main', setTitle: vi.fn().mockResolvedValue(undefined) }),
}));

function snapshot(ids = ['a', 'b', 'c'], sessionId = 'session'): FolderSessionSnapshot {
  return {
    sessionId,
    folderPath: 'C:/Images',
    images: ids.map((id) => ({
      image_id: id,

      path: `C:/Images/${id}.png`,
      file_name: `${id}.png`,
      extension: 'png',
      size_bytes: 100,
      modified_at: '1',
    })),
  };
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

describe('authorized image navigation', () => {
  beforeEach(() => {
    useViewerStore.getState().reset();
    vi.clearAllMocks();
    useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, autoRefreshFolder: true } });
    vi.mocked(invoke).mockImplementation(async (command) => {
      if (
        command === 'open_folder_session' ||
        command === 'open_file_session' ||
        command === 'refresh_folder_session'
      )
        return snapshot();
      if (command === 'read_curation_metadata_for_paths') return {};
      return undefined;
    });
  });

  it('stores opaque session and image identities from a native folder open', async () => {
    const { result } = renderHook(useImageNavigation);
    await act(() => result.current.openFolderPicker());
    expect(invoke).toHaveBeenCalledWith('open_folder_session', { folderPath: undefined });
    expect(viewerSnapshot()).toMatchObject({
      sessionId: 'session',
      currentImageId: 'a',
      currentImagePath: 'C:/Images/a.png',
    });
  });
  it('reopening a recent folder requests fresh backend authorization', async () => {
    const { result } = renderHook(useImageNavigation);
    await act(() => result.current.openFolder('C:/Images'));
    expect(invoke).toHaveBeenCalledWith('open_folder_session', { folderPath: 'C:/Images' });
  });
  it('Home closes the active session with the normal close contract', () => {
    useViewerStore.getState().setSession(snapshot());
    vi.mocked(invoke).mockClear();
    useViewerStore.getState().reset();
    expect(invoke).toHaveBeenCalledWith('close_folder_session', { sessionId: 'session' });
    expect(invoke).not.toHaveBeenCalledWith('close_folder_session', {
      sessionId: 'session',
      discardOnly: true,
    });
  });
  it('opens selected file identity only after native authorization settles', async () => {
    const pending = deferred<FolderSessionSnapshot>();
    vi.mocked(invoke).mockImplementation(async (command) =>
      command === 'open_file_session'
        ? pending.promise
        : command === 'refresh_folder_session'
          ? { ...snapshot(), selectedImageId: 'b' }
          : {}
    );
    const { result } = renderHook(useImageNavigation);
    let opening!: Promise<void>;
    act(() => {
      opening = result.current.openImage('C:/Images/b.png');
    });
    expect(useViewerStore.getState().currentImagePath).toBeNull();
    await act(async () => {
      pending.resolve({ ...snapshot(), selectedImageId: 'b' });
      await opening;
    });
    expect(viewerSnapshot().currentImageId).toBe('b');
  });
  it('native file picker delegates selection to Rust', async () => {
    const { result } = renderHook(useImageNavigation);
    await act(() => result.current.openFilePicker());
    expect(invoke).toHaveBeenCalledWith('open_file_session', { filePath: undefined });
  });
  it('loads sibling ratings after selected-only file ingress and keeps the selected image', async () => {
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === 'open_file_session')
        return { ...snapshot(['b']), selectedImageId: 'b', needsRefresh: true };
      if (command === 'refresh_folder_session') return snapshot();
      if (command === 'read_curation_metadata_for_paths') {
        const ids = (args as { imageIds: string[] }).imageIds;
        return ids.includes('c')
          ? {
              'C:/Images/c.png': {
                path: 'C:/Images/c.png',
                rating: 5,
                favorite: true,
                updated_at: 1,
              },
            }
          : {};
      }
      return undefined;
    });
    const { result } = renderHook(useImageNavigation);
    await act(() => result.current.openImage('C:/Images/b.png'));
    await waitFor(() =>
      expect(useCurationStore.getState().curationByPath['C:/Images/c.png']?.rating).toBe(5)
    );
    expect(viewerSnapshot().currentImageId).toBe('b');
    expect(invoke).toHaveBeenCalledWith('read_curation_metadata_for_paths', {
      sessionId: 'session',
      imageIds: ['a', 'b', 'c'],
    });
  });
  it('loads discovered sibling curation after trusted startup ingress refresh', async () => {
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === 'refresh_folder_session') return snapshot();
      if (command === 'read_curation_metadata_for_paths') {
        const ids = (args as { imageIds: string[] }).imageIds;
        return ids.includes('c')
          ? {
              'C:/Images/c.png': {
                path: 'C:/Images/c.png',
                rating: 4,
                favorite: true,
                updated_at: 1,
              },
            }
          : {};
      }
      return undefined;
    });
    renderHook(useImageNavigation);
    await act(() =>
      installOpenedSession(
        { ...snapshot(['b']), selectedImageId: 'b', needsRefresh: true },
        beginSessionIngress()
      )
    );
    await waitFor(() => expect(useViewerStore.getState().allImages).toHaveLength(3));
    await waitFor(() =>
      expect(useCurationStore.getState().curationByPath['C:/Images/c.png']?.rating).toBe(4)
    );
    expect(viewerSnapshot().currentImageId).toBe('b');
  });
  it('canceling native selection retains the current session', async () => {
    const { result } = renderHook(useImageNavigation);
    await act(() => result.current.openFolderPicker());
    vi.mocked(invoke).mockResolvedValueOnce(null);
    await act(() => result.current.openFolderPicker());
    expect(useViewerStore.getState().sessionId).toBe('session');
    expect(useViewerStore.getState().isFolderScanning).toBe(false);
  });
  it('navigation and sorting preserve stable selected identity', async () => {
    const { result } = renderHook(useImageNavigation);
    await act(() => result.current.openFolderPicker());
    act(() => {
      result.current.goNext();
    });
    expect(viewerSnapshot().currentImageId).toBe('b');
    act(() =>
      useSettingsStore.setState({
        settings: { ...useSettingsStore.getState().settings, sortDirection: 'descending' },
      })
    );
    expect(viewerSnapshot().currentImageId).toBe('b');
    expect(useViewerStore.getState().images[0].image_id).toBe('c');
  });

  it('navigation, random reconciliation, refresh and deletion distinguish exact issued paths', async () => {
    const paths = [
      '/photos/A.png',
      '/photos/a.png',
      '/photos/album\\photo.png',
      '/photos/album/photo.png',
    ];
    const distinct = {
      ...snapshot(),
      folderPath: '/photos',
      images: paths.map((path, index) => ({
        ...snapshot().images[0],
        path,
        file_name: path,
        image_id: `distinct-${index}`,
      })),
    };
    vi.mocked(invoke).mockImplementation(async (command) =>
      command === 'open_folder_session' || command === 'refresh_folder_session' ? distinct : {}
    );
    const { result } = renderHook(useImageNavigation);
    await act(() => result.current.openFolderPicker());
    act(() => {
      useViewerStore
        .getState()
        .setCurrentIndex(
          useViewerStore.getState().images.findIndex((image) => image.image_id === 'distinct-2')
        );
    });
    act(() =>
      useSettingsStore.setState({
        settings: { ...useSettingsStore.getState().settings, sortOrder: 'random' },
      })
    );
    await act(() => result.current.refreshFolder());
    expect(viewerSnapshot().currentImageId).toBe('distinct-2');
    expect(new Set(useViewerStore.getState().images.map((image) => image.image_id)).size).toBe(4);
    act(() => {
      useViewerStore.getState().setMarkedPaths(paths);
      useViewerStore.getState().removeImagesByPaths([paths[0]]);
    });
    expect(
      useViewerStore
        .getState()
        .images.map((image) => image.image_id)
        .sort()
    ).toEqual(['distinct-1', 'distinct-2', 'distinct-3']);
    expect(useViewerStore.getState().markedPaths).toEqual(paths.slice(1));
    expect(viewerSnapshot().currentImageId).toBe('distinct-2');
  });
  it('refresh preserves live navigation made while the request is pending', async () => {
    const { result } = renderHook(useImageNavigation);
    await act(() => result.current.openFolderPicker());
    const pending = deferred<FolderSessionSnapshot>();
    vi.mocked(invoke).mockImplementation(async (command) =>
      command === 'refresh_folder_session' ? pending.promise : {}
    );
    let refresh!: Promise<void>;
    act(() => {
      refresh = result.current.refreshFolder();
      result.current.goNext();
    });
    await act(async () => {
      pending.resolve(snapshot(['c', 'b', 'a']));
      await refresh;
    });
    expect(viewerSnapshot().currentImageId).toBe('b');
  });
  it('removed current image falls back to the nearest surviving image', async () => {
    const { result } = renderHook(useImageNavigation);
    await act(() => result.current.openFolderPicker());
    act(() => {
      result.current.goNext();
    });
    vi.mocked(invoke).mockImplementation(async (command) =>
      command === 'refresh_folder_session' ? snapshot(['a', 'c']) : {}
    );
    await act(() => result.current.refreshFolder());
    expect(viewerSnapshot().currentImageId).toBe('c');
  });
  it('treats watcher image payloads only as hints and installs authoritative refresh', async () => {
    let handler!: (payload: FolderWatcherPayload) => void;
    vi.mocked(listenToFolderWatcherChanges).mockImplementation(async (next) => {
      handler = next;
      return () => {};
    });
    const { result } = renderHook(useImageNavigation);
    await act(() => result.current.openFolderPicker());
    await waitFor(() => expect(handler).toBeDefined());
    vi.mocked(invoke).mockImplementation(async (command) =>
      command === 'refresh_folder_session' ? snapshot(['a', 'trusted']) : {}
    );
    await act(async () => {
      handler({
        folderPath: 'C:/Images',
        requiresFullRefresh: false,
        changes: [
          {
            kind: 'added',
            path: 'C:/secret.png',
            image: { ...snapshot().images[0], path: 'C:/secret.png' },
          },
        ],
      });
    });
    expect(invoke).toHaveBeenCalledWith('refresh_folder_session', { sessionId: 'session' });
    expect(useViewerStore.getState().images.map((image) => image.image_id)).toEqual([
      'a',
      'trusted',
    ]);
  });
  it('expired sessions clear stale images and expose a recoverable open error', async () => {
    const { result } = renderHook(useImageNavigation);
    await act(() => result.current.openFolderPicker());
    vi.mocked(invoke).mockRejectedValueOnce(new Error('session_expired'));
    await act(() => result.current.refreshFolder());
    expect(viewerSnapshot()).toMatchObject({
      sessionId: null,
      currentImageId: null,
      images: [],
      isFolderScanning: false,
    });
    expect(useViewerStore.getState().errorMessage).toContain('Reopen the folder');
  });

  it('transient refresh errors preserve the active session and unsaved pending edits', async () => {
    const { result } = renderHook(useImageNavigation);
    await act(() => result.current.openFolderPicker());
    act(() => {
      useViewerStore.getState().rotateClockwise();
    });
    expect(useViewerStore.getState().pendingEditsByPath['C:/Images/a.png']?.rotationDegrees).toBe(
      90
    );

    vi.mocked(invoke).mockRejectedValueOnce(new Error('EBUSY: resource temporarily busy'));
    await act(() => result.current.refreshFolder());

    expect(viewerSnapshot()).toMatchObject({
      sessionId: 'session',
      currentImageId: 'a',
      isFolderScanning: false,
    });
    expect(useViewerStore.getState().images).toHaveLength(3);
    expect(useViewerStore.getState().pendingEditsByPath['C:/Images/a.png']?.rotationDegrees).toBe(
      90
    );
    expect(useViewerStore.getState().errorMessage).toContain('Failed to refresh folder');
  });

  it.each(['folder', 'file'] as const)(
    'closes a late committed %s session after Home without installing it',
    async (kind) => {
      const pending = deferred<FolderSessionSnapshot>();
      vi.mocked(invoke).mockImplementation(async (command) =>
        command === `open_${kind}_session` ? pending.promise : {}
      );
      const { result } = renderHook(useImageNavigation);
      let opening!: Promise<void>;
      act(() => {
        opening =
          kind === 'folder' ? result.current.openFolderPicker() : result.current.openFilePicker();
      });
      act(() => {
        useViewerStore.getState().reset();
      });
      await act(async () => {
        pending.resolve(snapshot(['late'], 'late-session'));
        await opening;
      });
      expect(invoke).toHaveBeenCalledWith('close_folder_session', {
        sessionId: 'late-session',
        discardOnly: true,
      });
      expect(viewerSnapshot()).toMatchObject({ sessionId: null, images: [] });
    }
  );

  it.each(['folder', 'file'] as const)(
    'discarding a late %s session leaves newer identities intact',
    async (kind) => {
      const pending = deferred<FolderSessionSnapshot>();
      vi.mocked(invoke).mockImplementation(async (command) =>
        command === `open_${kind}_session` ? pending.promise : {}
      );
      const { result } = renderHook(useImageNavigation);
      let opening!: Promise<void>;
      act(() => {
        opening =
          kind === 'folder' ? result.current.openFolderPicker() : result.current.openFilePicker();
      });
      act(() => {
        useViewerStore.getState().beginLoadGeneration();
        useViewerStore.getState().setSession(snapshot(['new'], 'new-session'));
      });
      await act(async () => {
        pending.resolve(snapshot(['late'], 'late-session'));
        await opening;
      });
      expect(invoke).toHaveBeenCalledWith('close_folder_session', {
        sessionId: 'late-session',
        discardOnly: true,
      });
      expect(invoke).not.toHaveBeenCalledWith('close_folder_session', { sessionId: 'new-session' });
      expect(useViewerStore.getState().sessionId).toBe('new-session');
      expect(imageReference('C:/Images/new.png')).toEqual({
        sessionId: 'new-session',
        imageId: 'new',
      });
    }
  );
  it('empty sessions retain folder authority and show the existing empty message', async () => {
    vi.mocked(invoke).mockResolvedValueOnce(snapshot([]));
    const { result } = renderHook(useImageNavigation);
    await act(() => result.current.openFolderPicker());
    expect(useViewerStore.getState().sessionId).toBe('session');
    expect(useViewerStore.getState().errorMessage).toContain('No supported images');
  });
});

// Assert the selected native identity without maintaining redundant production state.
function viewerSnapshot() {
  const state = useViewerStore.getState();
  return { ...state, currentImageId: state.images[state.currentIndex]?.image_id ?? null };
}
