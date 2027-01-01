import { useRef } from 'react';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  useIdleMemoryTrim,
  useMarkedSelectionPersistence,
  usePerformanceCacheConfiguration,
} from './useAppWindowEffects';
import { trimIdleMediaCaches } from '../services/tauriCommands';
import { configureNativeMedia } from '../services/nativeMedia';
import {
  beginMarkedSelectionHydration,
  completeMarkedSelectionHydration,
  isMarkedSelectionHydrated,
  resetMarkedSelectionHydrationForTests,
} from '../services/markedSelectionHydration';
import { getPersistedMarkedPathsForFolder } from '../services/markedSelectionPersistence';
import { useSettingsStore } from '../state/settingsStore';
import { useViewerStore } from '../state/viewerStore';
import { DEFAULT_SETTINGS } from '../types/settings';

vi.mock('../services/tauriCommands', () => ({
  readSettings: vi.fn(),
  writeSettings: vi.fn().mockResolvedValue(undefined),
  writeMarkedSelections: vi.fn().mockResolvedValue(undefined),
  setWebviewMemoryUsageTarget: vi.fn().mockResolvedValue(undefined),
  trimIdleMediaCaches: vi.fn().mockResolvedValue(undefined),
  updateRecentFoldersJumpList: vi.fn().mockResolvedValue([]),
}));

vi.mock('../services/nativeMedia', () => ({
  configureNativeMedia: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn().mockResolvedValue(vi.fn()),
}));

function renderMarkedPersistenceHarness() {
  return renderHook(() => {
    const folderPath = useViewerStore((state) => state.folderPath);
    const markedPaths = useViewerStore((state) => state.markedPaths);
    const isLoaded = useSettingsStore((state) => state.isLoaded);
    const updateSettings = useSettingsStore((state) => state.updateSettings);
    const settingsRef = useRef(useSettingsStore.getState().settings);

    useMarkedSelectionPersistence({
      isMainWindow: true,
      isLoaded,
      folderPath,
      markedPaths,
      settingsRef,
      updateSettings,
    });
  });
}

