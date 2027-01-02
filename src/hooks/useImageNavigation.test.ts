import { useRef } from 'react';
import { renderHook, act, waitFor } from '@testing-library/react';
import {
  beginSessionIngress,
  installOpenedSession,
  useImageNavigation,
} from './useImageNavigation';
import { useMarkedSelectionPersistence } from './useAppWindowEffects';
import {
  isMarkedSelectionHydrated,
  resetMarkedSelectionHydrationForTests,
} from '../services/markedSelectionHydration';
import { useViewerStore } from '../state/viewerStore';
import { useSettingsStore } from '../state/settingsStore';
import { DEFAULT_SETTINGS } from '../types/settings';
import { vi, describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  getParentFolder,
  listenToFolderWatcherChanges,
  moveToTrash,
  readCurationMetadataForPaths,
  readFolderIndex,
  refreshFolderIndex,
  scanFolder,
  type FolderWatcherPayload,
} from '../services/tauriCommands';
import { applyFolderDeltaSession } from '../services/folderSession';
import { deleteCurrentImage } from '../services/viewerActions';
import { invalidateThumbnail } from '../services/thumbnailCache';
import { invalidateImageAsset } from '../services/imageAssetCache';
import { mainWindowTitle } from '../services/windowTitle';
import { confirm, open } from '@tauri-apps/plugin-dialog';
import { SUPPORTED_IMAGE_EXTENSIONS } from '../services/supportedImageExtensions';

const mockSetTitle = vi.fn().mockResolvedValue(undefined);

// Mock the services and Tauri APIs
vi.mock('../services/tauriCommands', () => ({
  scanFolder: vi.fn(),
  readFolderIndex: vi.fn(),
  readCurationMetadataForPaths: vi.fn().mockResolvedValue({}),
  refreshFolderIndex: vi.fn(),
  writeSettings: vi.fn().mockResolvedValue(undefined),
  writeMarkedSelections: vi.fn().mockResolvedValue(undefined),
  watchFolder: vi.fn().mockResolvedValue(undefined),
  unwatchFolder: vi.fn().mockResolvedValue(undefined),
  listenToFolderWatcherChanges: vi.fn().mockResolvedValue(vi.fn()),
  moveToTrash: vi.fn(),
  getParentFolder: vi.fn(),
}));

// Backend snapshots replace path scanning as the initial authority phase. These
// adapters preserve the existing staged-refresh regression fixtures below.
vi.mock(import('../services/folderSession'), async (original) => {
  const actual = await original();
  const commands = await import('../services/tauriCommands');
  const dialog = await import('@tauri-apps/plugin-dialog');
  return {
    ...actual,
    closeFolderSession: vi.fn().mockResolvedValue(undefined),
    applyFolderDeltaSession: vi.fn(async (sessionId: string) => {
      const folderPath = sessionId.replace(/^session-/, '');
      const images = (await commands.refreshFolderIndex(folderPath)) ?? [];
      return {
        sessionId,
        folderPath,
        images,
        needsRefresh: false,
      };
    }),
    openFolderSession: vi.fn(async (path?: string) => {
      const folderPath = path ?? (await dialog.open({ directory: true, multiple: false }));
      if (!folderPath || typeof folderPath !== 'string') return null;
      const cached = (await commands.readFolderIndex(folderPath)) ?? [];
      const images = cached.length ? cached : await commands.refreshFolderIndex(folderPath);
      return {
        sessionId: `session-${folderPath}`,
        folderPath,
        images: images ?? [],
        needsRefresh: cached.length > 0,
      };
    }),
    openFileSession: vi.fn(async (path?: string) => {
      const filePath =
        path ??
        (await dialog.open({
          multiple: false,
          filters: [{ name: 'Images', extensions: [...SUPPORTED_IMAGE_EXTENSIONS] }],
        }));
      if (!filePath || typeof filePath !== 'string') return null;
      const folderPath = commands.getParentFolder(filePath);
      return {
        sessionId: `session-${folderPath}`,
        folderPath,
        needsRefresh: true,
        selectedImageId: 'selected',
        images: [
          {
            image_id: 'selected',
            session_id: `session-${folderPath}`,
            path: filePath,
            file_name: filePath.split('/').pop() ?? '',
            extension: 'jpg',
            size_bytes: 0,
            modified_at: null,
          },
        ],
      };
    }),
  };
});

vi.mock('@tauri-apps/plugin-dialog', () => ({
  open: vi.fn(),
  confirm: vi.fn(),
}));

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: vi.fn(() => ({
    label: 'main',
    setTitle: mockSetTitle,
  })),
}));

vi.mock('../services/thumbnailCache', () => ({
  invalidateThumbnail: vi.fn(),
}));

vi.mock('../services/imageAssetCache', () => ({
  invalidateImageAsset: vi.fn(),
}));

// Mock audio for playBoundaryBeep
const mockAudioContext = {
  state: 'running',
  close: vi.fn().mockResolvedValue(undefined),
  resume: vi.fn().mockResolvedValue(undefined),
  createOscillator: vi.fn(() => ({
    type: '',
    frequency: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
    connect: vi.fn(),
    addEventListener: vi.fn(),
    start: vi.fn(),
    stop: vi.fn(),
  })),
  createGain: vi.fn(() => ({
    gain: { setValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() },
    connect: vi.fn(),
  })),
  currentTime: 0,
  destination: {},
};
(window as any).AudioContext = vi.fn(() => mockAudioContext);

