import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStartupLifecycle } from './useAppStartupLifecycle';
import { invoke } from '@tauri-apps/api/core';
import { useViewerStore } from '../state/viewerStore';
import { beginSessionIngress, installOpenedSession } from './useImageNavigation';
import type { FolderSessionSnapshot } from '../services/folderSession';

import { restoreMainWindowBounds } from '../services/mainWindowRestore';
import { waitForWindowRestoreBeforeShow } from '../services/windowBounds';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}
function startupOptions() {
  return {
    appWindow: { label: 'main', show: mocks.show } as never,
    isMainWindow: true,
    isProjectorWindow: false,
    loadSettings: mocks.loadSettings,
    openImage: mocks.openImage,
    setError: mocks.setError,
  };
}
const nativeSnapshot: FolderSessionSnapshot = {
  sessionId: 'startup',
  folderPath: 'C:/Images',
  images: [
    {
      image_id: 'a',

      path: 'C:/Images/a.png',
      file_name: 'a.png',
      extension: 'png',
      size_bytes: 1,
      modified_at: null,
    },
  ],
};

const mocks = vi.hoisted(() => ({
  getMatches: vi.fn(),
  takeStartupSession: vi.fn(),
  listen: vi.fn(),
  show: vi.fn(),
  loadSettings: vi.fn(),
  openImage: vi.fn(),
  setError: vi.fn(),
}));

vi.mock('@tauri-apps/plugin-cli', () => ({ getMatches: mocks.getMatches }));
vi.mock(import('../services/folderSession'), async (original) => ({
  ...(await original()),
  takeStartupSession: mocks.takeStartupSession,
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: mocks.listen }));
vi.mock('../services/mainWindowRestore', () => ({
  restoreMainWindowBounds: vi.fn().mockResolvedValue(undefined),
}));
vi.mock('../services/windowBounds', () => ({
  waitForWindowRestoreBeforeShow: vi.fn().mockResolvedValue('completed'),
}));
vi.mock(import('../services/performanceTelemetry'), async (original) => ({
  ...(await original()),
  recordStartupCliResolveTelemetry: vi.fn(),
  recordStartupInitialImageOpenTelemetry: vi.fn(),
  recordStartupSettingsAndCurationLoadTelemetry: vi.fn(),
}));

