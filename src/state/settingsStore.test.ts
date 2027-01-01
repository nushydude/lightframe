import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useSettingsStore } from './settingsStore';
import { DEFAULT_SETTINGS } from '../types/settings';

const { readSettingsMock, writeSettingsMock, writeMarkedSelectionsMock } = vi.hoisted(() => ({
  readSettingsMock: vi.fn(),
  writeSettingsMock: vi.fn(),
  writeMarkedSelectionsMock: vi.fn(),
}));

vi.mock('../services/tauriCommands', () => ({
  readSettings: readSettingsMock,
  writeSettings: writeSettingsMock,
  writeMarkedSelections: writeMarkedSelectionsMock,
}));

describe('settingsStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useSettingsStore.setState({
      settings: DEFAULT_SETTINGS,
      isLoaded: false,
      loadStatus: 'idle',
      saveStatus: 'idle',
      saveError: null,
      loadError: null,
    });
  });

  it('serializes overlapping settings writes with merged state snapshots', async () => {
    let releaseFirstWrite!: () => void;
    writeSettingsMock
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseFirstWrite = resolve;
          })
      )
      .mockResolvedValueOnce(undefined);

    const firstUpdate = useSettingsStore.getState().updateSettings({ theme: 'light' });
    const secondUpdate = useSettingsStore
      .getState()
      .updateSettings({ slideshowIntervalSeconds: 9 });

    expect(useSettingsStore.getState().settings.theme).toBe('light');
    expect(useSettingsStore.getState().settings.slideshowIntervalSeconds).toBe(9);
    await vi.waitFor(() => {
      expect(writeSettingsMock).toHaveBeenCalledTimes(1);
    });
    expect(writeSettingsMock).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        theme: 'light',
        slideshowIntervalSeconds: DEFAULT_SETTINGS.slideshowIntervalSeconds,
      })
    );

    releaseFirstWrite();
    await Promise.all([firstUpdate, secondUpdate]);

    expect(writeSettingsMock).toHaveBeenCalledTimes(2);
    expect(writeSettingsMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        theme: 'light',
        slideshowIntervalSeconds: 9,
      })
    );
  });

  it('does not hide saving while an older write completes before a newer one', async () => {
    let releaseFirstWrite!: () => void;
    let releaseSecondWrite!: () => void;
    writeSettingsMock
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseFirstWrite = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseSecondWrite = resolve;
          })
      );

    const firstUpdate = useSettingsStore.getState().updateSettings({ theme: 'light' });
    const secondUpdate = useSettingsStore.getState().updateSettings({ theme: 'system' });
    await vi.waitFor(() => expect(writeSettingsMock).toHaveBeenCalledTimes(1));

    releaseFirstWrite();
    await vi.waitFor(() => expect(writeSettingsMock).toHaveBeenCalledTimes(2));
    expect(useSettingsStore.getState().saveStatus).toBe('saving');

    releaseSecondWrite();
    await Promise.all([firstUpdate, secondUpdate]);
    expect(useSettingsStore.getState().saveStatus).toBe('idle');
  });

  it('retains optimistic settings and exposes a recoverable save error', async () => {
    writeSettingsMock.mockRejectedValueOnce(new Error('disk full'));

    const result = await useSettingsStore.getState().updateSettings({ theme: 'light' });

    expect(result).toBe(false);
    expect(useSettingsStore.getState().settings.theme).toBe('light');
    expect(useSettingsStore.getState().saveStatus).toBe('error');
    expect(useSettingsStore.getState().saveError).toBe('disk full');
  });

  it('continues the queue after a rejection and retries the latest snapshot', async () => {
    writeSettingsMock
      .mockRejectedValueOnce(new Error('temporary failure'))
      .mockResolvedValue(undefined);

    await expect(useSettingsStore.getState().updateSettings({ theme: 'light' })).resolves.toBe(
      false
    );
    await expect(
      useSettingsStore.getState().updateSettings({ slideshowIntervalSeconds: 9 })
    ).resolves.toBe(true);
    expect(writeSettingsMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ theme: 'light', slideshowIntervalSeconds: 9 })
    );

    writeSettingsMock
      .mockRejectedValueOnce(new Error('retry failure'))
      .mockResolvedValueOnce(undefined);
    await expect(useSettingsStore.getState().updateSettings({ theme: 'dark' })).resolves.toBe(
      false
    );
    await expect(useSettingsStore.getState().retrySaveSettings()).resolves.toBe(true);
    expect(writeSettingsMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ theme: 'dark', slideshowIntervalSeconds: 9 })
    );
    expect(useSettingsStore.getState().saveError).toBeNull();
    expect(useSettingsStore.getState().saveStatus).toBe('idle');
  });

  it('keeps defaults usable and exposes load errors', async () => {
    let rejectLoad!: (error: Error) => void;
    readSettingsMock.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectLoad = reject;
        })
    );

    const loadPromise = useSettingsStore.getState().loadSettings();
    expect(useSettingsStore.getState().loadStatus).toBe('loading');

    rejectLoad(new Error('settings file unavailable'));
    await loadPromise;

    expect(useSettingsStore.getState().isLoaded).toBe(true);
    expect(useSettingsStore.getState().loadStatus).toBe('error');
    expect(useSettingsStore.getState().settings).toBe(DEFAULT_SETTINGS);
    expect(useSettingsStore.getState().loadError).toBe('settings file unavailable');

    readSettingsMock.mockResolvedValueOnce({ ...DEFAULT_SETTINGS, theme: 'light' });
    await useSettingsStore.getState().loadSettings();
    expect(useSettingsStore.getState().loadStatus).toBe('loaded');
    expect(useSettingsStore.getState().loadError).toBeNull();
    expect(useSettingsStore.getState().settings.theme).toBe('light');
  });

  it('blocks background writes and retrySaveSettings while loadError is active until loadSettings succeeds', async () => {
    readSettingsMock.mockRejectedValueOnce(new Error('settings.json busy'));

    await useSettingsStore.getState().loadSettings();

    await expect(useSettingsStore.getState().updateSettings({ theme: 'light' })).resolves.toBe(
      false
    );
    expect(writeSettingsMock).not.toHaveBeenCalled();
    expect(useSettingsStore.getState().settings.theme).toBe('light');
    expect(useSettingsStore.getState().loadError).toBe('settings.json busy');
    expect(useSettingsStore.getState().loadStatus).toBe('error');
    expect(useSettingsStore.getState().saveStatus).toBe('idle');
    expect(useSettingsStore.getState().saveError).toBeNull();

    await expect(useSettingsStore.getState().retrySaveSettings()).resolves.toBe(false);
    expect(writeSettingsMock).not.toHaveBeenCalled();
    expect(useSettingsStore.getState().loadError).toBe('settings.json busy');
    expect(useSettingsStore.getState().saveStatus).toBe('idle');
    expect(useSettingsStore.getState().saveError).toBeNull();

    readSettingsMock.mockResolvedValueOnce({ ...DEFAULT_SETTINGS, theme: 'dark' });
    await useSettingsStore.getState().loadSettings();
    expect(useSettingsStore.getState().loadError).toBeNull();
    expect(useSettingsStore.getState().loadStatus).toBe('loaded');

    writeSettingsMock.mockResolvedValueOnce(undefined);
    await expect(
      useSettingsStore.getState().updateSettings({ slideshowIntervalSeconds: 8 })
    ).resolves.toBe(true);
    expect(writeSettingsMock).toHaveBeenCalledTimes(1);
    expect(writeSettingsMock).toHaveBeenCalledWith(
      expect.objectContaining({ theme: 'dark', slideshowIntervalSeconds: 8 })
    );
  });

  it('treats loadError !== null as the authoritative write-block guard and supports explicit reset', async () => {
    useSettingsStore.setState({
      isLoaded: true,
      loadStatus: 'error',
      loadError: 'corrupt settings.json',
    });

    await expect(useSettingsStore.getState().updateSettings({ theme: 'light' })).resolves.toBe(
      false
    );
    expect(writeSettingsMock).not.toHaveBeenCalled();

    // Also block even when loadError was injected directly without loadStatus: 'error'
    useSettingsStore.setState({ loadStatus: 'idle', loadError: 'injected load error' });
    await expect(
      useSettingsStore.getState().updateSettings({ slideshowIntervalSeconds: 12 })
    ).resolves.toBe(false);
    await expect(useSettingsStore.getState().retrySaveSettings()).resolves.toBe(false);
    expect(writeSettingsMock).not.toHaveBeenCalled();

    // Failed explicit reset keeps loadError intact
    writeSettingsMock.mockRejectedValueOnce(new Error('disk readonly'));
    await expect(useSettingsStore.getState().resetSettingsAfterLoadError()).resolves.toBe(false);
    expect(writeSettingsMock).toHaveBeenCalledTimes(1);
    expect(useSettingsStore.getState().loadError).toBe('injected load error');
    expect(useSettingsStore.getState().saveStatus).toBe('error');
    expect(useSettingsStore.getState().saveError).toBe('disk readonly');

    // Successful explicit reset writes in-memory settings and clears loadError
    writeSettingsMock.mockResolvedValueOnce(undefined);
    await expect(useSettingsStore.getState().resetSettingsAfterLoadError()).resolves.toBe(true);
    expect(writeSettingsMock).toHaveBeenCalledTimes(2);
    expect(writeSettingsMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ theme: 'light', slideshowIntervalSeconds: 12 })
    );
    expect(useSettingsStore.getState().loadError).toBeNull();
    expect(useSettingsStore.getState().loadStatus).toBe('loaded');
    expect(useSettingsStore.getState().saveStatus).toBe('idle');
    expect(useSettingsStore.getState().saveError).toBeNull();

    writeSettingsMock.mockResolvedValueOnce(undefined);
    await expect(useSettingsStore.getState().updateSettings({ theme: 'system' })).resolves.toBe(
      true
    );
    expect(writeSettingsMock).toHaveBeenCalledTimes(3);
  });

  it('clears stale saveStatus and saveError when loadSettings succeeds after a failed reset', async () => {
    useSettingsStore.setState({
      isLoaded: true,
      loadStatus: 'error',
      loadError: 'settings file unavailable',
    });

    writeSettingsMock.mockRejectedValueOnce(new Error('disk readonly'));
    await expect(useSettingsStore.getState().resetSettingsAfterLoadError()).resolves.toBe(false);
    expect(useSettingsStore.getState().saveStatus).toBe('error');
    expect(useSettingsStore.getState().saveError).toBe('disk readonly');

    readSettingsMock.mockResolvedValueOnce({ ...DEFAULT_SETTINGS, theme: 'light' });
    await useSettingsStore.getState().loadSettings();

    expect(useSettingsStore.getState().loadStatus).toBe('loaded');
    expect(useSettingsStore.getState().loadError).toBeNull();
    expect(useSettingsStore.getState().saveStatus).toBe('idle');
    expect(useSettingsStore.getState().saveError).toBeNull();
    expect(useSettingsStore.getState().settings.theme).toBe('light');
  });

  it('coalesces multiple queued writes while an IPC write is in flight into a single trailing write', async () => {
    let releaseFirstWrite!: () => void;
    writeSettingsMock
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseFirstWrite = resolve;
          })
      )
      .mockResolvedValueOnce(undefined);

    const p1 = useSettingsStore.getState().updateSettings({ windowWidth: 1000 });
    await vi.waitFor(() => expect(writeSettingsMock).toHaveBeenCalledTimes(1));

    const p2 = useSettingsStore.getState().updateSettings({ windowWidth: 1100 });
    const p3 = useSettingsStore.getState().updateSettings({ windowWidth: 1200 });
    const p4 = useSettingsStore.getState().updateSettings({ windowWidth: 1300, theme: 'light' });

    releaseFirstWrite();
    await expect(Promise.all([p1, p2, p3, p4])).resolves.toEqual([true, true, true, true]);

    expect(writeSettingsMock).toHaveBeenCalledTimes(2);
    expect(writeSettingsMock).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ windowWidth: 1300, theme: 'light' })
    );
    expect(useSettingsStore.getState().saveStatus).toBe('idle');
  });

  it('routes marked-folder updates to writeMarkedSelections without rewriting settings.json', async () => {
    writeMarkedSelectionsMock.mockResolvedValueOnce(undefined);
    writeSettingsMock.mockResolvedValueOnce(undefined);

    const folders = [{ folderPath: 'C:/Photos', markedPaths: ['C:/Photos/a.jpg'], updatedAt: 10 }];
    await expect(
      useSettingsStore.getState().updateSettings({ persistedMarkedFolders: folders })
    ).resolves.toBe(true);

    expect(writeMarkedSelectionsMock).toHaveBeenCalledTimes(1);
    expect(writeMarkedSelectionsMock).toHaveBeenCalledWith(folders);
    expect(writeSettingsMock).not.toHaveBeenCalled();

    await expect(useSettingsStore.getState().updateSettings({ theme: 'light' })).resolves.toBe(
      true
    );
    expect(writeSettingsMock).toHaveBeenCalledTimes(1);
    expect(writeMarkedSelectionsMock).toHaveBeenCalledTimes(1);
  });

  it('retains markedSelectionsDirty when marked write #1 resolves before coalesced write #2 rejects', async () => {
    let releaseFirstMarked!: () => void;
    writeMarkedSelectionsMock
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            releaseFirstMarked = resolve;
          })
      )
      .mockRejectedValueOnce(new Error('marked disk error'))
      .mockResolvedValueOnce(undefined);

    const folders1 = [{ folderPath: 'C:/Photos', markedPaths: ['C:/Photos/a.jpg'], updatedAt: 10 }];
    const folders2 = [
      {
        folderPath: 'C:/Photos',
        markedPaths: ['C:/Photos/a.jpg', 'C:/Photos/b.jpg'],
        updatedAt: 20,
      },
    ];

    const first = useSettingsStore.getState().updateSettings({ persistedMarkedFolders: folders1 });
    await vi.waitFor(() => expect(writeMarkedSelectionsMock).toHaveBeenCalledTimes(1));

    const second = useSettingsStore.getState().updateSettings({ persistedMarkedFolders: folders2 });
    releaseFirstMarked();

    await expect(first).resolves.toBe(true);
    await expect(second).resolves.toBe(false);
    expect(useSettingsStore.getState().saveStatus).toBe('error');
    expect(useSettingsStore.getState().saveError).toBe('marked disk error');

    await expect(useSettingsStore.getState().retrySaveSettings()).resolves.toBe(true);
    expect(writeMarkedSelectionsMock).toHaveBeenCalledTimes(3);
    expect(writeMarkedSelectionsMock).toHaveBeenLastCalledWith(folders2);
    expect(useSettingsStore.getState().saveStatus).toBe('idle');
    expect(useSettingsStore.getState().saveError).toBeNull();
  });

  it('preserves active saveError across independent core and marked-selections stores', async () => {
    // 1) Core write fails, then marked write succeeds -> core error must remain active.
    writeSettingsMock.mockRejectedValueOnce(new Error('settings.json locked'));
    writeMarkedSelectionsMock.mockResolvedValueOnce(undefined);

    await expect(useSettingsStore.getState().updateSettings({ theme: 'light' })).resolves.toBe(
      false
    );
    expect(useSettingsStore.getState().saveStatus).toBe('error');
    expect(useSettingsStore.getState().saveError).toBe('settings.json locked');

    const folders = [{ folderPath: 'C:/Photos', markedPaths: ['C:/Photos/a.jpg'], updatedAt: 10 }];
    await expect(
      useSettingsStore.getState().updateSettings({ persistedMarkedFolders: folders })
    ).resolves.toBe(true);
    expect(useSettingsStore.getState().saveStatus).toBe('error');
    expect(useSettingsStore.getState().saveError).toBe('settings.json locked');

    // Retrying core clears the error.
    writeSettingsMock.mockResolvedValueOnce(undefined);
    await expect(useSettingsStore.getState().retrySaveSettings()).resolves.toBe(true);
    expect(useSettingsStore.getState().saveStatus).toBe('idle');
    expect(useSettingsStore.getState().saveError).toBeNull();

    // 2) Vice versa: marked write fails, then core write succeeds -> marked error remains active.
    writeMarkedSelectionsMock.mockRejectedValueOnce(new Error('marked-selections locked'));
    writeSettingsMock.mockResolvedValueOnce(undefined);

    await expect(
      useSettingsStore.getState().updateSettings({ persistedMarkedFolders: [] })
    ).resolves.toBe(false);
    expect(useSettingsStore.getState().saveStatus).toBe('error');
    expect(useSettingsStore.getState().saveError).toBe('marked-selections locked');

    await expect(useSettingsStore.getState().updateSettings({ theme: 'dark' })).resolves.toBe(true);
    expect(useSettingsStore.getState().saveStatus).toBe('error');
    expect(useSettingsStore.getState().saveError).toBe('marked-selections locked');

    writeMarkedSelectionsMock.mockResolvedValueOnce(undefined);
    await expect(useSettingsStore.getState().retrySaveSettings()).resolves.toBe(true);
    expect(useSettingsStore.getState().saveStatus).toBe('idle');
    expect(useSettingsStore.getState().saveError).toBeNull();
  });
});