describe('useMarkedSelectionPersistence (C-5)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    resetMarkedSelectionHydrationForTests();
    useViewerStore.getState().reset();
    useSettingsStore.setState({
      settings: DEFAULT_SETTINGS,
      isLoaded: true,
      loadStatus: 'loaded',
      saveStatus: 'idle',
      saveError: null,
      loadError: null,
    });
  });

  afterEach(() => {
    resetMarkedSelectionHydrationForTests();
    useViewerStore.getState().reset();
    vi.useRealTimers();
  });

  it('defaults hydration state to true and normalizes Windows folder keys', () => {
    expect(isMarkedSelectionHydrated(null)).toBe(true);
    expect(isMarkedSelectionHydrated('C:\\Photos\\Trip')).toBe(true);

    beginMarkedSelectionHydration('C:\\Photos\\Trip');
    expect(isMarkedSelectionHydrated('C:\\Photos\\Trip')).toBe(false);
    expect(isMarkedSelectionHydrated('c:/photos/trip')).toBe(false);

    completeMarkedSelectionHydration('c:/photos/trip');
    expect(isMarkedSelectionHydrated('C:\\Photos\\Trip')).toBe(true);
  });

  it('does not overwrite persisted marks while unhydrated or scanning for >250ms or on unmount', () => {
    const initialPersisted = [
      {
        folderPath: 'c:/album',
        markedPaths: ['c:/album/a.jpg', 'c:/album/b.jpg'],
        updatedAt: 100,
      },
    ];
    useSettingsStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        persistedMarkedFolders: initialPersisted,
      },
    });
    const updateSpy = vi.spyOn(useSettingsStore.getState(), 'updateSettings');

    const { unmount } = renderMarkedPersistenceHarness();

    act(() => {
      beginMarkedSelectionHydration('c:/album');
      useViewerStore.setState({
        folderPath: 'c:/album',
        markedPaths: [],
        isFolderScanning: true,
      });
    });

    act(() => {
      vi.advanceTimersByTime(400);
    });

    expect(updateSpy).not.toHaveBeenCalled();
    expect(useSettingsStore.getState().settings.persistedMarkedFolders).toEqual(initialPersisted);

    // Even if scanning stops before hydration completes (e.g., failed scan), never wipe persisted marks
    act(() => {
      useViewerStore.setState({ isFolderScanning: false });
      vi.advanceTimersByTime(400);
    });

    expect(updateSpy).not.toHaveBeenCalled();
    expect(useSettingsStore.getState().settings.persistedMarkedFolders).toEqual(initialPersisted);

    unmount();
    expect(updateSpy).not.toHaveBeenCalled();
    expect(useSettingsStore.getState().settings.persistedMarkedFolders).toEqual(initialPersisted);
  });

  it('persists marks as soon as hydration completes and folder scanning ends', async () => {
    useSettingsStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        persistedMarkedFolders: [
          {
            folderPath: 'c:/album',
            markedPaths: ['c:/album/a.jpg'],
            updatedAt: 100,
          },
        ],
      },
    });
    const updateSpy = vi.spyOn(useSettingsStore.getState(), 'updateSettings');

    renderMarkedPersistenceHarness();

    act(() => {
      beginMarkedSelectionHydration('c:/album');
      useViewerStore.setState({
        folderPath: 'c:/album',
        markedPaths: ['c:/album/a.jpg', 'c:/album/b.jpg'],
        isFolderScanning: true,
      });
      vi.advanceTimersByTime(400);
    });

    expect(updateSpy).not.toHaveBeenCalled();

    act(() => {
      completeMarkedSelectionHydration('c:/album');
      useViewerStore.setState({ isFolderScanning: false });
    });

    await act(async () => {
      vi.advanceTimersByTime(250);
      await Promise.resolve();
    });

    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(useSettingsStore.getState().settings.persistedMarkedFolders).toEqual([
      expect.objectContaining({
        folderPath: 'c:/album',
        markedPaths: ['c:/album/a.jpg', 'c:/album/b.jpg'],
      }),
    ]);
  });

  it('flushes pending hydrated edits for the previous folder without wiping the new unhydrated folder', async () => {
    const initialPersisted = [
      {
        folderPath: 'c:/next',
        markedPaths: ['c:/next/keep.jpg'],
        updatedAt: 50,
      },
      {
        folderPath: 'c:/prev',
        markedPaths: ['c:/prev/one.jpg'],
        updatedAt: 40,
      },
    ];
    useSettingsStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        persistedMarkedFolders: initialPersisted,
      },
    });
    useViewerStore.setState({
      folderPath: 'c:/prev',
      markedPaths: ['c:/prev/one.jpg'],
      isFolderScanning: false,
    });
    const updateSpy = vi.spyOn(useSettingsStore.getState(), 'updateSettings');

    renderMarkedPersistenceHarness();

    // User adds a mark in c:/prev; 250ms debounce is pending
    act(() => {
      useViewerStore.setState({
        markedPaths: ['c:/prev/one.jpg', 'c:/prev/two.jpg'],
      });
    });

    // Before 250ms expires, user opens c:/next (which is unhydrated and scanning)
    await act(async () => {
      beginMarkedSelectionHydration('c:/next');
      useViewerStore.setState({
        folderPath: 'c:/next',
        markedPaths: [],
        isFolderScanning: true,
      });
      await Promise.resolve();
    });

    // c:/prev's pending hydrated edit was flushed, while c:/next's persisted marks remain untouched
    expect(updateSpy).toHaveBeenCalledTimes(1);
    const persistedAfterSwitch = useSettingsStore.getState().settings.persistedMarkedFolders;
    expect(persistedAfterSwitch).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          folderPath: 'c:/prev',
          markedPaths: ['c:/prev/one.jpg', 'c:/prev/two.jpg'],
        }),
        expect.objectContaining({
          folderPath: 'c:/next',
          markedPaths: ['c:/next/keep.jpg'],
        }),
      ])
    );

    act(() => {
      vi.advanceTimersByTime(400);
    });

    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(useSettingsStore.getState().settings.persistedMarkedFolders).toEqual(
      persistedAfterSwitch
    );
  });

  it('flushes pending hydrated edits when re-hydrating the same folder within <250ms', async () => {
    useSettingsStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        persistedMarkedFolders: [
          {
            folderPath: 'c:/A',
            markedPaths: ['c:/A/1.jpg'],
            updatedAt: 50,
          },
        ],
      },
    });
    useViewerStore.setState({
      folderPath: 'c:/A',
      markedPaths: ['c:/A/1.jpg'],
      isFolderScanning: false,
    });
    const updateSpy = vi.spyOn(useSettingsStore.getState(), 'updateSettings');

    renderMarkedPersistenceHarness();

    // User toggles mark on c:/A/2.jpg; 250ms debounce timer is pending
    act(() => {
      useViewerStore.setState({
        markedPaths: ['c:/A/1.jpg', 'c:/A/2.jpg'],
      });
      vi.advanceTimersByTime(100);
    });
    expect(updateSpy).not.toHaveBeenCalled();

    // Within <250ms, user opens another file in the same folder c:/A -> begins re-hydration
    await act(async () => {
      beginMarkedSelectionHydration('c:/A');
      useViewerStore.setState({
        markedPaths: [],
        isFolderScanning: true,
      });
      await Promise.resolve();
    });

    // Pending hydrated marks must be flushed before re-hydration overwrites markedPaths
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(getPersistedMarkedPathsForFolder(useSettingsStore.getState().settings, 'c:/A')).toEqual([
      'c:/A/1.jpg',
      'c:/A/2.jpg',
    ]);

    // Even if re-hydration scan takes >300ms, the flushed marks are preserved
    act(() => {
      vi.advanceTimersByTime(350);
    });
    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(getPersistedMarkedPathsForFolder(useSettingsStore.getState().settings, 'c:/A')).toEqual([
      'c:/A/1.jpg',
      'c:/A/2.jpg',
    ]);
  });
});

describe('secondary window main_only command gating (BL-032)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('skips configureNativeMedia in secondary windows and calls it in main windows', () => {
    renderHook(() => usePerformanceCacheConfiguration('balanced', false));
    expect(configureNativeMedia).not.toHaveBeenCalled();

    renderHook(() => usePerformanceCacheConfiguration('balanced', true));
    expect(configureNativeMedia).toHaveBeenCalledTimes(1);
  });

  it('skips trimIdleMediaCaches on idle trim in secondary windows and calls it in main windows', () => {
    const secondary = renderHook(() =>
      useIdleMemoryTrim({
        isMainWindow: false,
        isSecondary: true,
        currentImagePath: null,
        viewMode: 'viewer',
      })
    );
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(trimIdleMediaCaches).not.toHaveBeenCalled();
    secondary.unmount();

    const main = renderHook(() =>
      useIdleMemoryTrim({
        isMainWindow: true,
        isSecondary: false,
        currentImagePath: null,
        viewMode: 'viewer',
      })
    );
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(trimIdleMediaCaches).toHaveBeenCalledTimes(1);
    main.unmount();
  });
});
