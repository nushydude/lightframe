import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ContactSheet } from './ContactSheet';
import { useViewerStore } from '../state/viewerStore';
import { useCurationStore } from '../state/curationStore';
import { useSettingsStore } from '../state/settingsStore';
import { useAppKeyboardShortcuts } from '../hooks/useAppKeyboardShortcuts';

const {
  copyCurrentImageMock,
  copyCurrentImagePathMock,
  deleteImagesMock,
  deleteCurrentImageMock,
  openCurrentImageInEditorMock,
  revealCurrentImageMock,
  showTransferResultMessageMock,
  transferImagesToDestinationMock,
  chooseQuickDestinationFolderMock,
  openSecondaryWindowMock,
  refreshProjectorStateMock,
  handleThumbnailLoadedMock,
  preloadThumbnailsMock,
  writeImageCurationMock,
  writeImageCurationBatchMock,
} = vi.hoisted(() => ({
  copyCurrentImageMock: vi.fn(async () => undefined),
  copyCurrentImagePathMock: vi.fn(async () => undefined),
  deleteImagesMock: vi.fn(async () => undefined),
  deleteCurrentImageMock: vi.fn(async () => undefined),
  openCurrentImageInEditorMock: vi.fn(async () => undefined),
  revealCurrentImageMock: vi.fn(async () => undefined),
  showTransferResultMessageMock: vi.fn(async () => undefined),
  transferImagesToDestinationMock: vi.fn(async () => ({
    successes: [] as Array<{ sourcePath: string; targetPath: string }>,
    failures: [] as Array<{ sourcePath: string; error: string }>,
  })),
  chooseQuickDestinationFolderMock: vi.fn(async () => null),
  openSecondaryWindowMock: vi.fn(async () => undefined),
  refreshProjectorStateMock: vi.fn(async () => undefined),
  handleThumbnailLoadedMock: vi.fn(),
  preloadThumbnailsMock: vi.fn(),
  writeImageCurationMock: vi.fn(async () => undefined),
  writeImageCurationBatchMock: vi.fn((): Promise<void> => Promise.resolve()),
}));

const projectorState = vi.hoisted(() => ({
  isProjectorOpen: false,
}));

vi.mock('../services/thumbnailCache', () => ({
  evictThumbnailsExcept: vi.fn(),
  getCachedThumbnail: vi.fn(() => undefined),
  invalidateThumbnail: vi.fn(),
  preloadThumbnails: preloadThumbnailsMock,
}));

vi.mock('../hooks/useThumbnailRefreshSignal', () => ({
  useThumbnailRefreshSignal: () => ({
    handleThumbnailLoaded: handleThumbnailLoadedMock,
    isThumbnailConsumerActive: () => true,
  }),
}));

vi.mock('../hooks/useProjectorState', () => ({
  useProjectorState: () => ({
    isProjectorOpen: projectorState.isProjectorOpen,
    refreshProjectorState: refreshProjectorStateMock,
  }),
}));

vi.mock('../services/tauriCommands', () => ({
  clearImageCuration: vi.fn(async () => undefined),
  closeSecondaryWindow: vi.fn(async () => undefined),
  openSecondaryWindow: openSecondaryWindowMock,
  readCurationMetadata: vi.fn(async () => ({})),
  writeImageCuration: writeImageCurationMock,
  writeImageCurationBatch: writeImageCurationBatchMock,
}));

vi.mock('../services/imageAssetCache', () => ({
  invalidateImageAsset: vi.fn(),
}));

vi.mock('../services/viewerActions', () => ({
  chooseQuickDestinationFolder: chooseQuickDestinationFolderMock,
  copyCurrentImage: copyCurrentImageMock,
  copyCurrentImagePath: copyCurrentImagePathMock,
  deleteImages: deleteImagesMock,
  deleteCurrentImage: deleteCurrentImageMock,
  openCurrentImageInEditor: openCurrentImageInEditorMock,
  revealCurrentImage: revealCurrentImageMock,
  showTransferResultMessage: showTransferResultMessageMock,
  transferImagesToDestination: transferImagesToDestinationMock,
}));

function createDeferredVoid(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function mockAnimationFrames() {
  const originalRequestAnimationFrame = window.requestAnimationFrame;
  const originalCancelAnimationFrame = window.cancelAnimationFrame;
  const pendingFrames: FrameRequestCallback[] = [];

  window.requestAnimationFrame = vi.fn((callback: FrameRequestCallback) => {
    pendingFrames.push(callback);
    return pendingFrames.length;
  }) as typeof window.requestAnimationFrame;
  window.cancelAnimationFrame = vi.fn() as typeof window.cancelAnimationFrame;

  return {
    flushNextFrame: () => pendingFrames.shift()?.(0),
    pendingFrames,
    restore: () => {
      window.requestAnimationFrame = originalRequestAnimationFrame;
      window.cancelAnimationFrame = originalCancelAnimationFrame;
    },
  };
}

function createContactSheetImages(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    path: `C:/images/${index}.jpg`,
    file_name: `${index}.jpg`,
    extension: 'jpg',
    size_bytes: 1,
    modified_at: String(index),
  }));
}