describe('useAppStartupLifecycle', () => {
  beforeEach(() => {
    useViewerStore.getState().reset();
    vi.clearAllMocks();
    vi.mocked(invoke).mockResolvedValue({});
    mocks.getMatches.mockResolvedValue({ args: { file: null, folder: null } });
    mocks.takeStartupSession.mockResolvedValue(null);
    mocks.listen.mockResolvedValue(vi.fn());
    mocks.loadSettings.mockResolvedValue(undefined);
    mocks.openImage.mockResolvedValue(undefined);
  });

  it('loads settings and resolves startup before showing the main window', async () => {
    const appWindow = { label: 'main', show: mocks.show } as never;
    renderHook(() =>
      useAppStartupLifecycle({
        appWindow,
        isMainWindow: true,
        isProjectorWindow: false,
        loadSettings: mocks.loadSettings,
        openImage: mocks.openImage,
        setError: mocks.setError,
      })
    );

    await waitFor(() => expect(mocks.loadSettings).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mocks.show).toHaveBeenCalledTimes(1));
    expect(mocks.takeStartupSession).toHaveBeenCalledTimes(1);
    expect(mocks.getMatches).not.toHaveBeenCalled();
  });

  it('installs backend startup identities without granting renderer CLI paths', async () => {
    mocks.getMatches.mockResolvedValue({ args: { file: { value: 'C:/secret.png' } } });
    mocks.takeStartupSession.mockResolvedValue({
      sessionId: 'startup',
      folderPath: 'C:/Images',
      selectedImageId: 'a',
      images: [
        {
          image_id: 'a',

          path: 'C:/Images/a.png',
          file_name: 'a.png',
          extension: 'png',
          size_bytes: 1,
          modified_at: null,
        },
      ],
    });
    renderHook(() =>
      useAppStartupLifecycle({
        appWindow: { label: 'main', show: mocks.show } as never,
        isMainWindow: true,
        isProjectorWindow: false,
        loadSettings: mocks.loadSettings,
        openImage: mocks.openImage,
        setError: mocks.setError,
      })
    );
    await waitFor(() => expect(mocks.show).toHaveBeenCalledTimes(1));
    expect(useViewerStore.getState()).toMatchObject({
      sessionId: 'startup',
      currentImagePath: 'C:/Images/a.png',
    });
    expect(mocks.getMatches).not.toHaveBeenCalled();
  });

  it.each(['success', 'error'] as const)(
    'ignores a late startup %s after a newer native ingress',
    async (outcome) => {
      const pending = deferred<FolderSessionSnapshot>();
      mocks.takeStartupSession.mockReturnValue(pending.promise);
      const options = startupOptions();
      renderHook(() => useAppStartupLifecycle(options));
      await waitFor(() => expect(mocks.takeStartupSession).toHaveBeenCalledTimes(1));
      await act(async () => {
        await installOpenedSession(
          { ...nativeSnapshot, sessionId: 'newer' },
          beginSessionIngress()
        );
      });
      await act(async () => {
        if (outcome === 'success') pending.resolve(nativeSnapshot);
        else pending.reject(new Error('Previous startup no longer active'));
      });
      expect(useViewerStore.getState().sessionId).toBe('newer');
      expect(mocks.setError).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalledWith('close_folder_session', { sessionId: 'newer' });
    }
  );

  it('starts startup discovery in parallel with settings and discards it if disposed before settings finish', async () => {
    const pendingSettings = deferred<void>();
    const pendingStartup = deferred<FolderSessionSnapshot>();
    mocks.loadSettings.mockReturnValue(pendingSettings.promise);
    mocks.takeStartupSession.mockReturnValue(pendingStartup.promise);
    const options = startupOptions();
    const { unmount } = renderHook(() => useAppStartupLifecycle(options));
    expect(mocks.takeStartupSession).toHaveBeenCalledTimes(1);
    unmount();
    await act(async () => {
      pendingSettings.resolve();
      pendingStartup.resolve(nativeSnapshot);
    });
    expect(mocks.setError).not.toHaveBeenCalled();
    expect(useViewerStore.getState().sessionId).toBeNull();
    expect(invoke).toHaveBeenCalledWith('close_folder_session', {
      sessionId: nativeSnapshot.sessionId,
      discardOnly: true,
    });
  });

  it('discards a pending startup snapshot after cleanup without closing a newer session', async () => {
    const pending = deferred<FolderSessionSnapshot>();
    mocks.takeStartupSession.mockReturnValue(pending.promise);
    const options = startupOptions();
    const { unmount } = renderHook(() => useAppStartupLifecycle(options));
    await waitFor(() => expect(mocks.takeStartupSession).toHaveBeenCalledTimes(1));
    unmount();
    await act(async () => {
      await installOpenedSession({ ...nativeSnapshot, sessionId: 'newer' }, beginSessionIngress());
      pending.resolve(nativeSnapshot);
    });
    expect(useViewerStore.getState().sessionId).toBe('newer');
    expect(mocks.setError).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledWith('close_folder_session', {
      sessionId: nativeSnapshot.sessionId,
      discardOnly: true,
    });
    expect(invoke).not.toHaveBeenCalledWith('close_folder_session', { sessionId: 'newer' });
  });

  it('skips redundant restore and show when the main window is already visible from native setup', async () => {
    const isVisible = vi.fn().mockResolvedValue(true);
    const appWindow = { label: 'main', show: mocks.show, isVisible } as never;
    mocks.takeStartupSession.mockResolvedValue({
      ...nativeSnapshot,
      selectedImageId: 'a',
    });

    renderHook(() =>
      useAppStartupLifecycle({
        appWindow,
        isMainWindow: true,
        isProjectorWindow: false,
        loadSettings: mocks.loadSettings,
        openImage: mocks.openImage,
        setError: mocks.setError,
      })
    );

    await waitFor(() => expect(useViewerStore.getState().sessionId).toBe('startup'));
    expect(isVisible).toHaveBeenCalledTimes(1);
    expect(mocks.loadSettings).toHaveBeenCalledTimes(1);
    expect(mocks.takeStartupSession).toHaveBeenCalledTimes(1);
    expect(vi.mocked(restoreMainWindowBounds)).not.toHaveBeenCalled();
    expect(vi.mocked(waitForWindowRestoreBeforeShow)).not.toHaveBeenCalled();
    expect(mocks.show).not.toHaveBeenCalled();
  });
});