describe('useImageNavigation', () => {
  beforeEach(() => {
    resetMarkedSelectionHydrationForTests();
    useViewerStore.getState().reset();
    useSettingsStore.setState({
      settings: {
        ...useSettingsStore.getState().settings,
        sortOrder: 'name',
        sortDirection: 'ascending',
      },
    });
    vi.clearAllMocks();
    vi.mocked(moveToTrash).mockResolvedValue(undefined);
    vi.mocked(confirm).mockResolvedValue(true);
    mockSetTitle.mockResolvedValue(undefined);
    (listenToFolderWatcherChanges as any).mockResolvedValue(vi.fn());
  });

  afterEach(() => {
    resetMarkedSelectionHydrationForTests();
    vi.useRealTimers();
  });

  it('should open an image and scan the folder', async () => {
    const mockImages = [
      {
        path: 'c:/test/img1.jpg',
        file_name: 'img1.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
      {
        path: 'c:/test/img2.jpg',
        file_name: 'img2.jpg',
        extension: 'jpg',
        size_bytes: 200,
        modified_at: '2000',
      },
    ];
    (getParentFolder as any).mockReturnValue('c:/test');
    (scanFolder as any).mockResolvedValue(mockImages);

    const { result } = renderHook(() => useImageNavigation());

    await act(async () => {
      await result.current.openImage('c:/test/img1.jpg');
    });

    expect(getParentFolder).toHaveBeenCalledWith('c:/test/img1.jpg');
    expect(scanFolder).toHaveBeenCalledWith('c:/test');
    expect(useViewerStore.getState().images).toEqual(mockImages);
    expect(useViewerStore.getState().currentIndex).toBe(0);
    expect(useViewerStore.getState().currentImagePath).toBe('c:/test/img1.jpg');
  });

  it('keeps open callbacks stable across settings persistence updates', () => {
    const { result } = renderHook(() => useImageNavigation());
    const initialOpenImage = result.current.openImage;
    const initialOpenImageForStartup = result.current.openImageForStartup;
    const initialOpenFolder = result.current.openFolder;

    act(() => {
      useSettingsStore.setState((state) => ({
        settings: {
          ...state.settings,
          persistedMarkedFolders: [
            {
              folderPath: 'c:/test',
              markedPaths: ['c:/test/img1.jpg'],
              updatedAt: 1,
            },
          ],
        },
      }));
    });

    expect(result.current.openImage).toBe(initialOpenImage);
    expect(result.current.openImageForStartup).toBe(initialOpenImageForStartup);
    expect(result.current.openFolder).toBe(initialOpenFolder);

    act(() => {
      useSettingsStore.setState((state) => ({
        settings: {
          ...state.settings,
          sortOrder: 'date',
        },
      }));
    });

    expect(result.current.openImage).toBe(initialOpenImage);
    expect(result.current.openImageForStartup).toBe(initialOpenImageForStartup);
    expect(result.current.openFolder).toBe(initialOpenFolder);
  });

  it('offers every supported image extension in the file picker', async () => {
    vi.mocked(open).mockResolvedValue(null);
    const { result } = renderHook(() => useImageNavigation());

    await act(async () => result.current.openFilePicker());

    expect(open).toHaveBeenCalledWith({
      multiple: false,
      filters: [{ name: 'Images', extensions: [...SUPPORTED_IMAGE_EXTENSIONS] }],
    });
    expect(SUPPORTED_IMAGE_EXTENSIONS).toEqual(
      expect.arrayContaining(['dng', 'cr3', 'nef', 'arw'])
    );
  });

  it('returns to viewer mode when opening an image from grid mode', async () => {
    const mockImages = [
      {
        path: 'c:/test/img1.jpg',
        file_name: 'img1.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
    ];
    (getParentFolder as any).mockReturnValue('c:/test');
    (scanFolder as any).mockResolvedValue(mockImages);

    act(() => {
      useViewerStore.getState().setViewMode('grid');
    });

    const { result } = renderHook(() => useImageNavigation());

    await act(async () => {
      await result.current.openImage('c:/test/img1.jpg');
    });

    expect(useViewerStore.getState().viewMode).toBe('viewer');
    expect(useViewerStore.getState().currentImagePath).toBe('c:/test/img1.jpg');
  });

  it('should resolve startup image open before folder scan finishes', async () => {
    const deferredImages = [
      {
        path: 'c:/test/img1.jpg',
        file_name: 'img1.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
    ];
    (getParentFolder as any).mockReturnValue('c:/test');

    let resolveScan: ((images: typeof deferredImages) => void) | undefined;
    (scanFolder as any).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveScan = resolve;
        })
    );

    const { result } = renderHook(() => useImageNavigation());

    await act(async () => {
      await result.current.openImageForStartup('c:/test/img1.jpg');
    });

    expect(useViewerStore.getState().currentImagePath).toBe('c:/test/img1.jpg');
    expect(useViewerStore.getState().isFolderScanning).toBe(true);

    resolveScan?.(deferredImages);

    await waitFor(() => {
      expect(useViewerStore.getState().isFolderScanning).toBe(false);
      expect(useViewerStore.getState().images).toEqual(deferredImages);
    });
  });

  it('startup open honors current default zoom mode', async () => {
    const deferredImages = [
      {
        path: 'c:/test/img1.jpg',
        file_name: 'img1.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
    ];
    (getParentFolder as any).mockReturnValue('c:/test');

    let resolveScan: ((images: typeof deferredImages) => void) | undefined;
    (scanFolder as any).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveScan = resolve;
        })
    );

    act(() => {
      useViewerStore.getState().setDefaultZoomMode('actual');
    });

    const { result } = renderHook(() => useImageNavigation());

    await act(async () => {
      await result.current.openImageForStartup('c:/test/img1.jpg');
    });

    expect(useViewerStore.getState().zoomMode).toBe('actual');

    resolveScan?.(deferredImages);
    await waitFor(() => {
      expect(useViewerStore.getState().isFolderScanning).toBe(false);
    });
  });

  it('returns to viewer mode when opening a folder from grid mode', async () => {
    const mockImages = [
      {
        path: 'c:/test/img1.jpg',
        file_name: 'img1.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
    ];
    (readFolderIndex as any).mockResolvedValue([]);
    (refreshFolderIndex as any).mockResolvedValue(mockImages);

    act(() => {
      useViewerStore.getState().setViewMode('grid');
    });

    const { result } = renderHook(() => useImageNavigation());

    await act(async () => {
      await result.current.openFolder('c:/test');
    });

    expect(useViewerStore.getState().viewMode).toBe('viewer');
    expect(useViewerStore.getState().currentImagePath).toBe('c:/test/img1.jpg');
    expect(refreshFolderIndex).toHaveBeenCalledWith('c:/test');
  });

  it('starts a folder open at its first image instead of preserving the old selection', async () => {
    const folderImages = ['a', 'b', 'c'].map((name) => ({
      path: `c:/test/${name}.jpg`,
      file_name: `${name}.jpg`,
      extension: 'jpg',
      size_bytes: 100,
      modified_at: `${name.charCodeAt(0)}`,
    }));
    useViewerStore.getState().setImages(folderImages);
    useViewerStore.getState().setCurrentIndex(2);
    vi.mocked(readFolderIndex).mockResolvedValue([]);
    vi.mocked(refreshFolderIndex).mockResolvedValue(folderImages);

    const { result } = renderHook(() => useImageNavigation());
    await act(async () => {
      await result.current.openFolder('c:/test');
    });

    expect(useViewerStore.getState().currentIndex).toBe(0);
    expect(useViewerStore.getState().currentImagePath).toBe('c:/test/a.jpg');
  });

  it('keeps a newly opened random folder order stable and selects its first image', async () => {
    const folderImages = [
      {
        path: 'c:/random/a.jpg',
        file_name: 'a.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
      {
        path: 'c:/random/b.jpg',
        file_name: 'b.jpg',
        extension: 'jpg',
        size_bytes: 200,
        modified_at: '2000',
      },
      {
        path: 'c:/random/c.jpg',
        file_name: 'c.jpg',
        extension: 'jpg',
        size_bytes: 300,
        modified_at: '3000',
      },
    ];
    useSettingsStore.setState({
      settings: {
        ...useSettingsStore.getState().settings,
        sortOrder: 'random',
      },
    });
    (readFolderIndex as any).mockResolvedValue(folderImages);
    (refreshFolderIndex as any).mockResolvedValue(folderImages);
    const randomSpy = vi.spyOn(Math, 'random').mockReturnValue(0);

    try {
      const { result } = renderHook(() => useImageNavigation());

      await act(async () => {
        await result.current.openFolder('c:/random');
      });

      await waitFor(() => {
        expect(useViewerStore.getState().isFolderScanning).toBe(false);
      });
      expect(useViewerStore.getState().images.map((image) => image.file_name)).toEqual([
        'b.jpg',
        'c.jpg',
        'a.jpg',
      ]);
      expect(useViewerStore.getState().currentIndex).toBe(0);
      expect(useViewerStore.getState().currentImagePath).toBe('c:/random/b.jpg');
    } finally {
      randomSpy.mockRestore();
    }
  });

  it('updates the title when opening an empty folder', async () => {
    act(() => {
      useViewerStore.getState().setFolderPath('c:/old');
      useViewerStore.getState().setImages([
        {
          path: 'c:/old/keep.jpg',
          file_name: 'keep.jpg',
          extension: 'jpg',
          size_bytes: 100,
          modified_at: '1000',
        },
      ]);
      useViewerStore.getState().setCurrentIndex(0);
      useViewerStore.getState().setMarkedPaths(['c:/old/keep.jpg']);
    });
    (readFolderIndex as any).mockResolvedValue([]);
    (refreshFolderIndex as any).mockResolvedValue([]);

    const { result } = renderHook(() => useImageNavigation());

    await act(async () => {
      await result.current.openFolder('c:/test');
    });

    expect(mockSetTitle).toHaveBeenCalledWith(mainWindowTitle('[Folder] test'));
    expect(useViewerStore.getState()).toMatchObject({
      folderPath: 'c:/test',
      images: [],
      allImages: [],
      currentImagePath: null,
      currentIndex: -1,
      markedPaths: [],
    });
    expect(useViewerStore.getState().errorMessage).toContain('No supported images');
  });

  it('does not switch folderPath until a new folder load applies its marks', async () => {
    useViewerStore.setState({
      folderPath: 'c:/old',
      markedPaths: ['c:/old/keep.jpg'],
    });
    useSettingsStore.setState({
      settings: {
        ...useSettingsStore.getState().settings,
        persistedMarkedFolders: [
          {
            folderPath: 'c:/new',
            markedPaths: ['c:/new/fresh.jpg'],
            updatedAt: 1,
          },
        ],
      },
    });

    let resolveRefresh: ((images: Array<Record<string, unknown>>) => void) | undefined;
    (readFolderIndex as any).mockResolvedValue([]);
    (refreshFolderIndex as any).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve;
        })
    );

    const { result } = renderHook(() => useImageNavigation());

    let openPromise: Promise<void> | undefined;
    act(() => {
      openPromise = result.current.openFolder('c:/new');
    });

    await waitFor(() => {
      expect(useViewerStore.getState().isFolderScanning).toBe(true);
    });
    expect(useViewerStore.getState().folderPath).toBe('c:/old');
    expect(useViewerStore.getState().markedPaths).toEqual(['c:/old/keep.jpg']);

    await act(async () => {
      resolveRefresh?.([
        {
          path: 'c:/new/fresh.jpg',
          file_name: 'fresh.jpg',
          extension: 'jpg',
          size_bytes: 100,
          modified_at: '1000',
        },
      ]);

      await openPromise;
    });

    await waitFor(() => {
      expect(useViewerStore.getState().folderPath).toBe('c:/new');
    });
    expect(useViewerStore.getState().markedPaths).toEqual(['c:/new/fresh.jpg']);
  });

  it('applies recent-folder preset filters against the newly opened folder', async () => {
    act(() => {
      useViewerStore.getState().setImages([
        {
          path: 'c:/old/a.jpg',
          file_name: 'a.jpg',
          extension: 'jpg',
          size_bytes: 100,
          modified_at: '1000',
        },
      ]);
      useViewerStore.getState().setCurrentIndex(0);
      useViewerStore.getState().syncFavoriteFilter({
        'c:/next/two.jpg': { favorite: true, rating: 5, updated_at: 10 },
      });
    });

    const nextFolderImages = [
      {
        path: 'c:/next/one.jpg',
        file_name: 'one.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
      {
        path: 'c:/next/two.jpg',
        file_name: 'two.jpg',
        extension: 'jpg',
        size_bytes: 200,
        modified_at: '2000',
      },
    ];
    (readFolderIndex as any).mockResolvedValue([]);
    (refreshFolderIndex as any).mockResolvedValue(nextFolderImages);

    const { result } = renderHook(() => useImageNavigation());

    await act(async () => {
      await result.current.openFolder('c:/next', { curationFilter: 'rated5' });
    });

    expect(useViewerStore.getState().curationFilter).toBe('rated5');
    expect(useViewerStore.getState().images.map((image) => image.path)).toEqual([
      'c:/next/two.jpg',
    ]);
    expect(useViewerStore.getState().currentImagePath).toBe('c:/next/two.jpg');
  });

  it('shows cached folder entries before verified refresh finishes', async () => {
    const cachedImages = [
      {
        path: 'c:/test/a.jpg',
        file_name: 'a.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
      {
        path: 'c:/test/b.jpg',
        file_name: 'b.jpg',
        extension: 'jpg',
        size_bytes: 200,
        modified_at: '2000',
      },
    ];
    const verifiedImages = [
      {
        path: 'c:/test/c.jpg',
        file_name: 'c.jpg',
        extension: 'jpg',
        size_bytes: 150,
        modified_at: '3000',
      },
      {
        path: 'c:/test/b.jpg',
        file_name: 'b.jpg',
        extension: 'jpg',
        size_bytes: 200,
        modified_at: '2000',
      },
    ];
    let resolveRefresh: ((images: typeof verifiedImages) => void) | undefined;
    (readFolderIndex as any).mockResolvedValue(cachedImages);
    (refreshFolderIndex as any).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve;
        })
    );

    const { result } = renderHook(() => useImageNavigation());

    await act(async () => {
      await result.current.openFolder('c:/test');
    });

    expect(useViewerStore.getState().images).toEqual(cachedImages);
    expect(useViewerStore.getState().currentImagePath).toBe('c:/test/a.jpg');
    expect(useViewerStore.getState().isFolderScanning).toBe(true);

    act(() => {
      useViewerStore.getState().setCurrentIndex(1);
    });

    resolveRefresh?.(verifiedImages);

    await waitFor(() => {
      expect(useViewerStore.getState().isFolderScanning).toBe(false);
      expect(useViewerStore.getState().images).toEqual([verifiedImages[1], verifiedImages[0]]);
      expect(useViewerStore.getState().currentImagePath).toBe('c:/test/b.jpg');
    });
  });

  it('should navigate next and previous', async () => {
    const mockImages = [
      {
        path: 'c:/test/img1.jpg',
        file_name: 'img1.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
      {
        path: 'c:/test/img2.jpg',
        file_name: 'img2.jpg',
        extension: 'jpg',
        size_bytes: 200,
        modified_at: '2000',
      },
    ];

    act(() => {
      useViewerStore.getState().setImages(mockImages);
      useViewerStore.getState().setCurrentIndex(0);
    });

    const { result } = renderHook(() => useImageNavigation());

    act(() => {
      result.current.goNext();
    });
    expect(useViewerStore.getState().currentIndex).toBe(1);

    act(() => {
      result.current.goPrev();
    });
    expect(useViewerStore.getState().currentIndex).toBe(0);
  });

  it('should play beep when reaching boundary', async () => {
    const mockImages = [
      {
        path: 'c:/test/img1.jpg',
        file_name: 'img1.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
      {
        path: 'c:/test/img2.jpg',
        file_name: 'img2.jpg',
        extension: 'jpg',
        size_bytes: 200,
        modified_at: '2000',
      },
    ];

    act(() => {
      useViewerStore.getState().setImages(mockImages);
      useViewerStore.getState().setCurrentIndex(1);
    });

    const { result } = renderHook(() => useImageNavigation());

    act(() => {
      result.current.goNext(false); // No loop
    });

    // Verify audio context was created (beep played)
    expect(window.AudioContext).toHaveBeenCalled();
  });

  it('should sort images when sort order changes', async () => {
    const mockImages = [
      {
        path: 'img1.jpg',
        file_name: 'img1.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
      {
        path: 'img2.jpg',
        file_name: 'img2.jpg',
        extension: 'jpg',
        size_bytes: 200,
        modified_at: '2000',
      },
    ];

    act(() => {
      useViewerStore.getState().setImages(mockImages);
      useViewerStore.getState().setCurrentIndex(0);
    });

    renderHook(() => useImageNavigation());

    act(() => {
      useSettingsStore.setState({
        settings: {
          ...useSettingsStore.getState().settings,
          sortOrder: 'size',
          sortDirection: 'descending',
        },
      });
    });

    // Wait for useEffect to run
    await waitFor(() => {
      expect(useViewerStore.getState().images[0].file_name).toBe('img2.jpg'); // Largest first
    });
  });

  it('sorts back to name order and preserves the selected path and new index', async () => {
    const mockImages = [
      {
        path: 'c:/photos/a-small.jpg',
        file_name: 'a-small.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
      {
        path: 'c:/photos/b-large.jpg',
        file_name: 'b-large.jpg',
        extension: 'jpg',
        size_bytes: 200,
        modified_at: '2000',
      },
    ];

    act(() => {
      useViewerStore.getState().setImages(mockImages);
      useViewerStore.getState().setCurrentIndex(0);
    });

    renderHook(() => useImageNavigation());

    act(() => {
      useSettingsStore.setState({
        settings: {
          ...useSettingsStore.getState().settings,
          sortOrder: 'size',
          sortDirection: 'descending',
        },
      });
    });

    await waitFor(() => {
      expect(useViewerStore.getState().images.map((image) => image.file_name)).toEqual([
        'b-large.jpg',
        'a-small.jpg',
      ]);
      expect(useViewerStore.getState().currentImagePath).toBe('c:/photos/a-small.jpg');
      expect(useViewerStore.getState().currentIndex).toBe(1);
    });

    act(() => {
      useSettingsStore.setState({
        settings: {
          ...useSettingsStore.getState().settings,
          sortOrder: 'name',
          sortDirection: 'ascending',
        },
      });
    });

    await waitFor(() => {
      expect(useViewerStore.getState().images.map((image) => image.file_name)).toEqual([
        'a-small.jpg',
        'b-large.jpg',
      ]);
      expect(useViewerStore.getState().currentImagePath).toBe('c:/photos/a-small.jpg');
      expect(useViewerStore.getState().currentIndex).toBe(0);
    });
  });

  it('refresh keeps current image when it still exists', async () => {
    const initialImages = [
      {
        path: 'c:/test/a.jpg',
        file_name: 'a.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
      {
        path: 'c:/test/b.jpg',
        file_name: 'b.jpg',
        extension: 'jpg',
        size_bytes: 200,
        modified_at: '2000',
      },
    ];

    act(() => {
      useViewerStore.getState().setFolderPath('c:/test');
      useViewerStore.getState().setImages(initialImages);
      useViewerStore.getState().setCurrentIndex(1);
    });

    (refreshFolderIndex as any).mockResolvedValue([
      {
        path: 'c:/test/c.jpg',
        file_name: 'c.jpg',
        extension: 'jpg',
        size_bytes: 150,
        modified_at: '3000',
      },
      {
        path: 'c:/test/b.jpg',
        file_name: 'b.jpg',
        extension: 'jpg',
        size_bytes: 200,
        modified_at: '2000',
      },
    ]);

    const { result } = renderHook(() => useImageNavigation());

    await act(async () => {
      await result.current.refreshFolder();
    });

    expect(useViewerStore.getState().currentImagePath).toBe('c:/test/b.jpg');
  });

  it('refresh selects nearest valid index when current image is removed', async () => {
    const initialImages = [
      {
        path: 'c:/test/a.jpg',
        file_name: 'a.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
      {
        path: 'c:/test/b.jpg',
        file_name: 'b.jpg',
        extension: 'jpg',
        size_bytes: 200,
        modified_at: '2000',
      },
      {
        path: 'c:/test/c.jpg',
        file_name: 'c.jpg',
        extension: 'jpg',
        size_bytes: 300,
        modified_at: '3000',
      },
    ];

    act(() => {
      useViewerStore.getState().setFolderPath('c:/test');
      useViewerStore.getState().setImages(initialImages);
      useViewerStore.getState().setCurrentIndex(2);
    });

    (refreshFolderIndex as any).mockResolvedValue([
      {
        path: 'c:/test/a.jpg',
        file_name: 'a.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
      {
        path: 'c:/test/b.jpg',
        file_name: 'b.jpg',
        extension: 'jpg',
        size_bytes: 200,
        modified_at: '2000',
      },
    ]);

    const { result } = renderHook(() => useImageNavigation());

    await act(async () => {
      await result.current.refreshFolder();
    });

    expect(useViewerStore.getState().currentIndex).toBe(1);
    expect(useViewerStore.getState().currentImagePath).toBe('c:/test/b.jpg');
    expect(invalidateThumbnail).toHaveBeenCalledWith('c:/test/c.jpg');
    expect(invalidateImageAsset).toHaveBeenCalledWith('c:/test/c.jpg');
  });

  it('refresh invalidates changed same-path images and reloads the current image', async () => {
    const initialImages = [
      {
        path: 'c:/test/a.jpg',
        file_name: 'a.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
      {
        path: 'c:/test/b.jpg',
        file_name: 'b.jpg',
        extension: 'jpg',
        size_bytes: 200,
        modified_at: '2000',
      },
    ];

    act(() => {
      useViewerStore.getState().setFolderPath('c:/test');
      useViewerStore.getState().setImages(initialImages);
      useViewerStore.getState().setCurrentIndex(0);
    });

    (refreshFolderIndex as any).mockResolvedValue([
      {
        path: 'c:/test/a.jpg',
        file_name: 'a.jpg',
        extension: 'jpg',
        size_bytes: 500,
        modified_at: '5000',
      },
      initialImages[1],
    ]);

    const { result } = renderHook(() => useImageNavigation());

    await act(async () => {
      await result.current.refreshFolder();
    });

    expect(invalidateThumbnail).toHaveBeenCalledWith('c:/test/a.jpg');
    expect(invalidateImageAsset).toHaveBeenCalledWith('c:/test/a.jpg');
    expect(useViewerStore.getState().cacheBuster).not.toBe(0);
    expect(useViewerStore.getState().images[0]).toMatchObject({
      path: 'c:/test/a.jpg',
      size_bytes: 500,
      modified_at: '5000',
    });
  });

  it('refresh handles an empty folder', async () => {
    act(() => {
      useViewerStore.getState().setFolderPath('c:/test');
      useViewerStore.getState().setImages([
        {
          path: 'c:/test/a.jpg',
          file_name: 'a.jpg',
          extension: 'jpg',
          size_bytes: 100,
          modified_at: '1000',
        },
      ]);
      useViewerStore.getState().setCurrentIndex(0);
    });

    (refreshFolderIndex as any).mockResolvedValue([]);

    const { result } = renderHook(() => useImageNavigation());

    await act(async () => {
      await result.current.refreshFolder();
    });

    expect(useViewerStore.getState().images).toEqual([]);
    expect(useViewerStore.getState().currentImagePath).toBeNull();
    expect(useViewerStore.getState().currentIndex).toBe(-1);
    expect(useViewerStore.getState().errorMessage).toContain('No supported images');
  });

  it('refresh applies non-name sort order', async () => {
    act(() => {
      useSettingsStore.setState({
        settings: {
          ...useSettingsStore.getState().settings,
          sortOrder: 'size',
          sortDirection: 'descending',
        },
      });
      useViewerStore.getState().setFolderPath('c:/test');
      useViewerStore.getState().setImages([
        {
          path: 'c:/test/a.jpg',
          file_name: 'a.jpg',
          extension: 'jpg',
          size_bytes: 100,
          modified_at: '1000',
        },
      ]);
      useViewerStore.getState().setCurrentIndex(0);
    });

    (refreshFolderIndex as any).mockResolvedValue([
      {
        path: 'c:/test/a.jpg',
        file_name: 'a.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
      {
        path: 'c:/test/b.jpg',
        file_name: 'b.jpg',
        extension: 'jpg',
        size_bytes: 300,
        modified_at: '2000',
      },
    ]);

    const { result } = renderHook(() => useImageNavigation());

    await act(async () => {
      await result.current.refreshFolder();
    });

    expect(useViewerStore.getState().images.map((img) => img.file_name)).toEqual([
      'b.jpg',
      'a.jpg',
    ]);
  });

  it('refreshes again when watcher changes arrive during a folder scan', async () => {
    const cachedImages = [
      {
        path: 'c:/test/a.jpg',
        file_name: 'a.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
      {
        path: 'c:/test/b.jpg',
        file_name: 'b.jpg',
        extension: 'jpg',
        size_bytes: 200,
        modified_at: '2000',
      },
    ];
    const verifiedImages = cachedImages;
    const refreshedImages = [
      ...cachedImages,
      {
        path: 'c:/test/c.jpg',
        file_name: 'c.jpg',
        extension: 'jpg',
        size_bytes: 300,
        modified_at: '3000',
      },
    ];
    let resolveBackgroundRefresh: ((images: typeof verifiedImages) => void) | undefined;
    let watcherHandler:
      | ((payload: {
          folderPath: string;
          changes: Array<{
            kind: 'added';
            path: string;
            image: (typeof refreshedImages)[number];
          }>;
          requiresFullRefresh: boolean;
        }) => void)
      | undefined;

    (readFolderIndex as any).mockResolvedValue(cachedImages);
    (refreshFolderIndex as any)
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveBackgroundRefresh = resolve;
          })
      )
      .mockResolvedValueOnce(refreshedImages);
    (listenToFolderWatcherChanges as any).mockImplementation((handler: typeof watcherHandler) => {
      watcherHandler = handler;
      return Promise.resolve(vi.fn());
    });

    const { result } = renderHook(() => useImageNavigation());

    await act(async () => {
      await result.current.openFolder('c:/test');
    });

    await waitFor(() => {
      expect(watcherHandler).toBeDefined();
      expect(refreshFolderIndex).toHaveBeenCalledTimes(1);
    });
    expect(useViewerStore.getState().isFolderScanning).toBe(true);

    act(() => {
      watcherHandler?.({
        folderPath: 'c:/test',
        requiresFullRefresh: false,
        changes: [
          {
            kind: 'added',
            path: 'c:/test/c.jpg',
            image: refreshedImages[2],
          },
        ],
      });
    });

    resolveBackgroundRefresh?.(verifiedImages);

    await waitFor(() => {
      expect(refreshFolderIndex).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(useViewerStore.getState().images.map((image) => image.file_name)).toEqual([
        'a.jpg',
        'b.jpg',
        'c.jpg',
      ]);
    });
  });

  it('keeps the watcher-first single delete selection stable', async () => {
    const images = ['a', 'b', 'c', 'd'].map((name) => ({
      path: `c:/test/${name}.jpg`,
      file_name: `${name}.jpg`,
      extension: 'jpg',
      size_bytes: 100,
      modified_at: `${name.charCodeAt(0)}`,
    }));
    let watcherHandler: ((payload: FolderWatcherPayload) => void) | undefined;
    let resolveTrash!: () => void;
    const trash = new Promise<void>((resolve) => {
      resolveTrash = resolve;
    });
    vi.mocked(moveToTrash).mockReturnValue(trash);

    vi.mocked(listenToFolderWatcherChanges).mockImplementation(async (handler) => {
      watcherHandler = handler;
      return () => undefined;
    });
    vi.mocked(readFolderIndex).mockResolvedValue(images);
    vi.mocked(refreshFolderIndex).mockResolvedValue(images);
    useSettingsStore.setState({
      settings: {
        ...useSettingsStore.getState().settings,
        autoRefreshFolder: true,
        sortOrder: 'name',
        sortDirection: 'ascending',
      },
    });

    const { result } = renderHook(() => useImageNavigation());

    await act(async () => {
      await result.current.openFolder('c:/test');
    });
    await waitFor(() => expect(useViewerStore.getState().isFolderScanning).toBe(false));
    act(() => {
      useViewerStore.getState().setCurrentIndex(1);
    });

    await waitFor(() => expect(watcherHandler).toBeDefined());

    const deletePromise = deleteCurrentImage({
      currentImagePath: 'c:/test/b.jpg',
      removeImagesByPaths: useViewerStore.getState().removeImagesByPaths,
    });
    await waitFor(() => expect(moveToTrash).toHaveBeenCalledTimes(1));

    vi.mocked(refreshFolderIndex).mockResolvedValue(
      images.filter((image) => image.path !== 'c:/test/b.jpg')
    );

    act(() => {
      watcherHandler?.({
        folderPath: 'c:/test',
        changes: [{ kind: 'removed', path: 'c:/test/b.jpg', image: null }],
        requiresFullRefresh: false,
      });
    });

    await waitFor(() => {
      expect(useViewerStore.getState().currentImagePath).toBe('c:/test/c.jpg');
    });
    expect(useViewerStore.getState().currentIndex).toBe(1);

    act(() => {
      resolveTrash();
    });
    await act(async () => {
      await deletePromise;
    });

    expect(useViewerStore.getState().images.map((image) => image.path)).toEqual([
      'c:/test/a.jpg',
      'c:/test/c.jpg',
      'c:/test/d.jpg',
    ]);
    expect(useViewerStore.getState().currentImagePath).toBe('c:/test/c.jpg');
    expect(useViewerStore.getState().currentIndex).toBe(1);
    expect(moveToTrash).toHaveBeenCalledTimes(1);
    expect(moveToTrash).toHaveBeenCalledWith('c:/test/b.jpg');
  });

  it('keeps the reconciled selection when refresh resolves during a pending delete', async () => {
    const images = ['a', 'b', 'c', 'd'].map((name) => ({
      path: `c:/test/${name}.jpg`,
      file_name: `${name}.jpg`,
      extension: 'jpg',
      size_bytes: 100,
      modified_at: `${name.charCodeAt(0)}`,
    }));
    const afterDelete = images.filter((image) => image.file_name !== 'a.jpg');
    let watcherHandler: ((payload: FolderWatcherPayload) => void) | undefined;
    let resolveRefresh!: (images: typeof afterDelete) => void;
    let resolveTrash!: () => void;

    vi.mocked(readFolderIndex).mockResolvedValue(images);
    vi.mocked(refreshFolderIndex).mockResolvedValue(images);
    vi.mocked(listenToFolderWatcherChanges).mockImplementation(async (handler) => {
      watcherHandler = handler;
      return () => undefined;
    });

    const { result } = renderHook(() => useImageNavigation());
    await act(async () => {
      await result.current.openFolder('c:/test');
    });
    await waitFor(() => expect(useViewerStore.getState().isFolderScanning).toBe(false));
    await waitFor(() => expect(watcherHandler).toBeDefined());

    act(() => useViewerStore.getState().setCurrentIndex(3));
    vi.mocked(refreshFolderIndex).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve;
        })
    );
    act(() => {
      watcherHandler?.({
        folderPath: 'c:/test',
        changes: [],
        requiresFullRefresh: true,
      });
    });
    await waitFor(() => expect(useViewerStore.getState().isFolderScanning).toBe(true));

    act(() => useViewerStore.getState().setCurrentIndex(0));
    vi.mocked(moveToTrash).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveTrash = resolve;
        })
    );
    const deletePromise = deleteCurrentImage({
      currentImagePath: 'c:/test/a.jpg',
      removeImagesByPaths: useViewerStore.getState().removeImagesByPaths,
    });
    await waitFor(() => expect(moveToTrash).toHaveBeenCalledTimes(1));

    resolveRefresh(afterDelete);

    await waitFor(() => expect(useViewerStore.getState().isFolderScanning).toBe(false));
    expect(useViewerStore.getState().currentImagePath).toBe('c:/test/b.jpg');
    expect(useViewerStore.getState().currentIndex).toBe(0);

    act(() => resolveTrash());
    await act(async () => {
      await deletePromise;
    });
    expect(useViewerStore.getState().currentImagePath).toBe('c:/test/b.jpg');
    expect(useViewerStore.getState().currentIndex).toBe(0);
  });

  it.each(['watcher-first', 'command-first'] as const)(
    'preserves the next visible favorite when deleting a middle image (%s)',
    async (completionOrder) => {
      const images = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((name) => ({
        path: `c:/test/${name}.jpg`,
        file_name: `${name}.jpg`,
        extension: 'jpg',
        size_bytes: 100,
        modified_at: `${name.charCodeAt(0)}`,
      }));
      let watcherHandler: ((payload: FolderWatcherPayload) => void) | undefined;
      let resolveTrash!: () => void;
      const trash = new Promise<void>((resolve) => {
        resolveTrash = resolve;
      });
      vi.mocked(moveToTrash).mockReturnValue(trash);

      vi.mocked(listenToFolderWatcherChanges).mockImplementation(async (handler) => {
        watcherHandler = handler;
        return () => undefined;
      });
      vi.mocked(readFolderIndex).mockResolvedValue(images);
      vi.mocked(refreshFolderIndex).mockResolvedValue(images);
      useSettingsStore.setState({
        settings: {
          ...useSettingsStore.getState().settings,
          autoRefreshFolder: true,
          sortOrder: 'name',
          sortDirection: 'ascending',
        },
      });

      const { result } = renderHook(() => useImageNavigation());

      await act(async () => {
        await result.current.openFolder('c:/test');
      });
      await waitFor(() => expect(useViewerStore.getState().isFolderScanning).toBe(false));
      act(() => {
        useViewerStore.getState().syncFavoriteFilter({
          'c:/test/b.jpg': { favorite: true },
          'c:/test/d.jpg': { favorite: true },
          'c:/test/f.jpg': { favorite: true },
          'c:/test/h.jpg': { favorite: true },
        });
        useViewerStore.getState().setCurationFilter('favorites');
        useViewerStore.getState().setCurrentIndex(1);
      });

      await waitFor(() => expect(watcherHandler).toBeDefined());
      expect(useViewerStore.getState().currentImagePath).toBe('c:/test/d.jpg');

      const deletePromise = deleteCurrentImage({
        currentImagePath: 'c:/test/d.jpg',
        removeImagesByPaths: useViewerStore.getState().removeImagesByPaths,
      });
      await waitFor(() => expect(moveToTrash).toHaveBeenCalledTimes(1));

      if (completionOrder === 'command-first') {
        act(() => resolveTrash());
        await act(async () => {
          await deletePromise;
        });
      }
      expect(useViewerStore.getState().currentImagePath).toBe(
        completionOrder === 'command-first' ? 'c:/test/f.jpg' : 'c:/test/d.jpg'
      );

      vi.mocked(refreshFolderIndex).mockResolvedValue(
        images.filter((image) => image.path !== 'c:/test/d.jpg')
      );

      act(() => {
        watcherHandler?.({
          folderPath: 'c:/test',
          changes: [{ kind: 'removed', path: 'c:/test/d.jpg', image: null }],
          requiresFullRefresh: false,
        });
      });

      await waitFor(() => {
        expect(useViewerStore.getState().images.map((image) => image.path)).toEqual([
          'c:/test/b.jpg',
          'c:/test/f.jpg',
          'c:/test/h.jpg',
        ]);
      });
      expect(useViewerStore.getState().currentImagePath).toBe('c:/test/f.jpg');

      if (completionOrder === 'watcher-first') {
        act(() => resolveTrash());
        await act(async () => {
          await deletePromise;
        });
      }

      expect(useViewerStore.getState().images.map((image) => image.path)).toEqual([
        'c:/test/b.jpg',
        'c:/test/f.jpg',
        'c:/test/h.jpg',
      ]);
      expect(useViewerStore.getState().currentImagePath).toBe('c:/test/f.jpg');
      expect(useViewerStore.getState().currentIndex).toBe(1);
      expect(moveToTrash).toHaveBeenCalledTimes(1);
      expect(moveToTrash).toHaveBeenCalledWith('c:/test/d.jpg');
    }
  );

  it('preserves the previous visible favorite when deleting the last filtered image', async () => {
    const images = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((name) => ({
      path: `c:/test/${name}.jpg`,
      file_name: `${name}.jpg`,
      extension: 'jpg',
      size_bytes: 100,
      modified_at: `${name.charCodeAt(0)}`,
    }));
    let watcherHandler: ((payload: FolderWatcherPayload) => void) | undefined;
    let resolveTrash!: () => void;
    const trash = new Promise<void>((resolve) => {
      resolveTrash = resolve;
    });
    vi.mocked(moveToTrash).mockReturnValue(trash);

    vi.mocked(listenToFolderWatcherChanges).mockImplementation(async (handler) => {
      watcherHandler = handler;
      return () => undefined;
    });
    vi.mocked(readFolderIndex).mockResolvedValue(images);
    vi.mocked(refreshFolderIndex).mockResolvedValue(images);
    useSettingsStore.setState({
      settings: {
        ...useSettingsStore.getState().settings,
        autoRefreshFolder: true,
        sortOrder: 'name',
        sortDirection: 'ascending',
      },
    });

    const { result } = renderHook(() => useImageNavigation());

    await act(async () => {
      await result.current.openFolder('c:/test');
    });
    await waitFor(() => expect(useViewerStore.getState().isFolderScanning).toBe(false));
    act(() => {
      useViewerStore.getState().syncFavoriteFilter({
        'c:/test/b.jpg': { favorite: true },
        'c:/test/d.jpg': { favorite: true },
        'c:/test/f.jpg': { favorite: true },
        'c:/test/h.jpg': { favorite: true },
      });
      useViewerStore.getState().setCurationFilter('favorites');
      useViewerStore.getState().setCurrentIndex(3);
    });

    await waitFor(() => expect(watcherHandler).toBeDefined());
    expect(useViewerStore.getState().currentImagePath).toBe('c:/test/h.jpg');

    const deletePromise = deleteCurrentImage({
      currentImagePath: 'c:/test/h.jpg',
      removeImagesByPaths: useViewerStore.getState().removeImagesByPaths,
    });
    await waitFor(() => expect(moveToTrash).toHaveBeenCalledTimes(1));

    vi.mocked(refreshFolderIndex).mockResolvedValue(
      images.filter((image) => image.path !== 'c:/test/h.jpg')
    );

    act(() => {
      watcherHandler?.({
        folderPath: 'c:/test',
        changes: [{ kind: 'removed', path: 'c:/test/h.jpg', image: null }],
        requiresFullRefresh: false,
      });
    });

    await waitFor(() => expect(useViewerStore.getState().currentImagePath).toBe('c:/test/f.jpg'));
    act(() => resolveTrash());
    await act(async () => {
      await deletePromise;
    });

    expect(useViewerStore.getState().images.map((image) => image.path)).toEqual([
      'c:/test/b.jpg',
      'c:/test/d.jpg',
      'c:/test/f.jpg',
    ]);
    expect(useViewerStore.getState().currentImagePath).toBe('c:/test/f.jpg');
    expect(useViewerStore.getState().currentIndex).toBe(2);
  });

  it('keeps a surviving renamed favorite selected when the watcher supplies its new path', async () => {
    const images = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].map((name) => ({
      path: `c:/test/${name}.jpg`,
      file_name: `${name}.jpg`,
      extension: 'jpg',
      size_bytes: 100,
      modified_at: `${name.charCodeAt(0)}`,
    }));
    let watcherHandler: ((payload: FolderWatcherPayload) => void) | undefined;

    vi.mocked(listenToFolderWatcherChanges).mockImplementation(async (handler) => {
      watcherHandler = handler;
      return () => undefined;
    });
    vi.mocked(readFolderIndex).mockResolvedValue(images);
    vi.mocked(refreshFolderIndex).mockResolvedValue(images);
    useSettingsStore.setState({
      settings: {
        ...useSettingsStore.getState().settings,
        autoRefreshFolder: true,
        sortOrder: 'name',
        sortDirection: 'ascending',
      },
    });

    const { result } = renderHook(() => useImageNavigation());

    await act(async () => {
      await result.current.openFolder('c:/test');
    });
    await waitFor(() => expect(useViewerStore.getState().isFolderScanning).toBe(false));
    act(() => {
      useViewerStore.getState().syncFavoriteFilter({
        'c:/test/b.jpg': { favorite: true },
        'c:/test/d.jpg': { favorite: true },
        'c:/test/d-renamed.jpg': { favorite: true },
        'c:/test/f.jpg': { favorite: true },
        'c:/test/h.jpg': { favorite: true },
      });
      useViewerStore.getState().setCurationFilter('favorites');
      useViewerStore.getState().setCurrentIndex(1);
    });
    await waitFor(() => expect(watcherHandler).toBeDefined());
    expect(useViewerStore.getState().currentImagePath).toBe('c:/test/d.jpg');

    vi.mocked(refreshFolderIndex).mockResolvedValue(
      images.map((image) =>
        image.path === 'c:/test/d.jpg'
          ? { ...image, path: 'c:/test/d-renamed.jpg', file_name: 'd-renamed.jpg' }
          : image
      )
    );

    act(() => {
      watcherHandler?.({
        folderPath: 'c:/test',
        changes: [
          {
            kind: 'renamed',
            path: 'c:/test/d-renamed.jpg',
            oldPath: 'c:/test/d.jpg',
            image: {
              ...images[3],
              path: 'c:/test/d-renamed.jpg',
              file_name: 'd-renamed.jpg',
            },
          },
        ],
        requiresFullRefresh: false,
      });
    });

    await waitFor(() => {
      expect(useViewerStore.getState().images.map((image) => image.path)).toEqual([
        'c:/test/b.jpg',
        'c:/test/d-renamed.jpg',
        'c:/test/f.jpg',
        'c:/test/h.jpg',
      ]);
    });
    expect(useViewerStore.getState().currentImagePath).toBe('c:/test/d-renamed.jpg');
    expect(useViewerStore.getState().currentIndex).toBe(1);
  });

  it.each(['modified', 'created', 'size'] as const)(
    'does not flip %s ascending sort direction when deleting an image',
    async (sortOrder) => {
      const folderImages = [
        {
          path: 'c:/test/a.jpg',
          file_name: 'a.jpg',
          extension: 'jpg',
          size_bytes: 100,
          created_at: '1000',
          modified_at: '1000',
        },
        {
          path: 'c:/test/b.jpg',
          file_name: 'b.jpg',
          extension: 'jpg',
          size_bytes: 200,
          created_at: '2000',
          modified_at: '2000',
        },
        {
          path: 'c:/test/c.jpg',
          file_name: 'c.jpg',
          extension: 'jpg',
          size_bytes: 300,
          created_at: '3000',
          modified_at: '3000',
        },
        {
          path: 'c:/test/d.jpg',
          file_name: 'd.jpg',
          extension: 'jpg',
          size_bytes: 400,
          created_at: '4000',
          modified_at: '4000',
        },
      ];

      useSettingsStore.setState({
        settings: {
          ...useSettingsStore.getState().settings,
          sortOrder,
          sortDirection: 'ascending',
        },
      });
      vi.mocked(readFolderIndex).mockResolvedValue([]);
      vi.mocked(refreshFolderIndex).mockResolvedValue(folderImages);

      const { result } = renderHook(() => useImageNavigation());
      await act(async () => {
        await result.current.openFolder('c:/test');
      });

      expect(useViewerStore.getState().images.map((image) => image.file_name)).toEqual([
        'a.jpg',
        'b.jpg',
        'c.jpg',
        'd.jpg',
      ]);
      expect(useViewerStore.getState().currentImagePath).toBe('c:/test/a.jpg');
      expect(useViewerStore.getState().currentIndex).toBe(0);

      act(() => {
        useViewerStore.getState().removeImagesByPaths(['c:/test/a.jpg']);
      });

      await waitFor(() => {
        expect(useViewerStore.getState().images.map((image) => image.file_name)).toEqual([
          'b.jpg',
          'c.jpg',
          'd.jpg',
        ]);
      });
      expect(useViewerStore.getState().currentImagePath).toBe('c:/test/b.jpg');
      expect(useViewerStore.getState().currentIndex).toBe(0);
    }
  );

  it('allows an in-flight single-file startup folder scan to populate siblings after deleting the initial file', async () => {
    const remainingSiblings = [
      {
        path: 'c:/test/img2.jpg',
        file_name: 'img2.jpg',
        extension: 'jpg',
        size_bytes: 200,
        modified_at: '2000',
      },
      {
        path: 'c:/test/img3.jpg',
        file_name: 'img3.jpg',
        extension: 'jpg',
        size_bytes: 300,
        modified_at: '3000',
      },
    ];
    (getParentFolder as any).mockReturnValue('c:/test');

    let resolveScan: ((images: typeof remainingSiblings) => void) | undefined;
    (scanFolder as any).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveScan = resolve;
        })
    );

    const { result } = renderHook(() => useImageNavigation());

    await act(async () => {
      await result.current.openImageForStartup('c:/test/img1.jpg');
    });

    expect(useViewerStore.getState().currentImagePath).toBe('c:/test/img1.jpg');
    expect(useViewerStore.getState().isFolderScanning).toBe(true);
    const startupGeneration = useViewerStore.getState().loadGeneration;

    act(() => {
      useViewerStore.getState().removeImagesByPaths(['c:/test/img1.jpg']);
    });

    expect(useViewerStore.getState().isFolderScanning).toBe(true);
    expect(useViewerStore.getState().loadGeneration).toBe(startupGeneration);
    expect(useViewerStore.getState().currentImagePath).toBeNull();

    resolveScan?.(remainingSiblings);

    await waitFor(() => {
      expect(useViewerStore.getState().isFolderScanning).toBe(false);
      expect(useViewerStore.getState().images.map((image) => image.path)).toEqual([
        'c:/test/img2.jpg',
        'c:/test/img3.jpg',
      ]);
    });
    expect(useViewerStore.getState().currentImagePath).toBe('c:/test/img2.jpg');
    expect(useViewerStore.getState().currentIndex).toBe(0);
  });

  it('applies incremental watcher deltas via applyFolderDeltaSession and invalidates only changed paths', async () => {
    const initialImages = [
      {
        image_id: 'id-a',
        path: 'c:/test/a.jpg',
        file_name: 'a.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
      {
        image_id: 'id-b',
        path: 'c:/test/b.jpg',
        file_name: 'b.jpg',
        extension: 'jpg',
        size_bytes: 200,
        modified_at: '2000',
      },
    ];
    const updatedImages = [
      ...initialImages,
      {
        image_id: 'id-c',
        path: 'c:/test/c.jpg',
        file_name: 'c.jpg',
        extension: 'jpg',
        size_bytes: 300,
        modified_at: '3000',
      },
    ];
    let watcherHandler: ((payload: FolderWatcherPayload) => void) | undefined;
    vi.mocked(listenToFolderWatcherChanges).mockImplementation(async (handler) => {
      watcherHandler = handler;
      return () => undefined;
    });
    vi.mocked(readFolderIndex).mockResolvedValue([]);
    vi.mocked(refreshFolderIndex).mockResolvedValue(initialImages);
    useSettingsStore.setState({
      settings: {
        ...useSettingsStore.getState().settings,
        autoRefreshFolder: true,
        sortOrder: 'name',
        sortDirection: 'ascending',
      },
    });

    const { result } = renderHook(() => useImageNavigation());
    await act(async () => {
      await result.current.openFolder('c:/test');
    });
    await waitFor(() => expect(useViewerStore.getState().isFolderScanning).toBe(false));
    await waitFor(() => expect(watcherHandler).toBeDefined());

    vi.mocked(refreshFolderIndex).mockClear();
    vi.mocked(invalidateImageAsset).mockClear();
    vi.mocked(invalidateThumbnail).mockClear();
    vi.mocked(readCurationMetadataForPaths).mockClear();
    vi.mocked(applyFolderDeltaSession).mockResolvedValueOnce({
      sessionId: 'session-c:/test',
      folderPath: 'c:/test',
      images: updatedImages,
      needsRefresh: false,
    });

    act(() => {
      watcherHandler?.({
        folderPath: 'c:/test',
        changes: [{ kind: 'added', path: 'c:/test/c.jpg', image: updatedImages[2] }],
        requiresFullRefresh: false,
      });
    });

    await waitFor(() => {
      expect(useViewerStore.getState().images.map((image) => image.path)).toEqual([
        'c:/test/a.jpg',
        'c:/test/b.jpg',
        'c:/test/c.jpg',
      ]);
    });
    expect(applyFolderDeltaSession).toHaveBeenCalledWith('session-c:/test', [
      { kind: 'added', path: 'c:/test/c.jpg' },
    ]);
    expect(refreshFolderIndex).not.toHaveBeenCalled();
    expect(invalidateImageAsset).toHaveBeenCalledTimes(1);
    expect(invalidateImageAsset).toHaveBeenCalledWith('c:/test/c.jpg');
    expect(invalidateThumbnail).toHaveBeenCalledTimes(1);
    expect(invalidateThumbnail).toHaveBeenCalledWith('c:/test/c.jpg');
    expect(readCurationMetadataForPaths).toHaveBeenCalledWith(['c:/test/c.jpg']);
  });

  it('falls back to full folder refresh when incremental delta application fails', async () => {
    const initialImages = [
      {
        image_id: 'id-a',
        path: 'c:/test/a.jpg',
        file_name: 'a.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
    ];
    const fallbackImages = [
      ...initialImages,
      {
        image_id: 'id-b',
        path: 'c:/test/b.jpg',
        file_name: 'b.jpg',
        extension: 'jpg',
        size_bytes: 200,
        modified_at: '2000',
      },
    ];
    let watcherHandler: ((payload: FolderWatcherPayload) => void) | undefined;
    vi.mocked(listenToFolderWatcherChanges).mockImplementation(async (handler) => {
      watcherHandler = handler;
      return () => undefined;
    });
    vi.mocked(readFolderIndex).mockResolvedValue([]);
    vi.mocked(refreshFolderIndex).mockResolvedValue(initialImages);
    useSettingsStore.setState({
      settings: {
        ...useSettingsStore.getState().settings,
        autoRefreshFolder: true,
        sortOrder: 'name',
        sortDirection: 'ascending',
      },
    });

    const { result } = renderHook(() => useImageNavigation());
    await act(async () => {
      await result.current.openFolder('c:/test');
    });
    await waitFor(() => expect(useViewerStore.getState().isFolderScanning).toBe(false));
    await waitFor(() => expect(watcherHandler).toBeDefined());

    vi.mocked(refreshFolderIndex).mockClear();
    vi.mocked(refreshFolderIndex).mockResolvedValueOnce(fallbackImages);
    vi.mocked(applyFolderDeltaSession).mockRejectedValueOnce(new Error('AUTHORITY_PATH_DENIED'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      act(() => {
        watcherHandler?.({
          folderPath: 'c:/test',
          changes: [{ kind: 'added', path: 'c:/test/b.jpg', image: null }],
          requiresFullRefresh: false,
        });
      });

      await waitFor(() => {
        expect(useViewerStore.getState().images.map((image) => image.path)).toEqual([
          'c:/test/a.jpg',
          'c:/test/b.jpg',
        ]);
      });
      expect(refreshFolderIndex).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('resolves canonical Windows session paths when watcher delta casing or slashes differ', async () => {
    const initialImages = [
      {
        image_id: 'id-a',
        path: 'C:\\Test\\Alpha.JPG',
        file_name: 'Alpha.JPG',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
      {
        image_id: 'id-b',
        path: 'C:\\Test\\Beta.JPG',
        file_name: 'Beta.JPG',
        extension: 'jpg',
        size_bytes: 200,
        modified_at: '2000',
      },
    ];
    const updatedImages = [
      {
        image_id: 'id-a',
        path: 'C:\\Test\\Alpha.JPG',
        file_name: 'Alpha.JPG',
        extension: 'jpg',
        size_bytes: 150,
        modified_at: '1500',
      },
      {
        image_id: 'id-c',
        path: 'C:\\Test\\Gamma.JPG',
        file_name: 'Gamma.JPG',
        extension: 'jpg',
        size_bytes: 200,
        modified_at: '2500',
      },
      {
        image_id: 'id-d',
        path: 'C:\\Test\\Delta.JPG',
        file_name: 'Delta.JPG',
        extension: 'jpg',
        size_bytes: 300,
        modified_at: '3000',
      },
    ];

    let watcherHandler: ((payload: FolderWatcherPayload) => void) | undefined;
    vi.mocked(listenToFolderWatcherChanges).mockImplementation(async (handler) => {
      watcherHandler = handler;
      return () => undefined;
    });
    vi.mocked(readFolderIndex).mockResolvedValue([]);
    vi.mocked(refreshFolderIndex).mockResolvedValue(initialImages);
    useSettingsStore.setState({
      settings: {
        ...useSettingsStore.getState().settings,
        autoRefreshFolder: true,
        sortOrder: 'name',
        sortDirection: 'ascending',
      },
    });

    const { result } = renderHook(() => useImageNavigation());
    await act(async () => {
      await result.current.openFolder('C:\\Test');
    });
    await waitFor(() => expect(useViewerStore.getState().isFolderScanning).toBe(false));
    await waitFor(() => expect(watcherHandler).toBeDefined());
    expect(useViewerStore.getState().currentImagePath).toBe('C:\\Test\\Alpha.JPG');

    useViewerStore.setState({ cacheBuster: 1 });
    vi.mocked(invalidateImageAsset).mockClear();
    vi.mocked(invalidateThumbnail).mockClear();
    vi.mocked(readCurationMetadataForPaths).mockClear();
    vi.mocked(applyFolderDeltaSession).mockResolvedValueOnce({
      sessionId: 'session-C:\\Test',
      folderPath: 'C:\\Test',
      images: updatedImages,
      needsRefresh: false,
    });

    act(() => {
      watcherHandler?.({
        folderPath: 'C:\\Test',
        changes: [
          { kind: 'modified', path: 'c:/test/alpha.jpg', image: null },
          {
            kind: 'renamed',
            path: 'c:/test/gamma.jpg',
            oldPath: 'c:/test/beta.jpg',
            image: null,
          },
          { kind: 'added', path: 'c:/test/delta.jpg', image: null },
        ],
        requiresFullRefresh: false,
      });
    });

    await waitFor(() => {
      expect(useViewerStore.getState().images.map((image) => image.path)).toEqual([
        'C:\\Test\\Alpha.JPG',
        'C:\\Test\\Delta.JPG',
        'C:\\Test\\Gamma.JPG',
      ]);
    });

    expect(invalidateImageAsset).toHaveBeenCalledWith('C:\\Test\\Alpha.JPG');
    expect(invalidateImageAsset).toHaveBeenCalledWith('C:\\Test\\Beta.JPG');
    expect(invalidateImageAsset).toHaveBeenCalledWith('C:\\Test\\Gamma.JPG');
    expect(invalidateImageAsset).toHaveBeenCalledWith('C:\\Test\\Delta.JPG');
    expect(invalidateThumbnail).toHaveBeenCalledWith('C:\\Test\\Alpha.JPG');
    expect(invalidateThumbnail).toHaveBeenCalledWith('C:\\Test\\Beta.JPG');
    expect(invalidateThumbnail).toHaveBeenCalledWith('C:\\Test\\Gamma.JPG');
    expect(invalidateThumbnail).toHaveBeenCalledWith('C:\\Test\\Delta.JPG');
    expect(useViewerStore.getState().cacheBuster).toBeGreaterThan(1);
    expect(readCurationMetadataForPaths).toHaveBeenCalledWith([
      'C:\\Test\\Gamma.JPG',
      'C:\\Test\\Delta.JPG',
    ]);
  });

  it('preserves persisted marks when openFolder delays >300ms before hydration completes', async () => {
    vi.useFakeTimers();
    const persistedFolders = [
      {
        folderPath: 'c:/slow-folder',
        markedPaths: ['c:/slow-folder/a.jpg', 'c:/slow-folder/b.jpg'],
        updatedAt: 100,
      },
    ];
    useSettingsStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        persistedMarkedFolders: persistedFolders,
      },
      isLoaded: true,
      loadStatus: 'loaded',
      loadError: null,
    });
    const updateSpy = vi.spyOn(useSettingsStore.getState(), 'updateSettings');

    const folderImages = [
      {
        path: 'c:/slow-folder/a.jpg',
        file_name: 'a.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
      {
        path: 'c:/slow-folder/b.jpg',
        file_name: 'b.jpg',
        extension: 'jpg',
        size_bytes: 200,
        modified_at: '2000',
      },
    ];
    let resolveRefresh: ((images: typeof folderImages) => void) | undefined;
    let resolveTitle: (() => void) | undefined;
    vi.mocked(readFolderIndex).mockResolvedValue([]);
    vi.mocked(refreshFolderIndex).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve;
        })
    );
    mockSetTitle.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveTitle = resolve;
        })
    );

    const { result } = renderHook(() => {
      const nav = useImageNavigation();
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
      return nav;
    });

    let openPromise!: Promise<void>;
    act(() => {
      openPromise = result.current.openFolder('c:/slow-folder');
    });

    // Advance >300ms during slow folder index/refresh
    await act(async () => {
      vi.advanceTimersByTime(350);
      await Promise.resolve();
    });
    expect(updateSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ persistedMarkedFolders: [] })
    );
    expect(useSettingsStore.getState().settings.persistedMarkedFolders).toEqual(persistedFolders);

    // Resolve refresh so setSession switches folderPath to c:/slow-folder while setTitle still delays >300ms
    await act(async () => {
      resolveRefresh?.(folderImages);
      await Promise.resolve();
    });
    expect(useViewerStore.getState().folderPath).toBe('c:/slow-folder');

    await act(async () => {
      vi.advanceTimersByTime(350);
      await Promise.resolve();
    });
    expect(updateSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ persistedMarkedFolders: [] })
    );
    expect(useSettingsStore.getState().settings.persistedMarkedFolders).toEqual(persistedFolders);

    await act(async () => {
      resolveTitle?.();
      await openPromise;
    });

    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });

    expect(useViewerStore.getState().markedPaths).toEqual([
      'c:/slow-folder/a.jpg',
      'c:/slow-folder/b.jpg',
    ]);
    expect(useSettingsStore.getState().settings.persistedMarkedFolders).toEqual(persistedFolders);
    updateSpy.mockRestore();
  });

  it('preserves sibling persisted marks when loadImageFile scanFolder delays >300ms', async () => {
    vi.useFakeTimers();
    const persistedFolders = [
      {
        folderPath: 'c:/parent',
        markedPaths: ['c:/parent/img1.jpg', 'c:/parent/img2.jpg'],
        updatedAt: 100,
      },
    ];
    useSettingsStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        persistedMarkedFolders: persistedFolders,
      },
      isLoaded: true,
      loadStatus: 'loaded',
      loadError: null,
    });
    const updateSpy = vi.spyOn(useSettingsStore.getState(), 'updateSettings');

    const scannedImages = [
      {
        path: 'c:/parent/img1.jpg',
        file_name: 'img1.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
      {
        path: 'c:/parent/img2.jpg',
        file_name: 'img2.jpg',
        extension: 'jpg',
        size_bytes: 200,
        modified_at: '2000',
      },
    ];
    let resolveScan: ((images: typeof scannedImages) => void) | undefined;
    vi.mocked(getParentFolder).mockReturnValue('c:/parent');
    vi.mocked(scanFolder).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveScan = resolve;
        })
    );

    const { result } = renderHook(() => {
      const nav = useImageNavigation();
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
      return nav;
    });

    await act(async () => {
      await result.current.openImageForStartup('c:/parent/img1.jpg');
    });

    expect(useViewerStore.getState().folderPath).toBe('c:/parent');
    expect(useViewerStore.getState().isFolderScanning).toBe(true);

    await act(async () => {
      vi.advanceTimersByTime(350);
      await Promise.resolve();
    });

    expect(updateSpy).not.toHaveBeenCalled();
    expect(useSettingsStore.getState().settings.persistedMarkedFolders).toEqual(persistedFolders);

    await act(async () => {
      resolveScan?.(scannedImages);
      await Promise.resolve();
    });

    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });

    expect(useViewerStore.getState().isFolderScanning).toBe(false);
    expect(useViewerStore.getState().markedPaths).toEqual([
      'c:/parent/img1.jpg',
      'c:/parent/img2.jpg',
    ]);
    expect(useSettingsStore.getState().settings.persistedMarkedFolders).toEqual(persistedFolders);
    updateSpy.mockRestore();
  });

  it('keeps persistedMarkedFolders intact when openFolder rejects after >300ms', async () => {
    vi.useFakeTimers();
    const persistedFolders = [
      {
        folderPath: 'c:/failing',
        markedPaths: ['c:/failing/keep.jpg'],
        updatedAt: 100,
      },
    ];
    useSettingsStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        persistedMarkedFolders: persistedFolders,
      },
      isLoaded: true,
      loadStatus: 'loaded',
      loadError: null,
    });
    const updateSpy = vi.spyOn(useSettingsStore.getState(), 'updateSettings');

    let rejectTitle!: (error: Error) => void;
    vi.mocked(readFolderIndex).mockResolvedValue([]);
    vi.mocked(refreshFolderIndex).mockResolvedValue([
      {
        path: 'c:/failing/keep.jpg',
        file_name: 'keep.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
    ]);
    mockSetTitle.mockImplementationOnce(
      () =>
        new Promise<void>((_, reject) => {
          rejectTitle = reject;
        })
    );
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const { result } = renderHook(() => {
        const nav = useImageNavigation();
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
        return nav;
      });

      let openPromise!: Promise<void>;
      act(() => {
        openPromise = result.current.openFolder('c:/failing');
      });

      await act(async () => {
        await Promise.resolve();
        vi.advanceTimersByTime(350);
        await Promise.resolve();
      });

      expect(useViewerStore.getState().folderPath).toBe('c:/failing');
      expect(updateSpy).not.toHaveBeenCalled();

      await act(async () => {
        rejectTitle(new Error('window title failed'));
        await openPromise;
      });

      await act(async () => {
        vi.advanceTimersByTime(350);
        await Promise.resolve();
      });

      expect(useViewerStore.getState().isFolderScanning).toBe(false);
      expect(updateSpy).not.toHaveBeenCalled();
      expect(useSettingsStore.getState().settings.persistedMarkedFolders).toEqual(persistedFolders);
    } finally {
      consoleErrorSpy.mockRestore();
      updateSpy.mockRestore();
    }
  });

  it('restores persisted marks and persists new marks when openImageForStartup is preempted mid-scan by refreshFolder', async () => {
    vi.useFakeTimers();
    const persistedFolders = [
      {
        folderPath: 'c:/parent',
        markedPaths: ['c:/parent/img1.jpg'],
        updatedAt: 100,
      },
    ];
    useSettingsStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        persistedMarkedFolders: persistedFolders,
      },
      isLoaded: true,
      loadStatus: 'loaded',
      loadError: null,
    });

    const folderImages = [
      {
        path: 'c:/parent/img1.jpg',
        file_name: 'img1.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
      {
        path: 'c:/parent/img2.jpg',
        file_name: 'img2.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '2000',
      },
    ];

    vi.mocked(getParentFolder).mockReturnValue('c:/parent');
    let resolveInitialScan: ((images: typeof folderImages) => void) | null = null;
    vi.mocked(scanFolder).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveInitialScan = resolve;
        })
    );
    vi.mocked(refreshFolderIndex).mockResolvedValue(folderImages);

    const { result } = renderHook(() => {
      const nav = useImageNavigation();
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
      return nav;
    });

    await act(async () => {
      await result.current.openImageForStartup('c:/parent/img1.jpg');
    });

    // Preempt the in-flight scanFolderForImage with a manual refreshFolder
    await act(async () => {
      await result.current.refreshFolder();
    });

    // Late resolution of the superseded scan must not clobber state
    await act(async () => {
      resolveInitialScan?.(folderImages);
      await Promise.resolve();
    });

    expect(useViewerStore.getState().markedPaths).toEqual(['c:/parent/img1.jpg']);

    // Toggling a new mark must now persist (hydration is not stuck)
    act(() => {
      useViewerStore.getState().toggleMarkedPath('c:/parent/img2.jpg');
    });

    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });

    expect(useSettingsStore.getState().settings.persistedMarkedFolders[0]?.markedPaths).toEqual([
      'c:/parent/img1.jpg',
      'c:/parent/img2.jpg',
    ]);
  });

  it('does not leave hydration stuck when openFolder is superseded by another folder and later reopened', async () => {
    vi.useFakeTimers();
    useSettingsStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        persistedMarkedFolders: [
          {
            folderPath: 'c:/folder-a',
            markedPaths: ['c:/folder-a/a1.jpg'],
            updatedAt: 100,
          },
        ],
      },
      isLoaded: true,
      loadStatus: 'loaded',
      loadError: null,
    });

    const imagesA = [
      {
        path: 'c:/folder-a/a1.jpg',
        file_name: 'a1.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
      {
        path: 'c:/folder-a/a2.jpg',
        file_name: 'a2.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '2000',
      },
    ];
    const imagesB = [
      {
        path: 'c:/folder-b/b1.jpg',
        file_name: 'b1.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
    ];

    let resolveTitleA!: () => void;
    mockSetTitle.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveTitleA = resolve;
        })
    );
    vi.mocked(readFolderIndex).mockImplementation(async (folder) =>
      folder === 'c:/folder-a' ? imagesA : imagesB
    );
    vi.mocked(refreshFolderIndex).mockImplementation(async (folder) =>
      folder === 'c:/folder-a' ? imagesA : imagesB
    );

    const { result } = renderHook(() => {
      const nav = useImageNavigation();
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
      return nav;
    });

    let openAPromise!: Promise<void>;
    act(() => {
      openAPromise = result.current.openFolder('c:/folder-a');
    });

    await act(async () => {
      await Promise.resolve();
    });

    // Switch to folder B while folder A is mid-open
    await act(async () => {
      await result.current.openFolder('c:/folder-b');
    });

    await act(async () => {
      resolveTitleA();
      await openAPromise;
    });

    // Reopen folder A and verify marks hydrate and persist
    await act(async () => {
      await result.current.openFolder('c:/folder-a');
    });

    expect(useViewerStore.getState().markedPaths).toEqual(['c:/folder-a/a1.jpg']);

    act(() => {
      useViewerStore.getState().toggleMarkedPath('c:/folder-a/a2.jpg');
    });

    await act(async () => {
      vi.advanceTimersByTime(300);
      await Promise.resolve();
    });

    expect(useSettingsStore.getState().settings.persistedMarkedFolders[0]?.markedPaths).toEqual([
      'c:/folder-a/a1.jpg',
      'c:/folder-a/a2.jpg',
    ]);
  });

  it('does not permanently poison persistence or wipe marks when scanFolderForImage fails', async () => {
    vi.useFakeTimers();
    const persistedFolders = [
      {
        folderPath: 'c:/err-parent',
        markedPaths: ['c:/err-parent/img2.jpg'],
        updatedAt: 100,
      },
    ];
    useSettingsStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        persistedMarkedFolders: persistedFolders,
      },
      isLoaded: true,
      loadStatus: 'loaded',
      loadError: null,
    });

    const folderImages = [
      {
        path: 'c:/err-parent/img1.jpg',
        file_name: 'img1.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
      {
        path: 'c:/err-parent/img2.jpg',
        file_name: 'img2.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '2000',
      },
    ];

    vi.mocked(getParentFolder).mockReturnValue('c:/err-parent');
    vi.mocked(scanFolder).mockRejectedValueOnce(new Error('disk timeout'));
    vi.mocked(refreshFolderIndex).mockResolvedValue(folderImages);
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const { result } = renderHook(() => {
        const nav = useImageNavigation();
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
        return nav;
      });

      await act(async () => {
        await result.current.openImage('c:/err-parent/img1.jpg');
      });

      await act(async () => {
        vi.advanceTimersByTime(350);
        await Promise.resolve();
      });

      // Persisted mark for img2.jpg must NOT be wiped to [] after scan failure
      expect(useSettingsStore.getState().settings.persistedMarkedFolders).toEqual(persistedFolders);

      // Subsequent refresh recovers hydration cleanly and allows new marks to persist
      await act(async () => {
        await result.current.refreshFolder();
      });

      expect(useViewerStore.getState().markedPaths).toEqual(['c:/err-parent/img2.jpg']);

      act(() => {
        useViewerStore.getState().toggleMarkedPath('c:/err-parent/img1.jpg');
      });

      await act(async () => {
        vi.advanceTimersByTime(300);
        await Promise.resolve();
      });

      expect(useSettingsStore.getState().settings.persistedMarkedFolders[0]?.markedPaths).toEqual([
        'c:/err-parent/img2.jpg',
        'c:/err-parent/img1.jpg',
      ]);
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('sorts folder images before initial setSession so the first selected image is already sorted', async () => {
    const unsortedImages = [
      {
        image_id: 'id-c',
        path: 'c:/sorted-test/c.jpg',
        file_name: 'c.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
      {
        image_id: 'id-a',
        path: 'c:/sorted-test/a.jpg',
        file_name: 'a.jpg',
        extension: 'jpg',
        size_bytes: 200,
        modified_at: '2000',
      },
      {
        image_id: 'id-b',
        path: 'c:/sorted-test/b.jpg',
        file_name: 'b.jpg',
        extension: 'jpg',
        size_bytes: 300,
        modified_at: '3000',
      },
    ];
    useSettingsStore.setState({
      settings: {
        ...useSettingsStore.getState().settings,
        sortOrder: 'name',
        sortDirection: 'ascending',
      },
    });
    vi.mocked(readFolderIndex).mockResolvedValue([]);
    vi.mocked(refreshFolderIndex).mockResolvedValue(unsortedImages);

    const setSessionSpy = vi.spyOn(useViewerStore.getState(), 'setSession');
    try {
      const { result } = renderHook(() => useImageNavigation());
      await act(async () => {
        await result.current.openFolder('c:/sorted-test');
      });

      expect(setSessionSpy).toHaveBeenCalledTimes(1);
      const passedSnapshot = setSessionSpy.mock.calls[0]?.[0];
      expect(passedSnapshot?.images.map((image) => image.file_name)).toEqual([
        'a.jpg',
        'b.jpg',
        'c.jpg',
      ]);
      expect(useViewerStore.getState().currentImagePath).toBe('c:/sorted-test/a.jpg');
    } finally {
      setSessionSpy.mockRestore();
    }
  });

  it('installOpenedSession with needsRefresh preserves sibling persisted marks until refreshFolderFromDisk loads full folder', async () => {
    vi.useFakeTimers();
    const persistedFolders = [
      {
        folderPath: 'c:/startup-refresh',
        markedPaths: ['c:/startup-refresh/a.jpg', 'c:/startup-refresh/c.jpg'],
        updatedAt: 100,
      },
    ];
    useSettingsStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        persistedMarkedFolders: persistedFolders,
      },
      isLoaded: true,
      loadStatus: 'loaded',
      loadError: null,
    });
    const updateSpy = vi.spyOn(useSettingsStore.getState(), 'updateSettings');

    const fullImages = ['a', 'b', 'c'].map((name, idx) => ({
      image_id: `id-${name}`,
      path: `c:/startup-refresh/${name}.jpg`,
      file_name: `${name}.jpg`,
      extension: 'jpg',
      size_bytes: 100,
      modified_at: String(1000 + idx),
    }));
    let resolveRefresh: ((images: typeof fullImages) => void) | undefined;
    vi.mocked(refreshFolderIndex).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve;
        })
    );

    renderHook(() => {
      const nav = useImageNavigation();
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
      return nav;
    });

    await act(async () => {
      await installOpenedSession(
        {
          sessionId: 'sess-startup',
          folderPath: 'c:/startup-refresh',
          images: [fullImages[1]],
          selectedImageId: 'id-b',
          needsRefresh: true,
        },
        beginSessionIngress()
      );
    });

    expect(isMarkedSelectionHydrated('c:/startup-refresh')).toBe(false);
    await act(async () => {
      vi.advanceTimersByTime(350);
      await Promise.resolve();
    });
    expect(updateSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ persistedMarkedFolders: expect.anything() })
    );
    expect(useSettingsStore.getState().settings.persistedMarkedFolders).toEqual(persistedFolders);

    await act(async () => {
      resolveRefresh?.(fullImages);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(isMarkedSelectionHydrated('c:/startup-refresh')).toBe(true);
    expect(useViewerStore.getState().markedPaths).toEqual([
      'c:/startup-refresh/a.jpg',
      'c:/startup-refresh/c.jpg',
    ]);
    expect(useSettingsStore.getState().settings.persistedMarkedFolders).toEqual(persistedFolders);
    updateSpy.mockRestore();
  });

  it('defers marked selection hydration when installOpenedSession runs before settings finish loading', async () => {
    vi.useFakeTimers();
    const persistedFolders = [
      {
        folderPath: 'c:/deferred-settings',
        markedPaths: ['c:/deferred-settings/a.jpg', 'c:/deferred-settings/b.jpg'],
        updatedAt: 200,
      },
    ];
    useSettingsStore.setState({
      settings: {
        ...DEFAULT_SETTINGS,
        persistedMarkedFolders: [],
      },
      isLoaded: false,
      loadStatus: 'loading',
      loadError: null,
    });
    const updateSpy = vi.spyOn(useSettingsStore.getState(), 'updateSettings');

    const fullImages = ['a', 'b', 'c'].map((name, idx) => ({
      image_id: `id-${name}`,
      path: `c:/deferred-settings/${name}.jpg`,
      file_name: `${name}.jpg`,
      extension: 'jpg',
      size_bytes: 100,
      modified_at: String(1000 + idx),
    }));

    renderHook(() => {
      const nav = useImageNavigation();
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
      return nav;
    });

    await act(async () => {
      await installOpenedSession(
        {
          sessionId: 'sess-deferred',
          folderPath: 'c:/deferred-settings',
          images: fullImages,
          selectedImageId: 'id-a',
          needsRefresh: false,
        },
        beginSessionIngress()
      );
    });

    expect(isMarkedSelectionHydrated('c:/deferred-settings')).toBe(false);
    expect(useViewerStore.getState().markedPaths).toEqual([]);

    await act(async () => {
      vi.advanceTimersByTime(350);
      await Promise.resolve();
    });
    expect(updateSpy).not.toHaveBeenCalledWith(
      expect.objectContaining({ persistedMarkedFolders: expect.anything() })
    );

    // Once settings finish loading, hydration restores the persisted marks cleanly.
    await act(async () => {
      useSettingsStore.setState({
        settings: {
          ...DEFAULT_SETTINGS,
          persistedMarkedFolders: persistedFolders,
        },
        isLoaded: true,
        loadStatus: 'loaded',
        loadError: null,
      });
      await Promise.resolve();
    });

    expect(isMarkedSelectionHydrated('c:/deferred-settings')).toBe(true);
    expect(useViewerStore.getState().markedPaths).toEqual([
      'c:/deferred-settings/a.jpg',
      'c:/deferred-settings/b.jpg',
    ]);
    expect(useSettingsStore.getState().settings.persistedMarkedFolders).toEqual(persistedFolders);
    updateSpy.mockRestore();
  });
});