describe('ContactSheet', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    handleThumbnailLoadedMock.mockImplementation(() => undefined);
    projectorState.isProjectorOpen = false;
    vi.stubGlobal(
      'ResizeObserver',
      class ResizeObserver {
        observe() {}
        disconnect() {}
      }
    );
    Object.defineProperty(HTMLElement.prototype, 'scrollTo', {
      configurable: true,
      value: vi.fn(),
    });
    useViewerStore.getState().reset();
    useViewerStore.setState({
      currentIndex: 0,
      viewMode: 'grid',
      images: [
        {
          path: 'C:/images/current.jpg',
          file_name: 'current.jpg',
          extension: 'jpg',
          size_bytes: 1,
          modified_at: '1',
        },
      ],
    });
    useCurationStore.setState({ curationByPath: {} });
    useSettingsStore.setState((state) => ({
      ...state,
      settings: {
        ...state.settings,
        externalEditorLabel: 'Paint.NET',
        openProjectorInGridView: true,
        quickDestinations: [{ id: 'fav', label: 'Favorites', path: 'D:/Favorites' }],
      },
    }));
  });

  it('shows the overflow actions menu in grid view', () => {
    render(
      <ContactSheet
        onExitGridView={vi.fn(async () => true)}
        onGoHome={() => undefined}
        onOpenFile={() => undefined}
        onOpenFolder={() => undefined}
        onRefreshFolder={() => undefined}
        onStartSlideshow={() => undefined}
      />
    );

    const startButton = screen.getByRole('button', { name: 'Return to start screen' });
    expect(startButton).toBeInTheDocument();
    expect(startButton).toHaveTextContent('Start');
    expect(startButton).toHaveAttribute('title', 'Return to start screen');
    expect(startButton).toHaveAttribute('data-tooltip', 'Return to start screen');
    expect(screen.getByRole('button', { name: 'Open file' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open folder' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Toggle favorite' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Toggle fullscreen' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Toggle grid view' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Toggle compare view' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Toggle crop mode' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Marked image actions' })).toHaveTextContent('More');
  });

  it('shows grid marked actions and marks the active image and filtered results independently of selection', () => {
    const images = ['a.jpg', 'b.jpg', 'c.jpg'].map((file_name, index) => ({
      path: `C:/images/${file_name}`,
      file_name,
      extension: 'jpg',
      size_bytes: index + 1,
      modified_at: String(index),
    }));
    useViewerStore.setState({
      currentIndex: 1,
      images,
      markedPaths: ['C:/images/outside-search.jpg'],
      viewMode: 'grid',
    });

    render(
      <ContactSheet
        onExitGridView={vi.fn(async () => true)}
        onGoHome={() => undefined}
        onOpenFile={() => undefined}
        onOpenFolder={() => undefined}
        onRefreshFolder={() => undefined}
        onStartSlideshow={() => undefined}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Mark current image' }));
    expect(useViewerStore.getState().markedPaths).toEqual([
      'C:/images/outside-search.jpg',
      'C:/images/b.jpg',
    ]);

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search filenames' }), {
      target: { value: 'a.jpg' },
    });
    fireEvent.click(screen.getByRole('gridcell', { name: 'a.jpg' }), { ctrlKey: true });
    const markedActionsTrigger = screen.getByRole('button', { name: 'Marked image actions' });
    fireEvent.click(markedActionsTrigger);
    const markedActions = screen.getByRole('toolbar', { name: 'Marked image actions' });

    expect(within(markedActions).getByText('2 marked')).toBeInTheDocument();
    expect(
      within(markedActions).getByRole('button', { name: 'Mark All Visible Images' })
    ).toBeInTheDocument();
    expect(
      within(markedActions).getByRole('button', { name: 'Go to Last Marked' })
    ).toBeInTheDocument();
    expect(within(markedActions).getByRole('button', { name: 'Clear Marked' })).toBeInTheDocument();
    expect(
      within(markedActions).getByLabelText('Copy marked images to a destination')
    ).toHaveTextContent('Copy to Folder...');
    expect(
      within(markedActions).getByLabelText('Move marked images to a destination')
    ).toHaveTextContent('Move to Folder...');
    expect(
      within(markedActions).getByRole('button', { name: 'Delete Marked' })
    ).toBeInTheDocument();

    fireEvent.click(within(markedActions).getByRole('button', { name: 'Mark All Visible Images' }));
    expect(useViewerStore.getState().markedPaths).toEqual([
      'C:/images/outside-search.jpg',
      'C:/images/b.jpg',
      'C:/images/a.jpg',
    ]);
    expect(screen.getAllByText('1 selected')[0]).toBeInTheDocument();
    expect(useViewerStore.getState().viewMode).toBe('grid');
    fireEvent.click(within(markedActions).getByRole('button', { name: 'Clear Marked' }));
    expect(useViewerStore.getState().markedPaths).toEqual([]);
    expect(screen.getAllByText('1 selected')[0]).toBeInTheDocument();
  });

  it('jumps to the last marked image after clearing a search and curation filter', () => {
    const images = ['favorite.jpg', 'last-marked.jpg', 'other.jpg'].map((file_name, index) => ({
      path: `C:/images/${file_name}`,
      file_name,
      extension: 'jpg',
      size_bytes: index + 1,
      modified_at: String(index),
    }));
    useViewerStore.getState().setImages(images);
    useViewerStore.getState().syncFavoriteFilter({
      'C:/images/favorite.jpg': { favorite: true, rating: 0, updated_at: 1 },
    });
    useViewerStore.getState().setCurationFilter('favorites');
    useViewerStore.setState({ markedPaths: ['C:/images/last-marked.jpg'], currentIndex: 0 });

    render(
      <ContactSheet
        onExitGridView={vi.fn(async () => true)}
        onGoHome={() => undefined}
        onOpenFile={() => undefined}
        onOpenFolder={() => undefined}
        onRefreshFolder={() => undefined}
        onStartSlideshow={() => undefined}
      />
    );
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search filenames' }), {
      target: { value: 'favorite' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Marked image actions' }));
    fireEvent.click(screen.getByRole('button', { name: 'Go to Last Marked' }));

    expect(useViewerStore.getState().curationFilter).toBe('all');
    expect(useViewerStore.getState().currentImagePath).toBe('C:/images/last-marked.jpg');
    expect(screen.getByRole('searchbox', { name: 'Search filenames' })).toHaveValue('');
  });

  it('runs marked copy, move, and delete operations against marks rather than selection', async () => {
    const images = createContactSheetImages(3);
    useViewerStore.setState({
      currentIndex: 2,
      images,
      markedPaths: [images[0].path, images[1].path],
    });
    transferImagesToDestinationMock.mockResolvedValueOnce({
      successes: [
        { sourcePath: images[0].path, targetPath: 'D:/Favorites/0.jpg' },
        { sourcePath: images[1].path, targetPath: 'D:/Favorites/1.jpg' },
      ],
      failures: [],
    });
    transferImagesToDestinationMock.mockResolvedValueOnce({
      successes: [{ sourcePath: images[1].path, targetPath: 'D:/Favorites/1.jpg' }],
      failures: [{ sourcePath: images[0].path, error: 'locked' }],
    });

    render(
      <ContactSheet
        onExitGridView={vi.fn(async () => true)}
        onGoHome={() => undefined}
        onOpenFile={() => undefined}
        onOpenFolder={() => undefined}
        onRefreshFolder={() => undefined}
        onStartSlideshow={() => undefined}
      />
    );
    fireEvent.click(screen.getByRole('gridcell', { name: '2.jpg' }), { ctrlKey: true });
    fireEvent.click(screen.getByRole('button', { name: 'Marked image actions' }));
    let markedActions = screen.getByRole('toolbar', { name: 'Marked image actions' });
    const copyMenu = within(markedActions).getByLabelText('Copy marked images to a destination');
    fireEvent.click(copyMenu);
    fireEvent.click(
      within(copyMenu.closest('details')!).getByRole('button', { name: 'Favorites' })
    );
    await waitFor(() =>
      expect(transferImagesToDestinationMock).toHaveBeenNthCalledWith(
        1,
        [images[0].path, images[1].path],
        { id: 'fav', label: 'Favorites', path: 'D:/Favorites' },
        'copy'
      )
    );
    expect(useViewerStore.getState().markedPaths).toEqual([]);

    act(() => useViewerStore.setState({ markedPaths: [images[0].path, images[1].path] }));
    fireEvent.click(screen.getByRole('button', { name: 'Marked image actions' }));
    markedActions = screen.getByRole('toolbar', { name: 'Marked image actions' });
    const moveMenu = within(markedActions).getByLabelText('Move marked images to a destination');
    fireEvent.click(moveMenu);
    fireEvent.click(
      within(moveMenu.closest('details')!).getByRole('button', { name: 'Favorites' })
    );
    await waitFor(() =>
      expect(transferImagesToDestinationMock).toHaveBeenNthCalledWith(
        2,
        [images[0].path, images[1].path],
        { id: 'fav', label: 'Favorites', path: 'D:/Favorites' },
        'move'
      )
    );
    expect(useViewerStore.getState().images.map((image) => image.path)).toEqual([
      images[0].path,
      images[2].path,
    ]);
    expect(useViewerStore.getState().markedPaths).toEqual([images[0].path]);
    expect(useViewerStore.getState().currentIndex).toBe(1);
    expect(useViewerStore.getState().markedPaths).not.toEqual(['C:/images/2.jpg']);

    fireEvent.click(screen.getByRole('button', { name: 'Marked image actions' }));
    fireEvent.click(screen.getByRole('button', { name: 'Delete Marked' }));
    await waitFor(() =>
      expect(deleteImagesMock).toHaveBeenCalledWith({
        imagePaths: [images[0].path],
        removeImagesByPaths: expect.any(Function),
      })
    );
  });

  it('toggles marks on ordinary clicks only while grid marking mode is enabled', () => {
    const images = ['a.jpg', 'b.jpg', 'c.jpg'].map((file_name, index) => ({
      path: `C:/images/${file_name}`,
      file_name,
      extension: 'jpg',
      size_bytes: index + 1,
      modified_at: String(index),
    }));
    useViewerStore.setState({ currentIndex: 0, viewMode: 'grid', images, markedPaths: [] });
    useCurationStore.setState({
      curationByPath: {
        'C:/images/a.jpg': {
          path: 'C:/images/a.jpg',
          favorite: true,
          rating: 0,
          updated_at: 1,
        },
        'C:/images/b.jpg': {
          path: 'C:/images/b.jpg',
          favorite: true,
          rating: 0,
          updated_at: 1,
        },
      },
    });

    render(
      <ContactSheet
        onExitGridView={vi.fn(async () => true)}
        onGoHome={() => undefined}
        onOpenFile={() => undefined}
        onOpenFolder={() => undefined}
        onRefreshFolder={() => undefined}
        onStartSlideshow={() => undefined}
      />
    );

    const mode = screen.getByRole('button', { name: 'Mark images' });
    expect(mode).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(mode);
    expect(mode).toHaveAttribute('aria-pressed', 'true');
    expect(
      screen.getByText('Click images to mark or unmark. Enter opens the image.')
    ).toBeVisible();

    fireEvent.click(screen.getByRole('gridcell', { name: 'a.jpg' }));
    fireEvent.click(screen.getByRole('gridcell', { name: 'b.jpg' }));
    fireEvent.click(screen.getByRole('gridcell', { name: 'a.jpg' }));

    expect(useViewerStore.getState().markedPaths).toEqual(['C:/images/b.jpg']);
    expect(useViewerStore.getState().viewMode).toBe('grid');
    expect(useViewerStore.getState().currentIndex).toBe(0);
    expect(useCurationStore.getState().curationByPath['C:/images/a.jpg']?.favorite).toBe(true);
    expect(screen.getByRole('gridcell', { name: 'a.jpg' })).toHaveAttribute(
      'aria-description',
      'Not marked. Current image. Favourite'
    );
    expect(screen.getByRole('gridcell', { name: 'b.jpg' })).toHaveAttribute(
      'aria-description',
      'Marked. Favourite'
    );
    expect(screen.getByText('✓')).toBeInTheDocument();
    expect(screen.getAllByText('1 marked')[0]).toBeInTheDocument();

    fireEvent.click(screen.getByRole('gridcell', { name: 'b.jpg' }), { ctrlKey: true });
    expect(useViewerStore.getState().markedPaths).toEqual(['C:/images/b.jpg']);
    expect(screen.getByRole('gridcell', { name: 'b.jpg' })).toHaveAttribute(
      'aria-description',
      'Marked. Selected. Current image. Favourite'
    );
  });

  it('handles M once from a focused grid cell, keeps Space as selection, and Enter opens the viewer', () => {
    const images = createContactSheetImages(3);
    useViewerStore.setState({
      currentIndex: 0,
      currentImagePath: images[0]?.path ?? null,
      viewMode: 'grid',
      images,
      markedPaths: [],
    });
    const toggleFavorite = vi.fn(async () => undefined);
    const keyboard = renderHook(() =>
      useAppKeyboardShortcuts({
        openFilePicker: vi.fn(),
        goNext: vi.fn(() => true),
        goPrev: vi.fn(() => true),
        goFirst: vi.fn(),
        goLast: vi.fn(),
        refreshFolder: vi.fn(),
        startSlideshow: vi.fn(),
        stopSlideshow: vi.fn(),
        toggleSlideshowPause: vi.fn(),
        openCommandPalette: vi.fn(),
        togglePerformanceTelemetry: vi.fn(),
        handleExitGridView: vi.fn(async () => true),
        toggleFavorite,
        setRating: vi.fn(),
      })
    );
    const { unmount } = render(
      <ContactSheet
        onExitGridView={vi.fn(async () => true)}
        onGoHome={() => undefined}
        onOpenFile={() => undefined}
        onOpenFolder={() => undefined}
        onRefreshFolder={() => undefined}
        onStartSlideshow={() => undefined}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Mark images' }));
    const firstCell = screen.getByRole('gridcell', { name: '0.jpg' });
    fireEvent.click(firstCell, { ctrlKey: true });
    expect(firstCell).toHaveAttribute('aria-selected', 'true');
    expect(useViewerStore.getState().markedPaths).toEqual([]);

    const secondCell = screen.getByRole('gridcell', { name: '1.jpg' });
    fireEvent.keyDown(secondCell, { key: ' ' });
    expect(useViewerStore.getState().markedPaths).toEqual([]);
    expect(useViewerStore.getState().viewMode).toBe('grid');

    fireEvent.keyDown(firstCell, { key: 'm' });
    expect(useViewerStore.getState().markedPaths).toEqual([images[0]?.path]);
    fireEvent.keyDown(screen.getByRole('searchbox', { name: 'Search filenames' }), { key: 'm' });
    expect(useViewerStore.getState().markedPaths).toEqual([images[0]?.path]);

    fireEvent.keyDown(firstCell, { key: 'Enter' });
    expect(useViewerStore.getState().viewMode).toBe('viewer');
    expect(useViewerStore.getState().currentIndex).toBe(0);

    unmount();
    keyboard.unmount();
  });

  it('preserves no-anchor Shift-click selection behavior while marking mode is enabled', () => {
    const images = createContactSheetImages(2);
    useViewerStore.setState({
      currentIndex: 0,
      viewMode: 'grid',
      images,
      markedPaths: [],
    });

    render(
      <ContactSheet
        onExitGridView={vi.fn(async () => true)}
        onGoHome={() => undefined}
        onOpenFile={() => undefined}
        onOpenFolder={() => undefined}
        onRefreshFolder={() => undefined}
        onStartSlideshow={() => undefined}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Mark images' }));
    fireEvent.click(screen.getByRole('gridcell', { name: '1.jpg' }), { shiftKey: true });

    expect(useViewerStore.getState().markedPaths).toEqual([]);
    expect(useViewerStore.getState().currentIndex).toBe(1);
    expect(useViewerStore.getState().viewMode).toBe('viewer');
  });

  it('marks and unmarks a selected snapshot without removing marks outside the search', () => {
    const images = [
      { path: 'C:/images/match-a.jpg', file_name: 'match-a.jpg' },
      { path: 'C:/images/match-b.jpg', file_name: 'match-b.jpg' },
      { path: 'C:/images/other.jpg', file_name: 'other.jpg' },
    ].map((image, index) => ({
      ...image,
      extension: 'jpg',
      size_bytes: index + 1,
      modified_at: String(index),
    }));
    useViewerStore.setState({
      currentIndex: 0,
      viewMode: 'grid',
      images,
      markedPaths: ['C:/images/other.jpg', 'D:/outside-search.jpg'],
    });

    render(
      <ContactSheet
        onExitGridView={vi.fn(async () => true)}
        onGoHome={() => undefined}
        onOpenFile={() => undefined}
        onOpenFolder={() => undefined}
        onRefreshFolder={() => undefined}
        onStartSlideshow={() => undefined}
      />
    );

    fireEvent.change(screen.getByRole('searchbox', { name: 'Search filenames' }), {
      target: { value: 'match' },
    });
    fireEvent.click(screen.getByRole('gridcell', { name: 'match-a.jpg' }), { ctrlKey: true });
    fireEvent.click(screen.getByRole('gridcell', { name: 'match-b.jpg' }), { ctrlKey: true });
    fireEvent.click(screen.getByRole('button', { name: 'Mark selected' }));
    expect(useViewerStore.getState().markedPaths).toEqual([
      'C:/images/other.jpg',
      'D:/outside-search.jpg',
      'C:/images/match-a.jpg',
      'C:/images/match-b.jpg',
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Mark selected' }));
    expect(useViewerStore.getState().markedPaths).toHaveLength(4);
    fireEvent.click(screen.getByRole('button', { name: 'Unmark selected' }));
    expect(useViewerStore.getState().markedPaths).toEqual([
      'C:/images/other.jpg',
      'D:/outside-search.jpg',
    ]);
    expect(screen.getAllByText('2 selected')[0]).toBeInTheDocument();
    expect(useViewerStore.getState().viewMode).toBe('grid');
  });

  it('exposes bounded grid zoom controls and keeps zoom size for a remounted grid', () => {
    const { unmount } = render(
      <ContactSheet
        onExitGridView={vi.fn(async () => true)}
        onGoHome={() => undefined}
        onOpenFile={() => undefined}
        onOpenFolder={() => undefined}
        onRefreshFolder={() => undefined}
        onStartSlideshow={() => undefined}
      />
    );

    const slider = screen.getByRole('slider', { name: 'Grid thumbnail size' });
    expect(slider).toHaveValue('140');
    expect(screen.getByRole('button', { name: 'Zoom grid out' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Mark images' }));
    fireEvent.click(screen.getByRole('button', { name: 'Zoom grid in' }));
    expect(useViewerStore.getState().gridThumbnailSize).toBe(160);
    expect(slider).toHaveValue('160');
    slider.focus();
    fireEvent.change(slider, { target: { value: '300' } });
    expect(document.activeElement).toBe(slider);
    expect(screen.getByRole('button', { name: 'Zoom grid in' })).toBeDisabled();
    unmount();

    useViewerStore.getState().setGridThumbnailSize(100);
    render(
      <ContactSheet
        onExitGridView={vi.fn(async () => true)}
        onGoHome={() => undefined}
        onOpenFile={() => undefined}
        onOpenFolder={() => undefined}
        onRefreshFolder={() => undefined}
        onStartSlideshow={() => undefined}
      />
    );
    expect(screen.getByRole('slider', { name: 'Grid thumbnail size' })).toHaveValue('100');
    expect(screen.getByRole('button', { name: 'Zoom grid out' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Mark images' })).toHaveAttribute(
      'aria-pressed',
      'false'
    );
  });

  it('keeps the first visible result and fractional row offset anchored when zoom changes', () => {
    const images = createContactSheetImages(1_000);
    useViewerStore.setState({ currentIndex: 0, images });
    const animationFrames = mockAnimationFrames();
    const originalResizeObserver = globalThis.ResizeObserver;
    let triggerResize: (() => void) | null = null;
    vi.stubGlobal(
      'ResizeObserver',
      class ResizeObserverMock {
        constructor(callback: ResizeObserverCallback) {
          triggerResize = () => callback([], this);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );

    try {
      const { container } = render(
        <ContactSheet
          onExitGridView={vi.fn(async () => true)}
          onGoHome={() => undefined}
          onOpenFile={() => undefined}
          onOpenFolder={() => undefined}
          onRefreshFolder={() => undefined}
          onStartSlideshow={() => undefined}
        />
      );
      const content = container.querySelector('.contact-sheet-content') as HTMLDivElement;
      Object.defineProperty(content, 'clientWidth', { configurable: true, value: 1_200 });
      Object.defineProperty(content, 'clientHeight', { configurable: true, value: 500 });
      act(() => triggerResize?.());
      content.scrollTop = 24 + 10 * 188 + 94;
      fireEvent.scroll(content);
      act(() => animationFrames.flushNextFrame());
      fireEvent.click(screen.getByRole('button', { name: 'Zoom grid in' }));

      expect(useViewerStore.getState().gridThumbnailSize).toBe(160);
      expect(content.scrollTop).toBeCloseTo(24 + 11 * 208 + 104);
      expect(screen.getByRole('gridcell', { name: '70.jpg' })).toBeInTheDocument();
      expect(useViewerStore.getState().currentIndex).toBe(0);
    } finally {
      animationFrames.restore();
      vi.stubGlobal('ResizeObserver', originalResizeObserver);
    }
  });

  it('reveals a deep current image after the first grid measurement settles', async () => {
    const images = createContactSheetImages(1_000);
    useViewerStore.setState({ currentIndex: 900, images });
    const originalResizeObserver = globalThis.ResizeObserver;
    let triggerResize: (() => void) | null = null;
    vi.stubGlobal(
      'ResizeObserver',
      class ResizeObserverMock {
        constructor(callback: ResizeObserverCallback) {
          triggerResize = () => callback([], this);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );

    try {
      const { container } = render(
        <ContactSheet
          onExitGridView={vi.fn(async () => true)}
          onGoHome={() => undefined}
          onOpenFile={() => undefined}
          onOpenFolder={() => undefined}
          onRefreshFolder={() => undefined}
          onStartSlideshow={() => undefined}
        />
      );
      const content = container.querySelector('.contact-sheet-content') as HTMLDivElement;
      const scrollTo = vi.fn();
      Object.defineProperties(content, {
        clientWidth: { configurable: true, value: 1_200 },
        clientHeight: { configurable: true, value: 500 },
        scrollTo: { configurable: true, value: scrollTo },
      });

      expect(scrollTo).not.toHaveBeenCalled();
      act(() => triggerResize?.());

      await waitFor(() => expect(scrollTo).toHaveBeenCalled());
      const revealTop = scrollTo.mock.calls[scrollTo.mock.calls.length - 1]?.[0]?.top;
      expect(revealTop).toBeGreaterThan(0);

      const revealCount = scrollTo.mock.calls.length;
      fireEvent.click(screen.getByRole('button', { name: 'Zoom grid in' }));
      expect(scrollTo).toHaveBeenCalledTimes(revealCount);
    } finally {
      vi.stubGlobal('ResizeObserver', originalResizeObserver);
    }
  });

  it('uses measured columns when the initial grid measurement is available on mount', async () => {
    const images = createContactSheetImages(1_000);
    useViewerStore.setState({ currentIndex: 900, images });
    const originalWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientWidth');
    const originalHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    const originalScrollTo = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollTo');
    const scrollTo = vi.fn();
    Object.defineProperties(HTMLElement.prototype, {
      clientWidth: { configurable: true, value: 1_200 },
      clientHeight: { configurable: true, value: 500 },
      scrollTo: { configurable: true, value: scrollTo },
    });

    try {
      render(
        <ContactSheet
          onExitGridView={vi.fn(async () => true)}
          onGoHome={() => undefined}
          onOpenFile={() => undefined}
          onOpenFolder={() => undefined}
          onRefreshFolder={() => undefined}
          onStartSlideshow={() => undefined}
        />
      );

      await waitFor(() => expect(scrollTo).toHaveBeenCalled());
      const revealTop = scrollTo.mock.calls[scrollTo.mock.calls.length - 1]?.[0]?.top;
      // 1,200px content width yields seven 140px columns. A one-column first pass would
      // produce a target near 170,000px for index 900 instead of this measured-row target.
      expect(revealTop).toBe(24 + 127 * 188);
    } finally {
      if (originalWidth) Object.defineProperty(HTMLElement.prototype, 'clientWidth', originalWidth);
      else delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
      if (originalHeight)
        Object.defineProperty(HTMLElement.prototype, 'clientHeight', originalHeight);
      else delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
      if (originalScrollTo)
        Object.defineProperty(HTMLElement.prototype, 'scrollTo', originalScrollTo);
      else delete (HTMLElement.prototype as unknown as { scrollTo?: typeof scrollTo }).scrollTo;
    }
  });

  it('marks offscreen selected results in a large virtualized folder', () => {
    const images = createContactSheetImages(10_000);
    useViewerStore.setState({ currentIndex: 0, images });

    render(
      <ContactSheet
        onExitGridView={vi.fn(async () => true)}
        onGoHome={() => undefined}
        onOpenFile={() => undefined}
        onOpenFolder={() => undefined}
        onRefreshFolder={() => undefined}
        onStartSlideshow={() => undefined}
      />
    );

    expect(screen.getAllByRole('gridcell').length).toBeLessThan(100);
    fireEvent.click(screen.getByRole('gridcell', { name: '0.jpg' }), { ctrlKey: true });
    fireEvent.click(screen.getByRole('button', { name: 'Select All' }));
    fireEvent.click(screen.getByRole('button', { name: 'Mark selected' }));
    expect(useViewerStore.getState().markedPaths).toHaveLength(10_000);
    expect(useViewerStore.getState().markedPaths).toContain('C:/images/9999.jpg');
    expect(screen.getAllByRole('gridcell').length).toBeLessThan(100);
  });

  it('searches filenames and opens a result using its source index', () => {
    useViewerStore.setState({
      currentIndex: 0,
      images: [
        {
          path: 'first',
          file_name: 'first.jpg',
          extension: 'jpg',
          size_bytes: 1,
          modified_at: '1',
        },
        {
          path: 'hidden',
          file_name: 'hidden.jpg',
          extension: 'jpg',
          size_bytes: 2,
          modified_at: '2',
        },
        {
          path: 'target',
          file_name: 'target.png',
          extension: 'png',
          size_bytes: 3,
          modified_at: '3',
        },
      ],
    });
    render(
      <ContactSheet
        onExitGridView={vi.fn(async () => true)}
        onGoHome={() => undefined}
        onOpenFile={() => undefined}
        onOpenFolder={() => undefined}
        onRefreshFolder={() => undefined}
        onStartSlideshow={() => undefined}
      />
    );

    const input = screen.getByRole('searchbox', {
      name: 'Search filenames',
    }) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'target' } });
    expect(screen.getByText('1 of 3 images')).toBeInTheDocument();
    fireEvent.click(screen.getByText('target.png'));
    expect(useViewerStore.getState().currentIndex).toBe(2);
    expect(useViewerStore.getState().viewMode).toBe('viewer');
  });

  it('keeps an ordinary click in grid mode when the projector is open', () => {
    projectorState.isProjectorOpen = true;
    useViewerStore.setState({
      currentIndex: 0,
      viewMode: 'grid',
      images: createContactSheetImages(2),
    });
    render(
      <ContactSheet
        onExitGridView={vi.fn(async () => true)}
        onGoHome={() => undefined}
        onOpenFile={() => undefined}
        onOpenFolder={() => undefined}
        onRefreshFolder={() => undefined}
        onStartSlideshow={() => undefined}
      />
    );

    fireEvent.click(screen.getByRole('gridcell', { name: '1.jpg' }));
    expect(useViewerStore.getState().currentIndex).toBe(1);
    expect(useViewerStore.getState().viewMode).toBe('grid');
    expect(useViewerStore.getState().markedPaths).toEqual([]);
  });

  it('uses displayed result order for shift selection and removes hidden selections', () => {
    useViewerStore.setState({
      currentIndex: 0,
      images: [
        {
          path: 'match-a',
          file_name: 'match-a.jpg',
          extension: 'jpg',
          size_bytes: 1,
          modified_at: '1',
        },
        {
          path: 'hidden',
          file_name: 'hidden.jpg',
          extension: 'jpg',
          size_bytes: 2,
          modified_at: '2',
        },
        {
          path: 'match-b',
          file_name: 'match-b.jpg',
          extension: 'jpg',
          size_bytes: 3,
          modified_at: '3',
        },
      ],
    });
    render(
      <ContactSheet
        onExitGridView={vi.fn(async () => true)}
        onGoHome={() => undefined}
        onOpenFile={() => undefined}
        onOpenFolder={() => undefined}
        onRefreshFolder={() => undefined}
        onStartSlideshow={() => undefined}
      />
    );

    const input = screen.getByRole('searchbox', { name: 'Search filenames' });
    fireEvent.change(input, { target: { value: 'match' } });
    fireEvent.click(screen.getByText('match-a.jpg'), { ctrlKey: true });
    fireEvent.click(screen.getByText('match-b.jpg'), { shiftKey: true });
    expect(screen.getAllByText('2 selected')[0]).toBeInTheDocument();
    expect(screen.queryByText('hidden.jpg')).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: 'match-b' } });
    expect(screen.getAllByText('1 selected')[0]).toBeInTheDocument();
  });

  it('focuses search on Ctrl+F and clears before exiting on Escape', () => {
    const onExitGridView = vi.fn(async () => true);
    render(
      <ContactSheet
        onExitGridView={onExitGridView}
        onGoHome={() => undefined}
        onOpenFile={() => undefined}
        onOpenFolder={() => undefined}
        onRefreshFolder={() => undefined}
        onStartSlideshow={() => undefined}
      />
    );
    const input = screen.getByRole('searchbox', { name: 'Search filenames' });
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    expect(document.activeElement).toBe(input);
    fireEvent.change(input, { target: { value: 'current' } });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input).toHaveValue('');
    expect(onExitGridView).not.toHaveBeenCalled();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(onExitGridView).toHaveBeenCalledTimes(1);
  });

  it('keeps search focused while typing multiple characters', () => {
    useViewerStore.setState({
      currentIndex: 0,
      images: Array.from({ length: 8 }, (_, index) => ({
        path: `C:/images/${index}.jpg`,
        file_name: `photo-${index}.jpg`,
        extension: 'jpg',
        size_bytes: 1,
        modified_at: String(index),
      })),
    });

    render(
      <ContactSheet
        onExitGridView={vi.fn(async () => true)}
        onGoHome={() => undefined}
        onOpenFile={() => undefined}
        onOpenFolder={() => undefined}
        onRefreshFolder={() => undefined}
        onStartSlideshow={() => undefined}
      />
    );

    const input = screen.getByRole('searchbox', { name: 'Search filenames' }) as HTMLInputElement;
    input.focus();
    for (const character of 'photo-7') {
      fireEvent.change(input, { target: { value: input.value + character } });
      expect(document.activeElement).toBe(input);
    }
    expect(input).toHaveValue('photo-7');
  });

  it('preserves grid scroll when the same folder is published with new image identities', () => {
    const images = createContactSheetImages(40);
    useViewerStore.setState({ currentIndex: 0, images });
    const animationFrames = mockAnimationFrames();

    try {
      const { container, unmount } = render(
        <ContactSheet
          onExitGridView={vi.fn(async () => true)}
          onGoHome={() => undefined}
          onOpenFile={() => undefined}
          onOpenFolder={() => undefined}
          onRefreshFolder={() => undefined}
          onStartSlideshow={() => undefined}
        />
      );
      const content = container.querySelector('.contact-sheet-content') as HTMLDivElement;
      content.scrollTop = 720;
      fireEvent.scroll(content);
      act(() => animationFrames.flushNextFrame());

      act(() => useViewerStore.setState({ images: images.map((image) => ({ ...image })) }));

      expect(content.scrollTop).toBe(720);
      expect(screen.getByRole('gridcell', { name: '4.jpg' })).toBeInTheDocument();
      unmount();
    } finally {
      animationFrames.restore();
    }
  });

  it('preserves grid scroll during a meaningful image-list reconciliation', () => {
    const images = createContactSheetImages(40);
    useViewerStore.setState({ currentIndex: 0, images });
    const animationFrames = mockAnimationFrames();

    try {
      const { container, unmount } = render(
        <ContactSheet
          onExitGridView={vi.fn(async () => true)}
          onGoHome={() => undefined}
          onOpenFile={() => undefined}
          onOpenFolder={() => undefined}
          onRefreshFolder={() => undefined}
          onStartSlideshow={() => undefined}
        />
      );
      const content = container.querySelector('.contact-sheet-content') as HTMLDivElement;
      content.scrollTop = 900;
      fireEvent.scroll(content);
      act(() => animationFrames.flushNextFrame());

      act(() =>
        useViewerStore.setState({
          images: [
            ...images,
            {
              path: 'C:/images/appended.jpg',
              file_name: 'appended.jpg',
              extension: 'jpg',
              size_bytes: 1,
              modified_at: '40',
            },
          ],
        })
      );

      expect(content.scrollTop).toBe(900);
      expect(screen.getByRole('gridcell', { name: '7.jpg' })).toBeInTheDocument();
      unmount();
    } finally {
      animationFrames.restore();
    }
  });

  it('clamps preserved scroll when a same-query result list shrinks', () => {
    const images = createContactSheetImages(40);
    useViewerStore.setState({ currentIndex: 0, images });
    const animationFrames = mockAnimationFrames();

    try {
      const { container, unmount } = render(
        <ContactSheet
          onExitGridView={vi.fn(async () => true)}
          onGoHome={() => undefined}
          onOpenFile={() => undefined}
          onOpenFolder={() => undefined}
          onRefreshFolder={() => undefined}
          onStartSlideshow={() => undefined}
        />
      );
      const content = container.querySelector('.contact-sheet-content') as HTMLDivElement;
      Object.defineProperty(content, 'clientHeight', { configurable: true, value: 400 });
      content.scrollTop = 1_800;
      fireEvent.scroll(content);
      act(() => animationFrames.flushNextFrame());

      act(() => useViewerStore.setState({ images: images.slice(0, 4) }));

      expect(content.scrollTop).toBeGreaterThan(0);
      expect(content.scrollTop).toBeLessThanOrEqual(720);
      expect(screen.getByRole('gridcell', { name: '3.jpg' })).toBeInTheDocument();
      unmount();
    } finally {
      animationFrames.restore();
    }
  });

  it('resets the grid scroll and virtual window when the normalized query changes', () => {
    const images = createContactSheetImages(40);
    useViewerStore.setState({ currentIndex: 0, images });
    const animationFrames = mockAnimationFrames();

    try {
      const { container, unmount } = render(
        <ContactSheet
          onExitGridView={vi.fn(async () => true)}
          onGoHome={() => undefined}
          onOpenFile={() => undefined}
          onOpenFolder={() => undefined}
          onRefreshFolder={() => undefined}
          onStartSlideshow={() => undefined}
        />
      );
      const content = container.querySelector('.contact-sheet-content') as HTMLDivElement;
      content.scrollTop = 900;
      fireEvent.scroll(content);
      act(() => animationFrames.flushNextFrame());
      expect(screen.getByRole('gridcell', { name: '7.jpg' })).toBeInTheDocument();

      const input = screen.getByRole('searchbox', { name: 'Search filenames' });
      fireEvent.change(input, { target: { value: 'jpg' } });

      expect(content.scrollTop).toBe(0);
      expect(screen.getByRole('gridcell', { name: '0.jpg' })).toBeInTheDocument();
      expect(screen.queryByRole('gridcell', { name: '7.jpg' })).not.toBeInTheDocument();

      content.scrollTop = 900;
      fireEvent.scroll(content);
      act(() => animationFrames.flushNextFrame());
      fireEvent.change(input, { target: { value: ' JPG ' } });
      expect(content.scrollTop).toBe(900);
      unmount();
    } finally {
      animationFrames.restore();
    }
  });

  it('commits the latest scroll sample received before one animation frame', () => {
    const images = createContactSheetImages(80);
    useViewerStore.setState({ currentIndex: 0, images });
    const animationFrames = mockAnimationFrames();

    try {
      const { container, unmount } = render(
        <ContactSheet
          onExitGridView={vi.fn(async () => true)}
          onGoHome={() => undefined}
          onOpenFile={() => undefined}
          onOpenFolder={() => undefined}
          onRefreshFolder={() => undefined}
          onStartSlideshow={() => undefined}
        />
      );
      const content = container.querySelector('.contact-sheet-content') as HTMLDivElement;
      content.scrollTop = 100;
      fireEvent.scroll(content);
      content.scrollTop = 1_800;
      fireEvent.scroll(content);

      expect(animationFrames.pendingFrames).toHaveLength(1);
      act(() => animationFrames.flushNextFrame());

      expect(screen.getByRole('gridcell', { name: '10.jpg' })).toBeInTheDocument();
      expect(screen.queryByRole('gridcell', { name: '0.jpg' })).not.toBeInTheDocument();
      unmount();
    } finally {
      animationFrames.restore();
    }
  });

  it('admits visible misses immediately and leaves overscan idle-gated', () => {
    vi.useFakeTimers();
    const images = createContactSheetImages(80);
    useViewerStore.setState({ currentIndex: 0, images });
    const animationFrames = mockAnimationFrames();

    try {
      const { container, unmount } = render(
        <ContactSheet
          onExitGridView={vi.fn(async () => true)}
          onGoHome={() => undefined}
          onOpenFile={() => undefined}
          onOpenFolder={() => undefined}
          onRefreshFolder={() => undefined}
          onStartSlideshow={() => undefined}
        />
      );
      const content = container.querySelector('.contact-sheet-content') as HTMLDivElement;
      Object.defineProperty(content, 'clientHeight', { configurable: true, value: 400 });
      Object.defineProperty(content, 'scrollHeight', { configurable: true, value: 12_000 });
      preloadThumbnailsMock.mockClear();

      act(() => {
        content.scrollTop = 100;
        fireEvent.scroll(content);
        content.scrollTop = 900;
        fireEvent.scroll(content);
        content.scrollTop = 1_800;
        fireEvent.scroll(content);
      });
      act(() => {
        animationFrames.flushNextFrame();
      });
      expect(preloadThumbnailsMock).toHaveBeenCalledTimes(1);

      act(() => {
        vi.advanceTimersByTime(99);
      });
      expect(preloadThumbnailsMock).toHaveBeenCalledTimes(1);
      act(() => {
        vi.advanceTimersByTime(1);
      });

      expect(preloadThumbnailsMock).toHaveBeenCalledTimes(2);
      const requests = preloadThumbnailsMock.mock.calls[1]?.[0] as Array<{ path: string }>;
      const immediate = preloadThumbnailsMock.mock.calls[0]?.[0] as Array<{ path: string }>;
      expect(immediate.map(({ path }) => path)).toContain('C:/images/9.jpg');
      expect(preloadThumbnailsMock.mock.calls[0]?.[1]?.priority).toBe('foreground-thumbnail');
      expect(preloadThumbnailsMock.mock.calls[1]?.[1]?.priority).toBe('visible-thumbnail');
      expect(requests.some(({ path }) => immediate.some((request) => request.path === path))).toBe(
        false
      );
      expect(requests.length).toBeGreaterThan(0);
      expect(requests[0]?.path).toBe('C:/images/6.jpg');
      expect(requests.some((request) => request.path === 'C:/images/0.jpg')).toBe(false);
      unmount();
    } finally {
      animationFrames.restore();
      vi.useRealTimers();
    }
  });

  it('refreshes only for thumbnail completions in the current virtual window', () => {
    vi.useFakeTimers();
    const images = createContactSheetImages(80);
    useViewerStore.setState({ currentIndex: 0, images });
    const animationFrames = mockAnimationFrames();

    try {
      const contactSheet = () => (
        <ContactSheet
          onExitGridView={vi.fn(async () => true)}
          onGoHome={() => undefined}
          onOpenFile={() => undefined}
          onOpenFolder={() => undefined}
          onRefreshFolder={() => undefined}
          onStartSlideshow={() => undefined}
        />
      );
      const rendered = render(contactSheet());
      const { container, unmount } = rendered;
      const content = container.querySelector('.contact-sheet-content') as HTMLDivElement;
      Object.defineProperty(content, 'clientHeight', { configurable: true, value: 400 });
      expect(content.style.overflowAnchor).toBe('none');

      act(() => {
        vi.advanceTimersByTime(100);
      });
      const oldViewportOnLoaded = preloadThumbnailsMock.mock.calls[0]?.[1]?.onLoaded;
      expect(oldViewportOnLoaded).toEqual(expect.any(Function));

      act(() => {
        content.scrollTop = 1_800;
        fireEvent.scroll(content);
        animationFrames.flushNextFrame();
      });
      act(() => {
        vi.advanceTimersByTime(100);
      });
      const currentViewportOnLoaded =
        preloadThumbnailsMock.mock.calls[preloadThumbnailsMock.mock.calls.length - 1]?.[1]
          ?.onLoaded;
      expect(currentViewportOnLoaded).toEqual(expect.any(Function));

      const scrollTo = vi.mocked(content.scrollTo);
      const scrollTopBeforeCompletion = content.scrollTop;
      scrollTo.mockClear();
      handleThumbnailLoadedMock.mockImplementation(() => {
        rendered.rerender(contactSheet());
      });
      handleThumbnailLoadedMock.mockClear();
      act(() => {
        oldViewportOnLoaded?.('C:/images/0.jpg');
      });
      expect(handleThumbnailLoadedMock).not.toHaveBeenCalled();

      act(() => {
        currentViewportOnLoaded?.('C:/images/7.jpg');
      });
      expect(handleThumbnailLoadedMock).toHaveBeenCalledTimes(1);
      expect(content.scrollTop).toBe(scrollTopBeforeCompletion);
      expect(scrollTo).not.toHaveBeenCalled();
      unmount();
    } finally {
      animationFrames.restore();
      vi.useRealTimers();
    }
  });

  it('prunes selected paths when images are removed from the active folder', () => {
    const images = createContactSheetImages(3);
    useViewerStore.setState({ currentIndex: 0, images });
    render(
      <ContactSheet
        onExitGridView={vi.fn(async () => true)}
        onGoHome={() => undefined}
        onOpenFile={() => undefined}
        onOpenFolder={() => undefined}
        onRefreshFolder={() => undefined}
        onStartSlideshow={() => undefined}
      />
    );

    fireEvent.click(screen.getByText('0.jpg'), { ctrlKey: true });
    fireEvent.click(screen.getByText('1.jpg'), { ctrlKey: true });
    expect(screen.getAllByText('2 selected')[0]).toBeInTheDocument();

    act(() => useViewerStore.setState({ images: [images[0], images[2]] }));

    expect(screen.getAllByText('1 selected')[0]).toBeInTheDocument();
  });

  it('focuses an off-screen target after End and Home virtualize it', () => {
    const images = Array.from({ length: 40 }, (_, index) => ({
      path: `C:/images/${index}.jpg`,
      file_name: `${index}.jpg`,
      extension: 'jpg',
      size_bytes: 1,
      modified_at: String(index),
    }));
    useViewerStore.setState({ currentIndex: 0, images });

    render(
      <ContactSheet
        onExitGridView={vi.fn(async () => true)}
        onGoHome={() => undefined}
        onOpenFile={() => undefined}
        onOpenFolder={() => undefined}
        onRefreshFolder={() => undefined}
        onStartSlideshow={() => undefined}
      />
    );

    fireEvent.keyDown(window, { key: 'End' });
    const lastCell = screen.getByRole('gridcell', { name: '39.jpg' });
    expect(document.activeElement).toBe(lastCell);

    fireEvent.keyDown(lastCell, { key: 'Home' });
    const firstCell = screen.getByRole('gridcell', { name: '0.jpg' });
    expect(document.activeElement).toBe(firstCell);
  });

  it('pages the grid scroll container with Page Up and Page Down', () => {
    const images = Array.from({ length: 40 }, (_, index) => ({
      path: `C:/images/${index}.jpg`,
      file_name: `${index}.jpg`,
      extension: 'jpg',
      size_bytes: 1,
      modified_at: String(index),
    }));
    useViewerStore.setState({ currentIndex: 0, images });

    const { container } = render(
      <ContactSheet
        onExitGridView={vi.fn(async () => true)}
        onGoHome={() => undefined}
        onOpenFile={() => undefined}
        onOpenFolder={() => undefined}
        onRefreshFolder={() => undefined}
        onStartSlideshow={() => undefined}
      />
    );
    const content = container.querySelector('.contact-sheet-content') as HTMLDivElement;
    Object.defineProperty(content, 'clientHeight', { configurable: true, value: 400 });
    Object.defineProperty(content, 'scrollHeight', { configurable: true, value: 2000 });
    content.scrollTop = 600;

    fireEvent.keyDown(window, { key: 'PageDown' });
    expect(content.scrollTo).toHaveBeenCalledWith({
      top: 1000,
      behavior: 'auto',
    });

    content.scrollTop = 1000;
    fireEvent.keyDown(window, { key: 'PageUp' });
    expect(content.scrollTo).toHaveBeenLastCalledWith({
      top: 600,
      behavior: 'auto',
    });
  });

  it('shows the no-match message while keeping search available', () => {
    render(
      <ContactSheet
        onExitGridView={vi.fn(async () => true)}
        onGoHome={() => undefined}
        onOpenFile={() => undefined}
        onOpenFolder={() => undefined}
        onRefreshFolder={() => undefined}
        onStartSlideshow={() => undefined}
      />
    );
    const input = screen.getByRole('searchbox', { name: 'Search filenames' });
    fireEvent.change(input, { target: { value: 'missing' } });
    expect(screen.getByText('No filenames match “missing”.')).toBeInTheDocument();
    expect(input).toBeInTheDocument();
  });

  it('can open projector mode from grid view actions', () => {
    render(
      <ContactSheet
        onExitGridView={vi.fn(async () => true)}
        onGoHome={() => undefined}
        onOpenFile={() => undefined}
        onOpenFolder={() => undefined}
        onRefreshFolder={() => undefined}
        onStartSlideshow={() => undefined}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Open projector mode' }));

    return waitFor(() => {
      expect(openSecondaryWindowMock).toHaveBeenCalledTimes(1);
      expect(refreshProjectorStateMock).toHaveBeenCalledTimes(1);
    });
  });

  it('starts slideshow from grid view after the grid exit flow succeeds', async () => {
    const onStartSlideshow = vi.fn();
    const onExitGridView = vi.fn(async () => {
      useViewerStore.getState().setViewMode('viewer');
      return true;
    });
    useViewerStore.setState({
      images: [
        {
          path: 'C:/images/current.jpg',
          file_name: 'current.jpg',
          extension: 'jpg',
          size_bytes: 1,
          modified_at: '1',
        },
        {
          path: 'C:/images/next.jpg',
          file_name: 'next.jpg',
          extension: 'jpg',
          size_bytes: 1,
          modified_at: '1',
        },
      ],
    });

    render(
      <ContactSheet
        onExitGridView={onExitGridView}
        onGoHome={() => undefined}
        onOpenFile={() => undefined}
        onOpenFolder={() => undefined}
        onRefreshFolder={() => undefined}
        onStartSlideshow={onStartSlideshow}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Start slideshow' }));

    await waitFor(() => {
      expect(onExitGridView).toHaveBeenCalledTimes(1);
      expect(onStartSlideshow).toHaveBeenCalledTimes(1);
      expect(useViewerStore.getState().viewMode).toBe('viewer');
    });
  });

  it('does not start slideshow when the grid exit flow is canceled', async () => {
    const onStartSlideshow = vi.fn();
    const onExitGridView = vi.fn(async () => false);
    useViewerStore.setState({
      images: [
        {
          path: 'C:/images/current.jpg',
          file_name: 'current.jpg',
          extension: 'jpg',
          size_bytes: 1,
          modified_at: '1',
        },
        {
          path: 'C:/images/next.jpg',
          file_name: 'next.jpg',
          extension: 'jpg',
          size_bytes: 1,
          modified_at: '1',
        },
      ],
    });

    render(
      <ContactSheet
        onExitGridView={onExitGridView}
        onGoHome={() => undefined}
        onOpenFile={() => undefined}
        onOpenFolder={() => undefined}
        onRefreshFolder={() => undefined}
        onStartSlideshow={onStartSlideshow}
      />
    );

    fireEvent.click(screen.getByRole('button', { name: 'Start slideshow' }));

    await waitFor(() => {
      expect(onExitGridView).toHaveBeenCalledTimes(1);
    });
    expect(onStartSlideshow).not.toHaveBeenCalled();
  });

  it('shows batch curation actions for selected grid images', async () => {
    useViewerStore.setState({
      images: [
        {
          path: 'C:/images/current.jpg',
          file_name: 'current.jpg',
          extension: 'jpg',
          size_bytes: 1,
          modified_at: '1',
        },
        {
          path: 'C:/images/next.jpg',
          file_name: 'next.jpg',
          extension: 'jpg',
          size_bytes: 1,
          modified_at: '1',
        },
      ],
    });

    render(
      <ContactSheet
        onExitGridView={vi.fn(async () => true)}
        onGoHome={() => undefined}
        onOpenFile={() => undefined}
        onOpenFolder={() => undefined}
        onRefreshFolder={() => undefined}
        onStartSlideshow={() => undefined}
      />
    );

    fireEvent.click(screen.getByText('current.jpg'), { ctrlKey: true });
    fireEvent.click(screen.getByText('next.jpg'), { ctrlKey: true });

    const bulkToolbar = screen.getByRole('toolbar', { name: 'Selected image actions' });
    expect(within(bulkToolbar).getByText('2 selected')).toBeInTheDocument();

    fireEvent.click(within(bulkToolbar).getByRole('button', { name: 'Favorite' }));
    await waitFor(() => {
      expect(writeImageCurationBatchMock).toHaveBeenCalledWith([
        { filePath: 'C:/images/current.jpg', favorite: true, rating: 0 },
        { filePath: 'C:/images/next.jpg', favorite: true, rating: 0 },
      ]);
    });

    fireEvent.click(within(bulkToolbar).getByRole('button', { name: 'Rate selected 5' }));
    await waitFor(() => {
      expect(writeImageCurationBatchMock).toHaveBeenCalledWith([
        { filePath: 'C:/images/current.jpg', favorite: true, rating: 5 },
        { filePath: 'C:/images/next.jpg', favorite: true, rating: 5 },
      ]);
    });
  });

  it('disables batch curation actions while a selected-image mutation is pending', async () => {
    const batch = createDeferredVoid();
    writeImageCurationBatchMock.mockReturnValue(batch.promise);
    useViewerStore.setState({
      images: [
        {
          path: 'C:/images/current.jpg',
          file_name: 'current.jpg',
          extension: 'jpg',
          size_bytes: 1,
          modified_at: '1',
        },
        {
          path: 'C:/images/next.jpg',
          file_name: 'next.jpg',
          extension: 'jpg',
          size_bytes: 1,
          modified_at: '1',
        },
      ],
    });

    render(
      <ContactSheet
        onExitGridView={vi.fn(async () => true)}
        onGoHome={() => undefined}
        onOpenFile={() => undefined}
        onOpenFolder={() => undefined}
        onRefreshFolder={() => undefined}
        onStartSlideshow={() => undefined}
      />
    );

    fireEvent.click(screen.getByText('current.jpg'), { ctrlKey: true });
    const bulkToolbar = screen.getByRole('toolbar', { name: 'Selected image actions' });
    fireEvent.click(within(bulkToolbar).getByRole('button', { name: 'Favorite' }));

    const rateFiveButton = within(bulkToolbar).getByRole('button', { name: 'Rate selected 5' });
    await waitFor(() => {
      expect(rateFiveButton).toBeDisabled();
    });

    fireEvent.click(rateFiveButton);
    expect(writeImageCurationBatchMock).toHaveBeenCalledTimes(1);

    batch.resolve();
    await waitFor(() => {
      expect(rateFiveButton).not.toBeDisabled();
    });
  });

  it('copies selected grid images to a quick destination', async () => {
    transferImagesToDestinationMock.mockResolvedValue({
      successes: [
        { sourcePath: 'C:/images/current.jpg', targetPath: 'D:/Favorites/current.jpg' },
        { sourcePath: 'C:/images/next.jpg', targetPath: 'D:/Favorites/next.jpg' },
      ],
      failures: [],
    });
    useViewerStore.setState({
      images: [
        {
          path: 'C:/images/current.jpg',
          file_name: 'current.jpg',
          extension: 'jpg',
          size_bytes: 1,
          modified_at: '1',
        },
        {
          path: 'C:/images/next.jpg',
          file_name: 'next.jpg',
          extension: 'jpg',
          size_bytes: 1,
          modified_at: '1',
        },
      ],
    });

    render(
      <ContactSheet
        onExitGridView={vi.fn(async () => true)}
        onGoHome={() => undefined}
        onOpenFile={() => undefined}
        onOpenFolder={() => undefined}
        onRefreshFolder={() => undefined}
        onStartSlideshow={() => undefined}
      />
    );

    fireEvent.click(screen.getByText('current.jpg'), { ctrlKey: true });
    fireEvent.click(screen.getByText('next.jpg'), { ctrlKey: true });
    const bulkToolbar = screen.getByRole('toolbar', { name: 'Selected image actions' });
    fireEvent.click(within(bulkToolbar).getByText('Copy To'));
    fireEvent.click(within(bulkToolbar).getAllByRole('button', { name: 'Favorites' })[0]);

    await waitFor(() => {
      expect(transferImagesToDestinationMock).toHaveBeenCalledWith(
        ['C:/images/current.jpg', 'C:/images/next.jpg'],
        { id: 'fav', label: 'Favorites', path: 'D:/Favorites' },
        'copy'
      );
      expect(showTransferResultMessageMock).toHaveBeenCalledWith(
        expect.objectContaining({ failures: [] }),
        { id: 'fav', label: 'Favorites', path: 'D:/Favorites' },
        'copy'
      );
    });
  });

  it('removes moved selected grid images from the folder view', async () => {
    transferImagesToDestinationMock.mockResolvedValue({
      successes: [{ sourcePath: 'C:/images/current.jpg', targetPath: 'D:/Favorites/current.jpg' }],
      failures: [],
    });
    useViewerStore.setState({
      images: [
        {
          path: 'C:/images/current.jpg',
          file_name: 'current.jpg',
          extension: 'jpg',
          size_bytes: 1,
          modified_at: '1',
        },
        {
          path: 'C:/images/next.jpg',
          file_name: 'next.jpg',
          extension: 'jpg',
          size_bytes: 1,
          modified_at: '1',
        },
      ],
    });

    render(
      <ContactSheet
        onExitGridView={vi.fn(async () => true)}
        onGoHome={() => undefined}
        onOpenFile={() => undefined}
        onOpenFolder={() => undefined}
        onRefreshFolder={() => undefined}
        onStartSlideshow={() => undefined}
      />
    );

    fireEvent.click(screen.getByText('current.jpg'), { ctrlKey: true });
    const bulkToolbar = screen.getByRole('toolbar', { name: 'Selected image actions' });
    fireEvent.click(within(bulkToolbar).getByText('Move To'));
    fireEvent.click(within(bulkToolbar).getAllByRole('button', { name: 'Favorites' })[1]);

    await waitFor(() => {
      expect(transferImagesToDestinationMock).toHaveBeenCalledWith(
        ['C:/images/current.jpg'],
        { id: 'fav', label: 'Favorites', path: 'D:/Favorites' },
        'move'
      );
      expect(useViewerStore.getState().images.map((image) => image.path)).toEqual([
        'C:/images/next.jpg',
      ]);
    });
  });

  it('deletes selected grid images from the bulk bar', async () => {
    useViewerStore.setState({
      images: [
        {
          path: 'C:/images/current.jpg',
          file_name: 'current.jpg',
          extension: 'jpg',
          size_bytes: 1,
          modified_at: '1',
        },
        {
          path: 'C:/images/next.jpg',
          file_name: 'next.jpg',
          extension: 'jpg',
          size_bytes: 1,
          modified_at: '1',
        },
      ],
    });

    render(
      <ContactSheet
        onExitGridView={vi.fn(async () => true)}
        onGoHome={() => undefined}
        onOpenFile={() => undefined}
        onOpenFolder={() => undefined}
        onRefreshFolder={() => undefined}
        onStartSlideshow={() => undefined}
      />
    );

    fireEvent.click(screen.getByText('current.jpg'), { ctrlKey: true });
    fireEvent.click(screen.getByText('next.jpg'), { ctrlKey: true });
    const bulkToolbar = screen.getByRole('toolbar', { name: 'Selected image actions' });
    fireEvent.click(within(bulkToolbar).getByRole('button', { name: 'Delete' }));

    await waitFor(() => {
      expect(deleteImagesMock).toHaveBeenCalledWith({
        imagePaths: ['C:/images/current.jpg', 'C:/images/next.jpg'],
        removeImagesByPaths: expect.any(Function),
      });
    });
  });

  it('closes the bulk quick-destination menu when clicking outside the overlay menus', async () => {
    useViewerStore.setState({
      images: [
        {
          path: 'C:/images/current.jpg',
          file_name: 'current.jpg',
          extension: 'jpg',
          size_bytes: 1,
          modified_at: '1',
        },
        {
          path: 'C:/images/next.jpg',
          file_name: 'next.jpg',
          extension: 'jpg',
          size_bytes: 1,
          modified_at: '1',
        },
      ],
    });

    render(
      <ContactSheet
        onExitGridView={vi.fn(async () => true)}
        onGoHome={() => undefined}
        onOpenFile={() => undefined}
        onOpenFolder={() => undefined}
        onRefreshFolder={() => undefined}
        onStartSlideshow={() => undefined}
      />
    );

    fireEvent.click(screen.getByText('current.jpg'), { ctrlKey: true });
    fireEvent.click(screen.getByText('next.jpg'), { ctrlKey: true });
    const copySelectedSummary = screen.getByLabelText('Copy selected images');
    const copySelectedMenu = copySelectedSummary.closest('details');
    expect(copySelectedMenu).not.toBeNull();

    fireEvent.click(copySelectedSummary);

    expect(copySelectedMenu).toHaveAttribute('open');

    fireEvent.pointerDown(document.body);

    await waitFor(() => {
      expect(copySelectedMenu).not.toHaveAttribute('open');
    });
  });

  it('restarts filename search when a new immutable catalog replaces the mounted listing', () => {
    const first = createContactSheetImages(2).map((image, index) => ({
      ...image,
      file_name: index === 0 ? 'map.jpg' : 'forest.jpg',
    }));
    useViewerStore.setState({ currentIndex: 0, images: first });
    render(
      <ContactSheet
        onExitGridView={vi.fn(async () => true)}
        onGoHome={() => undefined}
        onOpenFile={() => undefined}
        onOpenFolder={() => undefined}
        onRefreshFolder={() => undefined}
        onStartSlideshow={() => undefined}
      />
    );
    const input = screen.getByRole('searchbox', { name: 'Search filenames' });
    fireEvent.change(input, { target: { value: 'ma' } });
    fireEvent.change(input, { target: { value: 'map' } });
    expect(screen.getByRole('gridcell', { name: 'map.jpg' })).toBeInTheDocument();
    const next = first.map((image, index) => ({
      ...image,
      file_name: index === 0 ? 'forest.jpg' : 'new-map.jpg',
    }));
    act(() => useViewerStore.setState({ images: next }));
    expect(screen.queryByRole('gridcell', { name: 'map.jpg' })).not.toBeInTheDocument();
    expect(screen.getByRole('gridcell', { name: 'new-map.jpg' })).toBeInTheDocument();
    fireEvent.change(input, { target: { value: 'f' } });
    expect(screen.getByRole('gridcell', { name: 'forest.jpg' })).toBeInTheDocument();
  });
});
