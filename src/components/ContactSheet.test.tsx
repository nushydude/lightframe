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
import { useAiStore } from '../state/aiStore';
import { useViewerStore } from '../state/viewerStore';
import { useCurationStore } from '../state/curationStore';
import { useSettingsStore } from '../state/settingsStore';
import { useAppKeyboardShortcuts } from '../hooks/useAppKeyboardShortcuts';

const {
  copyCurrentImageMock,
  copyCurrentImageFileNameMock,
  copyCurrentImagePathMock,
  copyImagePathsMock,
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
  getPreviewAssetMock,
  requestFullAssetMock,
} = vi.hoisted(() => ({
  copyCurrentImageMock: vi.fn(async () => undefined),
  copyCurrentImageFileNameMock: vi.fn(async () => undefined),
  copyCurrentImagePathMock: vi.fn(async () => undefined),
  copyImagePathsMock: vi.fn(async () => undefined),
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
  getPreviewAssetMock: vi.fn(async (path: string) => `blob:preview:${path}`),
  requestFullAssetMock: vi.fn(async (path: string) => `asset://full:${path}`),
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
  writeImageCuration: writeImageCurationMock,
  writeImageCurationBatch: writeImageCurationBatchMock,
}));

vi.mock('../services/imageAssetCache', () => ({
  getPreviewAsset: getPreviewAssetMock,
  invalidateImageAsset: vi.fn(),
  requestFullAsset: requestFullAssetMock,
}));

vi.mock('../services/viewerActions', () => ({
  chooseQuickDestinationFolder: chooseQuickDestinationFolderMock,
  copyCurrentImage: copyCurrentImageMock,
  copyCurrentImageFileName: copyCurrentImageFileNameMock,
  copyCurrentImagePath: copyCurrentImagePathMock,
  copyImagePaths: copyImagePathsMock,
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
    useAiStore.getState().exitBestShotMode();
    useAiStore.getState().exitFaceMode();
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
    expect(useViewerStore.getState().markedPaths).toEqual([images[0]?.path, images[1]?.path]);
    fireEvent.keyDown(screen.getByRole('searchbox', { name: 'Search filenames' }), { key: 'm' });
    expect(useViewerStore.getState().markedPaths).toEqual([images[0]?.path, images[1]?.path]);

    fireEvent.keyDown(firstCell, { key: 'Enter' });
    expect(useViewerStore.getState().viewMode).toBe('viewer');
    expect(useViewerStore.getState().currentIndex).toBe(0);

    unmount();
    keyboard.unmount();
  });

  it('stays in grid view on no-anchor Shift-click selection while marking mode is enabled', () => {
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
    expect(useViewerStore.getState().viewMode).toBe('grid');
    expect(screen.getByRole('gridcell', { name: '1.jpg' })).toHaveAttribute(
      'aria-selected',
      'true'
    );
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
    expect(useViewerStore.getState().viewMode).toBe('grid');
    expect(useViewerStore.getState().gridPreviewPath).toBe('target');

    fireEvent.doubleClick(screen.getByRole('gridcell', { name: 'target.png' }));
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

  it('debounces consecutive rapid scroll-fling commits before admitting transient rows', () => {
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

      // First scroll commit admits immediately.
      act(() => {
        content.scrollTop = 900;
        fireEvent.scroll(content);
      });
      act(() => {
        animationFrames.flushNextFrame();
      });
      expect(preloadThumbnailsMock).toHaveBeenCalledTimes(1);

      // Consecutive fling frame within 16ms is debounced for 50ms.
      act(() => {
        vi.advanceTimersByTime(16);
        content.scrollTop = 1_800;
        fireEvent.scroll(content);
      });
      act(() => {
        animationFrames.flushNextFrame();
      });
      expect(preloadThumbnailsMock).toHaveBeenCalledTimes(1);

      act(() => {
        vi.advanceTimersByTime(50);
      });
      expect(preloadThumbnailsMock).toHaveBeenCalledTimes(2);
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

  describe('marquee drag selection', () => {
    function dispatchPointer(
      target: Window | Document | Node | Element,
      type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel',
      init: MouseEventInit & { pointerId?: number; isPrimary?: boolean } = {}
    ) {
      const event = new MouseEvent(type, {
        bubbles: true,
        cancelable: true,
        button: 0,
        ...init,
      });
      Object.defineProperties(event, {
        pointerId: { configurable: true, value: init.pointerId ?? 1 },
        isPrimary: { configurable: true, value: init.isPrimary ?? true },
      });
      fireEvent(target, event);
    }

    function setupMeasuredContactSheet(
      count: number,
      {
        width = 1_200,
        height = 500,
        onExitGridView = vi.fn(async () => true),
      }: {
        width?: number;
        height?: number;
        onExitGridView?: () => Promise<boolean>;
      } = {}
    ) {
      const images = createContactSheetImages(count);
      useViewerStore.setState({ currentIndex: 0, viewMode: 'grid', images, markedPaths: [] });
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

      const renderResult = render(
        <ContactSheet
          onExitGridView={onExitGridView}
          onGoHome={() => undefined}
          onOpenFile={() => undefined}
          onOpenFolder={() => undefined}
          onRefreshFolder={() => undefined}
          onStartSlideshow={() => undefined}
        />
      );
      const content = renderResult.container.querySelector(
        '.contact-sheet-content'
      ) as HTMLDivElement;
      Object.defineProperties(content, {
        clientWidth: { configurable: true, value: width },
        clientHeight: { configurable: true, value: height },
        scrollWidth: { configurable: true, value: width },
        scrollHeight: {
          configurable: true,
          value: Math.max(height, Math.ceil(count / 7) * 188 + 48),
        },
      });
      content.getBoundingClientRect = () =>
        ({
          left: 0,
          top: 0,
          right: width,
          bottom: height,
          width,
          height,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect;
      act(() => triggerResize?.());

      return {
        ...renderResult,
        content,
        images,
        onExitGridView,
        restore: () => {
          vi.stubGlobal('ResizeObserver', originalResizeObserver);
        },
      };
    }

    it('selects intersecting tiles via marquee drag from empty space or a tile and suppresses post-drag click', () => {
      const sheet = setupMeasuredContactSheet(14);
      try {
        // 1200px width -> 7 columns of 140px (gap 20px), gridOriginX = 50, topPadding = 24, rowPitch = 188.
        // Col 0: [50..190], Col 1: [210..350]. Row 0: [24..192], Row 1: [212..380].
        dispatchPointer(sheet.content, 'pointerdown', { button: 0, clientX: 10, clientY: 10 });
        expect(screen.queryByTestId('contact-sheet-marquee')).not.toBeInTheDocument();

        // Movement <= 5px does not activate marquee
        dispatchPointer(window, 'pointermove', { clientX: 14, clientY: 10 });
        expect(screen.queryByTestId('contact-sheet-marquee')).not.toBeInTheDocument();

        // Drag across cols 0..1, rows 0..1 -> indices 0, 1, 7, 8
        dispatchPointer(window, 'pointermove', { clientX: 260, clientY: 250 });
        const marquee = screen.getByTestId('contact-sheet-marquee');
        expect(marquee).toBeInTheDocument();
        expect(sheet.content).toHaveClass('is-marquee-dragging');
        expect(screen.getAllByText('4 selected')[0]).toBeInTheDocument();
        expect(screen.getByRole('gridcell', { name: '0.jpg' })).toHaveAttribute(
          'aria-selected',
          'true'
        );
        expect(screen.getByRole('gridcell', { name: '1.jpg' })).toHaveAttribute(
          'aria-selected',
          'true'
        );
        expect(screen.getByRole('gridcell', { name: '7.jpg' })).toHaveAttribute(
          'aria-selected',
          'true'
        );
        expect(screen.getByRole('gridcell', { name: '8.jpg' })).toHaveAttribute(
          'aria-selected',
          'true'
        );
        expect(screen.getByRole('gridcell', { name: '2.jpg' })).toHaveAttribute(
          'aria-selected',
          'false'
        );

        dispatchPointer(window, 'pointerup', { clientX: 260, clientY: 250 });
        expect(screen.queryByTestId('contact-sheet-marquee')).not.toBeInTheDocument();
        expect(sheet.content).not.toHaveClass('is-marquee-dragging');

        // Start drag directly on a tile and verify the browser click immediately after pointerUp is suppressed
        const firstTile = screen.getByRole('gridcell', { name: '0.jpg' });
        dispatchPointer(firstTile, 'pointerdown', { button: 0, clientX: 80, clientY: 80 });
        dispatchPointer(window, 'pointermove', { clientX: 240, clientY: 120 });
        dispatchPointer(window, 'pointerup', { clientX: 240, clientY: 120 });
        fireEvent.click(firstTile);

        expect(useViewerStore.getState().viewMode).toBe('grid');
        expect(screen.getAllByText('2 selected')[0]).toBeInTheDocument();
      } finally {
        sheet.restore();
      }
    });

    it('preserves ordinary clicks when movement stays within the drag threshold', async () => {
      const sheet = setupMeasuredContactSheet(6);
      try {
        const tile = screen.getByRole('gridcell', { name: '1.jpg' });
        dispatchPointer(tile, 'pointerdown', { button: 0, clientX: 250, clientY: 80 });
        dispatchPointer(window, 'pointermove', { clientX: 253, clientY: 83 });
        dispatchPointer(window, 'pointerup', { clientX: 253, clientY: 83 });
        fireEvent.click(tile);

        expect(
          await screen.findByRole('dialog', { name: 'Quick preview: 1.jpg' })
        ).toBeInTheDocument();
        expect(useViewerStore.getState().viewMode).toBe('grid');
        expect(useViewerStore.getState().gridPreviewPath).toBe('C:/images/1.jpg');
        expect(useViewerStore.getState().currentIndex).toBe(1);
      } finally {
        sheet.restore();
      }
    });

    it('supports Shift-drag union and Ctrl/Cmd-drag toggle against pre-drag selection', () => {
      const sheet = setupMeasuredContactSheet(14);
      try {
        // Pre-select 0.jpg and 1.jpg
        fireEvent.click(screen.getByRole('gridcell', { name: '0.jpg' }), { ctrlKey: true });
        fireEvent.click(screen.getByRole('gridcell', { name: '1.jpg' }), { ctrlKey: true });
        expect(screen.getAllByText('2 selected')[0]).toBeInTheDocument();

        // Shift + drag over col 2, row 0 (index 2: x in [370..510], y in [24..192]) -> adds 2.jpg
        dispatchPointer(sheet.content, 'pointerdown', {
          button: 0,
          clientX: 380,
          clientY: 40,
          shiftKey: true,
        });
        dispatchPointer(window, 'pointermove', { clientX: 440, clientY: 120 });
        dispatchPointer(window, 'pointerup', { clientX: 440, clientY: 120 });

        expect(screen.getAllByText('3 selected')[0]).toBeInTheDocument();
        expect(screen.getByRole('gridcell', { name: '0.jpg' })).toHaveAttribute(
          'aria-selected',
          'true'
        );
        expect(screen.getByRole('gridcell', { name: '1.jpg' })).toHaveAttribute(
          'aria-selected',
          'true'
        );
        expect(screen.getByRole('gridcell', { name: '2.jpg' })).toHaveAttribute(
          'aria-selected',
          'true'
        );

        // Ctrl + drag over cols 1..3, row 0 (indices 1, 2, 3) -> toggles 1 & 2 off, 3 on (leaving 0 and 3)
        dispatchPointer(sheet.content, 'pointerdown', {
          button: 0,
          clientX: 220,
          clientY: 40,
          ctrlKey: true,
        });
        dispatchPointer(window, 'pointermove', { clientX: 600, clientY: 120 });
        dispatchPointer(window, 'pointerup', { clientX: 600, clientY: 120 });

        expect(screen.getAllByText('2 selected')[0]).toBeInTheDocument();
        expect(screen.getByRole('gridcell', { name: '0.jpg' })).toHaveAttribute(
          'aria-selected',
          'true'
        );
        expect(screen.getByRole('gridcell', { name: '1.jpg' })).toHaveAttribute(
          'aria-selected',
          'false'
        );
        expect(screen.getByRole('gridcell', { name: '2.jpg' })).toHaveAttribute(
          'aria-selected',
          'false'
        );
        expect(screen.getByRole('gridcell', { name: '3.jpg' })).toHaveAttribute(
          'aria-selected',
          'true'
        );
      } finally {
        sheet.restore();
      }
    });

    it('cancels an active marquee drag on Escape without exiting grid view and restores pre-drag selection', () => {
      const onExitGridView = vi.fn(async () => true);
      const sheet = setupMeasuredContactSheet(14, { onExitGridView });
      try {
        fireEvent.click(screen.getByRole('gridcell', { name: '2.jpg' }), { ctrlKey: true });
        expect(screen.getAllByText('1 selected')[0]).toBeInTheDocument();

        dispatchPointer(sheet.content, 'pointerdown', { button: 0, clientX: 10, clientY: 10 });
        dispatchPointer(window, 'pointermove', { clientX: 260, clientY: 250 });
        expect(screen.getByTestId('contact-sheet-marquee')).toBeInTheDocument();
        expect(screen.getAllByText('4 selected')[0]).toBeInTheDocument();

        fireEvent.keyDown(window, { key: 'Escape' });

        expect(onExitGridView).not.toHaveBeenCalled();
        expect(screen.queryByTestId('contact-sheet-marquee')).not.toBeInTheDocument();
        expect(screen.getAllByText('1 selected')[0]).toBeInTheDocument();
        expect(screen.getByRole('gridcell', { name: '2.jpg' })).toHaveAttribute(
          'aria-selected',
          'true'
        );
        expect(screen.getByRole('gridcell', { name: '0.jpg' })).toHaveAttribute(
          'aria-selected',
          'false'
        );
      } finally {
        sheet.restore();
      }
    });

    it('ignores non-primary button presses and scrollbar-gutter pointerdown events', () => {
      const sheet = setupMeasuredContactSheet(14, { width: 1_200, height: 500 });
      try {
        // Right click
        dispatchPointer(sheet.content, 'pointerdown', { button: 2, clientX: 80, clientY: 80 });
        dispatchPointer(window, 'pointermove', { clientX: 260, clientY: 250 });
        expect(screen.queryByTestId('contact-sheet-marquee')).not.toBeInTheDocument();
        dispatchPointer(window, 'pointerup', { clientX: 260, clientY: 250 });

        // Scrollbar gutter (clientX > clientWidth)
        dispatchPointer(sheet.content, 'pointerdown', { button: 0, clientX: 1_210, clientY: 80 });
        dispatchPointer(window, 'pointermove', { clientX: 260, clientY: 250 });
        expect(screen.queryByTestId('contact-sheet-marquee')).not.toBeInTheDocument();
        dispatchPointer(window, 'pointerup', { clientX: 260, clientY: 250 });
      } finally {
        sheet.restore();
      }
    });

    it('auto-scrolls near the bottom edge in a virtualized folder and selects offscreen rows', () => {
      const animationFrames = mockAnimationFrames();
      const sheet = setupMeasuredContactSheet(500, { width: 1_200, height: 500 });
      try {
        // Start in col 0, row 0 and drag into the bottom auto-scroll zone (clientY = 495, within 48px of 500)
        dispatchPointer(sheet.content, 'pointerdown', { button: 0, clientX: 80, clientY: 40 });
        dispatchPointer(window, 'pointermove', { clientX: 120, clientY: 495 });

        expect(screen.getByTestId('contact-sheet-marquee')).toBeInTheDocument();
        const initialScrollTop = sheet.content.scrollTop;

        // Flush several auto-scroll animation frames to scroll far down into virtualized rows
        for (let frame = 0; frame < 40; frame += 1) {
          act(() => animationFrames.flushNextFrame());
        }

        expect(sheet.content.scrollTop).toBeGreaterThan(initialScrollTop + 500);
        // Should have selected col 0 across many rows (including rows that scrolled out of view)
        const expectedRows = Math.floor((sheet.content.scrollTop + 495 - 24) / 188) + 1;
        expect(screen.getAllByText(`${expectedRows} selected`)[0]).toBeInTheDocument();

        dispatchPointer(window, 'pointerup', { clientX: 120, clientY: 495 });
        expect(screen.queryByTestId('contact-sheet-marquee')).not.toBeInTheDocument();
      } finally {
        animationFrames.restore();
        sheet.restore();
      }
    });

    it('restores pre-drag selection when long-press triggers after a 5-10px pointer wobble', () => {
      vi.useFakeTimers();
      const sheet = setupMeasuredContactSheet(4, { width: 1_200, height: 500 });
      try {
        const tile0 = screen.getByRole('gridcell', { name: '0.jpg' });
        const tile1 = screen.getByRole('gridcell', { name: '1.jpg' });

        // Pre-select 0.jpg and 1.jpg via Ctrl+click
        fireEvent.click(tile0, { ctrlKey: true });
        fireEvent.click(tile1, { ctrlKey: true });
        expect(tile0).toHaveAttribute('aria-selected', 'true');
        expect(tile1).toHaveAttribute('aria-selected', 'true');

        // Start hold inside col 0, row 0 ([50..190], [24..192]) and wobble 7px (>5px marquee threshold, <=10px long-press tolerance)
        act(() => {
          dispatchPointer(tile0, 'pointerdown', {
            button: 0,
            pointerId: 1,
            isPrimary: true,
            clientX: 80,
            clientY: 60,
          });
          dispatchPointer(window, 'pointermove', {
            pointerId: 1,
            clientX: 87,
            clientY: 60,
          });
        });

        // Marquee briefly activates and overwrites selection to only 0.jpg
        expect(screen.getByTestId('contact-sheet-marquee')).toBeInTheDocument();
        expect(tile1).toHaveAttribute('aria-selected', 'false');

        // Complete the 500ms hold -> marquee cancels, selection restores, touch context menu shows 2 selected
        act(() => {
          vi.advanceTimersByTime(500);
        });

        expect(screen.queryByTestId('contact-sheet-marquee')).not.toBeInTheDocument();
        expect(tile0).toHaveAttribute('aria-selected', 'true');
        expect(tile1).toHaveAttribute('aria-selected', 'true');

        const menu = screen.getByRole('menu', { name: 'Actions for 0.jpg' });
        expect(menu).toHaveAttribute('data-presentation', 'touch');
        expect(within(menu).getByRole('menuitem', { name: /Mark 2 selected/ })).toBeInTheDocument();
        expect(
          within(menu).getByRole('menuitem', { name: /Delete 2 selected/ })
        ).toBeInTheDocument();
      } finally {
        sheet.restore();
        vi.useRealTimers();
      }
    });

    it('cleans up active drag listeners and auto-scroll rAF on unmount', () => {
      const animationFrames = mockAnimationFrames();
      const sheet = setupMeasuredContactSheet(500, { width: 1_200, height: 500 });
      try {
        dispatchPointer(sheet.content, 'pointerdown', { button: 0, clientX: 80, clientY: 40 });
        dispatchPointer(window, 'pointermove', { clientX: 120, clientY: 495 });
        expect(screen.getByTestId('contact-sheet-marquee')).toBeInTheDocument();

        sheet.unmount();
        expect(window.cancelAnimationFrame).toHaveBeenCalled();

        // Subsequent window events should not throw after unmount
        expect(() => {
          dispatchPointer(window, 'pointermove', { clientX: 200, clientY: 200 });
          dispatchPointer(window, 'pointerup', { clientX: 200, clientY: 200 });
        }).not.toThrow();
      } finally {
        animationFrames.restore();
        sheet.restore();
      }
    });

    it('suppresses tile click on pointer release after Escape cancels a tile-initiated marquee drag', () => {
      const onExitGridView = vi.fn(async () => true);
      const sheet = setupMeasuredContactSheet(14, { onExitGridView });
      try {
        fireEvent.click(screen.getByRole('gridcell', { name: '2.jpg' }), { ctrlKey: true });
        expect(screen.getAllByText('1 selected')[0]).toBeInTheDocument();

        const firstTile = screen.getByRole('gridcell', { name: '0.jpg' });
        dispatchPointer(firstTile, 'pointerdown', { button: 0, clientX: 80, clientY: 80 });
        dispatchPointer(window, 'pointermove', { clientX: 240, clientY: 120 });
        expect(screen.getByTestId('contact-sheet-marquee')).toBeInTheDocument();

        fireEvent.keyDown(window, { key: 'Escape' });
        expect(onExitGridView).not.toHaveBeenCalled();
        expect(screen.queryByTestId('contact-sheet-marquee')).not.toBeInTheDocument();

        // Releasing the held pointer on the tile triggers a browser click that must be suppressed
        dispatchPointer(window, 'pointerup', { clientX: 80, clientY: 80 });
        fireEvent.click(firstTile);

        expect(useViewerStore.getState().viewMode).toBe('grid');
        expect(screen.getAllByText('1 selected')[0]).toBeInTheDocument();
        expect(screen.getByRole('gridcell', { name: '2.jpg' })).toHaveAttribute(
          'aria-selected',
          'true'
        );
        expect(screen.getByRole('gridcell', { name: '0.jpg' })).toHaveAttribute(
          'aria-selected',
          'false'
        );
      } finally {
        sheet.restore();
      }
    });

    it('stops edge auto-scroll without rescheduling when scrollTop reaches or clamps to the DOM maximum', () => {
      const animationFrames = mockAnimationFrames();
      const sheet = setupMeasuredContactSheet(500, { width: 1_200, height: 500 });
      try {
        // Simulate DOM scrollHeight smaller than gridLayout.maxScrollTop, already at DOM max (100px)
        Object.defineProperty(sheet.content, 'scrollHeight', { configurable: true, value: 600 });
        sheet.content.scrollTop = 100;

        dispatchPointer(sheet.content, 'pointerdown', { button: 0, clientX: 80, clientY: 40 });
        dispatchPointer(window, 'pointermove', { clientX: 120, clientY: 495 });
        expect(animationFrames.pendingFrames).toHaveLength(1);

        // Flushing the scheduled frame sees scrollTop === domMaxScrollTop (100) and stops without rescheduling
        act(() => animationFrames.flushNextFrame());
        expect(sheet.content.scrollTop).toBe(100);
        expect(animationFrames.pendingFrames).toHaveLength(0);

        dispatchPointer(window, 'pointerup', { clientX: 120, clientY: 495 });
      } finally {
        animationFrames.restore();
        sheet.restore();
      }
    });
  });

  it('opens Quick Preview on single-click without clearing Ctrl+Click selection and opens Viewer on double-click', async () => {
    const images = createContactSheetImages(3);
    useViewerStore.setState({
      currentIndex: 0,
      viewMode: 'grid',
      images,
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

    fireEvent.click(screen.getByRole('gridcell', { name: '0.jpg' }), { ctrlKey: true });
    fireEvent.click(screen.getByRole('gridcell', { name: '1.jpg' }), { ctrlKey: true });
    expect(screen.getAllByText('2 selected')[0]).toBeInTheDocument();

    fireEvent.click(screen.getByRole('gridcell', { name: '2.jpg' }));
    expect(useViewerStore.getState().viewMode).toBe('grid');
    expect(useViewerStore.getState().gridPreviewPath).toBe('C:/images/2.jpg');
    expect(screen.getByRole('dialog', { name: 'Quick preview: 2.jpg' })).toBeInTheDocument();
    expect(screen.getAllByText('2 selected')[0]).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(useViewerStore.getState().gridPreviewPath).toBeNull();
    expect(screen.queryByRole('dialog', { name: 'Quick preview: 2.jpg' })).not.toBeInTheDocument();
    expect(screen.getAllByText('2 selected')[0]).toBeInTheDocument();

    fireEvent.doubleClick(screen.getByRole('gridcell', { name: '2.jpg' }));
    expect(useViewerStore.getState().viewMode).toBe('viewer');
    expect(useViewerStore.getState().currentIndex).toBe(2);
  });

  it('opens a tile context menu on right-click without modifying selection and follows Escape precedence', async () => {
    const images = createContactSheetImages(3);
    const onExitGridView = vi.fn(async () => true);
    useViewerStore.setState({
      currentIndex: 0,
      viewMode: 'grid',
      images,
    });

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

    fireEvent.click(screen.getByRole('gridcell', { name: '0.jpg' }), { ctrlKey: true });
    fireEvent.click(screen.getByRole('gridcell', { name: '1.jpg' }), { ctrlKey: true });

    // Right-clicking an unselected tile preserves selection and targets that tile.
    fireEvent.contextMenu(screen.getByRole('gridcell', { name: '2.jpg' }), {
      clientX: 120,
      clientY: 140,
    });
    expect(screen.getByRole('menu', { name: 'Actions for 2.jpg' })).toBeInTheDocument();
    expect(screen.getAllByText('2 selected')[0]).toBeInTheDocument();

    fireEvent.click(screen.getByRole('menuitem', { name: /Copy Filename/ }));
    expect(copyCurrentImageFileNameMock).toHaveBeenCalledWith('C:/images/2.jpg');
    expect(screen.queryByRole('menu', { name: 'Actions for 2.jpg' })).not.toBeInTheDocument();

    // Right-clicking a tile inside multi-selection offers bulk curation/delete labels.
    fireEvent.contextMenu(screen.getByRole('gridcell', { name: '0.jpg' }), {
      clientX: 120,
      clientY: 140,
    });
    expect(screen.getByRole('menuitem', { name: /Mark 2 selected/ })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /Delete 2 selected/ })).toBeInTheDocument();

    // Escape precedence: Context Menu -> Quick Preview -> Search Query -> Exit Grid View.
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search filenames' }), {
      target: { value: '0.jpg' },
    });
    act(() => useViewerStore.getState().setGridPreviewPath('C:/images/0.jpg'));
    expect(screen.getByRole('menu', { name: 'Actions for 0.jpg' })).toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Quick preview: 0.jpg' })).toBeInTheDocument();

    // 1. Escape closes context menu first
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('menu', { name: 'Actions for 0.jpg' })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog', { name: 'Quick preview: 0.jpg' })).toBeInTheDocument();
    expect(onExitGridView).not.toHaveBeenCalled();

    // 2. Escape closes Quick Preview next
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: 'Quick preview: 0.jpg' })).not.toBeInTheDocument();
    expect(screen.getByRole('searchbox', { name: 'Search filenames' })).toHaveValue('0.jpg');
    expect(onExitGridView).not.toHaveBeenCalled();

    // 3. Escape clears search query next
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByRole('searchbox', { name: 'Search filenames' })).toHaveValue('');
    expect(onExitGridView).not.toHaveBeenCalled();

    // 4. Escape exits grid view last
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onExitGridView).toHaveBeenCalledTimes(1);
  });

  it('restores focus to the active grid cell when closing Quick Preview', () => {
    const images = createContactSheetImages(3);
    useViewerStore.setState({
      currentIndex: 0,
      viewMode: 'grid',
      images,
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

    const targetCell = screen.getByRole('gridcell', { name: '2.jpg' });
    fireEvent.click(targetCell);
    const closeButton = screen.getByRole('button', { name: 'Close quick preview' });
    closeButton.focus();
    expect(document.activeElement).toBe(closeButton);

    fireEvent.click(closeButton);
    expect(screen.queryByRole('dialog', { name: 'Quick preview: 2.jpg' })).not.toBeInTheDocument();
    expect(document.activeElement).toBe(targetCell);
  });

  it('handles Delete and Shift+Delete for selected tiles and falls back to current image when none selected', async () => {
    const images = createContactSheetImages(3);
    useViewerStore.setState({
      currentIndex: 0,
      viewMode: 'grid',
      images,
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

    // No selection: Delete -> current image with confirmation, Shift+Delete -> skipConfirmation
    fireEvent.keyDown(window, { key: 'Delete' });
    expect(deleteCurrentImageMock).toHaveBeenLastCalledWith({
      currentImagePath: 'C:/images/0.jpg',
      removeImagesByPaths: expect.any(Function),
      skipConfirmation: false,
    });

    fireEvent.keyDown(window, { key: 'Delete', shiftKey: true });
    expect(deleteCurrentImageMock).toHaveBeenLastCalledWith({
      currentImagePath: 'C:/images/0.jpg',
      removeImagesByPaths: expect.any(Function),
      skipConfirmation: true,
    });

    // Multi-selection: Delete -> deleteImages, Shift+Delete -> deleteImages with skipConfirmation
    fireEvent.click(screen.getByRole('gridcell', { name: '0.jpg' }), { ctrlKey: true });
    fireEvent.click(screen.getByRole('gridcell', { name: '1.jpg' }), { ctrlKey: true });

    fireEvent.keyDown(window, { key: 'Delete' });
    await waitFor(() => {
      expect(deleteImagesMock).toHaveBeenLastCalledWith({
        imagePaths: ['C:/images/0.jpg', 'C:/images/1.jpg'],
        removeImagesByPaths: expect.any(Function),
        skipConfirmation: false,
      });
    });

    fireEvent.keyDown(window, { key: 'Delete', shiftKey: true });
    await waitFor(() => {
      expect(deleteImagesMock).toHaveBeenLastCalledWith({
        imagePaths: ['C:/images/0.jpg', 'C:/images/1.jpg'],
        removeImagesByPaths: expect.any(Function),
        skipConfirmation: true,
      });
    });

    // Header More (...) menu reflects and deletes multi-selection
    const moreDeleteButton = screen.getByRole('button', { name: 'Delete (2 selected)' });
    fireEvent.click(moreDeleteButton);
    await waitFor(() => {
      expect(deleteImagesMock).toHaveBeenCalledTimes(3);
    });
  });

  it('handles multi-select F, M, Alt+rating, and Ctrl+Shift+C without double-firing app shortcuts', async () => {
    const images = createContactSheetImages(3);
    useViewerStore.setState({
      currentIndex: 0,
      viewMode: 'grid',
      images,
    });

    const appToggleFavorite = vi.fn(async () => undefined);
    const appSetRating = vi.fn(async () => undefined);

    const { unmount } = renderHook(() =>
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
        toggleFavorite: appToggleFavorite,
        setRating: appSetRating,
      })
    );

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

      fireEvent.click(screen.getByRole('gridcell', { name: '0.jpg' }), { ctrlKey: true });
      fireEvent.click(screen.getByRole('gridcell', { name: '1.jpg' }), { ctrlKey: true });

      // F -> favorites all selected (not all favorited yet)
      const bulkToolbar = screen.getByRole('toolbar', { name: 'Selected image actions' });
      fireEvent.keyDown(window, { key: 'f' });
      await waitFor(() => {
        expect(writeImageCurationBatchMock).toHaveBeenLastCalledWith([
          { filePath: 'C:/images/0.jpg', favorite: true, rating: 0 },
          { filePath: 'C:/images/1.jpg', favorite: true, rating: 0 },
        ]);
        expect(bulkToolbar).toHaveAttribute('aria-busy', 'false');
      });
      expect(appToggleFavorite).not.toHaveBeenCalled();

      // F again -> unfavorites all selected (all are now favorited)
      fireEvent.keyDown(window, { key: 'F' });
      await waitFor(() => {
        expect(writeImageCurationBatchMock).toHaveBeenLastCalledWith([
          { filePath: 'C:/images/0.jpg', favorite: false, rating: 0 },
          { filePath: 'C:/images/1.jpg', favorite: false, rating: 0 },
        ]);
        expect(bulkToolbar).toHaveAttribute('aria-busy', 'false');
      });

      // M -> marks all selected, M again -> unmarks all selected
      fireEvent.keyDown(window, { key: 'm' });
      expect(useViewerStore.getState().markedPaths).toEqual(['C:/images/0.jpg', 'C:/images/1.jpg']);
      fireEvent.keyDown(window, { key: 'M' });
      expect(useViewerStore.getState().markedPaths).toEqual([]);

      // Alt+4 -> rates all selected 4 (which also promotes favorite in curationStore) without calling app single-image setRating
      fireEvent.keyDown(window, { key: '4', altKey: true });
      await waitFor(() => {
        expect(writeImageCurationBatchMock).toHaveBeenLastCalledWith([
          { filePath: 'C:/images/0.jpg', favorite: true, rating: 4 },
          { filePath: 'C:/images/1.jpg', favorite: true, rating: 4 },
        ]);
      });
      expect(appSetRating).not.toHaveBeenCalled();

      // Ctrl+Shift+C -> copies all selected paths without calling copyCurrentImagePath
      fireEvent.keyDown(window, { key: 'C', ctrlKey: true, shiftKey: true });
      expect(copyImagePathsMock).toHaveBeenCalledWith(['C:/images/0.jpg', 'C:/images/1.jpg']);
      expect(copyCurrentImagePathMock).not.toHaveBeenCalled();

      // Ignored in search input
      const searchBox = screen.getByRole('searchbox', { name: 'Search filenames' });
      fireEvent.keyDown(searchBox, { key: 'm' });
      expect(useViewerStore.getState().markedPaths).toEqual([]);
    } finally {
      unmount();
    }
  });

  it('supports Copy N Paths and Copy/Move To from the tile context menu for multi-selection and single tiles', async () => {
    const images = createContactSheetImages(3);
    useViewerStore.setState({
      currentIndex: 0,
      viewMode: 'grid',
      images,
    });
    transferImagesToDestinationMock.mockResolvedValue({
      successes: [
        { sourcePath: 'C:/images/0.jpg', targetPath: 'D:/Favorites/0.jpg' },
        { sourcePath: 'C:/images/1.jpg', targetPath: 'D:/Favorites/1.jpg' },
      ],
      failures: [],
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

    fireEvent.click(screen.getByRole('gridcell', { name: '0.jpg' }), { ctrlKey: true });
    fireEvent.click(screen.getByRole('gridcell', { name: '1.jpg' }), { ctrlKey: true });

    // Right-click inside multi-selection -> Copy 2 Paths
    fireEvent.contextMenu(screen.getByRole('gridcell', { name: '0.jpg' }), {
      clientX: 120,
      clientY: 140,
    });
    const menu = screen.getByRole('menu', { name: 'Actions for 0.jpg' });
    fireEvent.click(within(menu).getByRole('menuitem', { name: /Copy 2 Paths/ }));
    expect(copyImagePathsMock).toHaveBeenCalledWith(['C:/images/0.jpg', 'C:/images/1.jpg']);

    // Right-click unselected tile while 0.jpg and 1.jpg are selected -> Copy To targets only 2.jpg
    transferImagesToDestinationMock.mockResolvedValueOnce({
      successes: [{ sourcePath: 'C:/images/2.jpg', targetPath: 'D:/Favorites/2.jpg' }],
      failures: [],
    });
    fireEvent.contextMenu(screen.getByRole('gridcell', { name: '2.jpg' }), {
      clientX: 120,
      clientY: 140,
    });
    const singleTileMenu = screen.getByRole('menu', { name: 'Actions for 2.jpg' });
    fireEvent.click(within(singleTileMenu).getByText('Copy To'));
    fireEvent.click(within(singleTileMenu).getAllByRole('menuitem', { name: 'Favorites' })[0]);

    await waitFor(() => {
      expect(transferImagesToDestinationMock).toHaveBeenLastCalledWith(
        ['C:/images/2.jpg'],
        { id: 'fav', label: 'Favorites', path: 'D:/Favorites' },
        'copy'
      );
    });

    // Right-click inside multi-selection -> Move 2 Selected To -> Favorites
    fireEvent.contextMenu(screen.getByRole('gridcell', { name: '0.jpg' }), {
      clientX: 120,
      clientY: 140,
    });
    const moveMenu = screen.getByRole('menu', { name: 'Actions for 0.jpg' });
    fireEvent.click(within(moveMenu).getByText('Move 2 Selected To'));
    fireEvent.click(within(moveMenu).getAllByRole('menuitem', { name: 'Favorites' })[1]);

    await waitFor(() => {
      expect(transferImagesToDestinationMock).toHaveBeenLastCalledWith(
        ['C:/images/0.jpg', 'C:/images/1.jpg'],
        { id: 'fav', label: 'Favorites', path: 'D:/Favorites' },
        'move'
      );
      expect(useViewerStore.getState().images.map((image) => image.path)).toEqual([
        'C:/images/2.jpg',
      ]);
    });
  });

  it('ignores Delete, Shift+Delete, and multi-select shortcuts when Settings or Command Palette is open', () => {
    const images = createContactSheetImages(3);
    useViewerStore.setState({
      currentIndex: 0,
      viewMode: 'grid',
      images,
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

    fireEvent.click(screen.getByRole('gridcell', { name: '0.jpg' }), { ctrlKey: true });
    fireEvent.click(screen.getByRole('gridcell', { name: '1.jpg' }), { ctrlKey: true });

    for (const overlayState of [
      { showSettings: true, showCommandPalette: false },
      { showSettings: false, showCommandPalette: true },
    ]) {
      act(() => useViewerStore.setState(overlayState));

      fireEvent.keyDown(window, { key: 'Delete' });
      fireEvent.keyDown(window, { key: 'Delete', shiftKey: true });
      fireEvent.keyDown(window, { key: 'f' });
      fireEvent.keyDown(window, { key: 'm' });
      fireEvent.keyDown(window, { key: '4', altKey: true });
      fireEvent.keyDown(window, { key: 'C', ctrlKey: true, shiftKey: true });

      expect(deleteImagesMock).not.toHaveBeenCalled();
      expect(deleteCurrentImageMock).not.toHaveBeenCalled();
      expect(writeImageCurationBatchMock).not.toHaveBeenCalled();
      expect(useViewerStore.getState().markedPaths).toEqual([]);
      expect(copyImagePathsMock).not.toHaveBeenCalled();
    }
  });

  it('toggles to AI search mode and submits natural-language queries via Enter and Search button', () => {
    const images = createContactSheetImages(3);
    const onExitGridView = vi.fn(async () => true);
    const requestSemanticSearchSpy = vi
      .spyOn(useAiStore.getState(), 'requestSemanticSearch')
      .mockResolvedValue(undefined);

    useViewerStore.setState({
      currentIndex: 0,
      viewMode: 'grid',
      images,
    });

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

    fireEvent.click(screen.getByRole('button', { name: 'AI' }));
    const aiInput = screen.getByRole('searchbox', { name: 'AI semantic search' });
    fireEvent.change(aiInput, { target: { value: 'dog on beach' } });

    // Typing in AI mode does not filter filenames
    expect(screen.getAllByRole('gridcell')).toHaveLength(3);

    fireEvent.keyDown(aiInput, { key: 'Enter' });
    expect(requestSemanticSearchSpy).toHaveBeenCalledWith('dog on beach');

    fireEvent.click(screen.getByRole('button', { name: 'Run AI search' }));
    expect(requestSemanticSearchSpy).toHaveBeenCalledTimes(2);

    // Escape clears the AI query without exiting grid view
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(aiInput).toHaveValue('');
    expect(onExitGridView).not.toHaveBeenCalled();

    requestSemanticSearchSpy.mockRestore();
  });

  it('triggers best shot ranking, renders ranked cards with score pills, slices top picks, and selects visible top items', () => {
    const images = createContactSheetImages(4);
    const requestRankBestShotsSpy = vi
      .spyOn(useAiStore.getState(), 'requestRankBestShots')
      .mockResolvedValue(undefined);

    useViewerStore.setState({
      currentIndex: 0,
      viewMode: 'grid',
      images,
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

    fireEvent.click(screen.getByRole('button', { name: 'Best' }));
    expect(requestRankBestShotsSpy).toHaveBeenCalledTimes(1);

    act(() => {
      useAiStore.setState({
        bestShotMode: {
          isActive: true,
          slice: 'all',
          results: [
            {
              path: 'C:/images/2.jpg',
              overallScore: 0.91,
              aestheticScore: 0.9,
              sharpnessScore: 0.93,
              rank: 1,
            },
            {
              path: 'C:/images/0.jpg',
              overallScore: 0.78,
              aestheticScore: 0.8,
              sharpnessScore: 0.73,
              rank: 2,
            },
            {
              path: 'C:/images/3.jpg',
              overallScore: 0.54,
              aestheticScore: 0.55,
              sharpnessScore: 0.52,
              rank: 3,
            },
            {
              path: 'C:/images/1.jpg',
              overallScore: 0.32,
              aestheticScore: 0.3,
              sharpnessScore: 0.36,
              rank: 4,
            },
          ],
        },
      });
    });

    const modeBar = screen.getByRole('region', { name: 'AI best shots ranking' });
    expect(within(modeBar).getByText('Best Shots')).toBeInTheDocument();
    expect(within(modeBar).getByText('4 photos ranked')).toBeInTheDocument();

    const orderedCells = screen.getAllByRole('gridcell');
    expect(orderedCells.map((cell) => cell.getAttribute('aria-label'))).toEqual([
      '2.jpg',
      '0.jpg',
      '3.jpg',
      '1.jpg',
    ]);
    expect(within(orderedCells[0]).getByText('#1 · 91%')).toBeInTheDocument();
    expect(within(orderedCells[1]).getByText('#2 · 78%')).toBeInTheDocument();

    // Filter to Top 25% -> 1 of 4
    fireEvent.click(within(modeBar).getByRole('button', { name: 'Top 25%' }));
    const topCells = screen.getAllByRole('gridcell');
    expect(topCells.map((cell) => cell.getAttribute('aria-label'))).toEqual(['2.jpg']);

    // Select top selects the visible ranked image
    fireEvent.click(within(modeBar).getByRole('button', { name: 'Select top (1)' }));
    expect(topCells[0]).toHaveAttribute('aria-selected', 'true');

    // Exit ranking restores normal mode
    fireEvent.click(within(modeBar).getByRole('button', { name: 'Exit ranking' }));
    expect(screen.queryByRole('region', { name: 'AI best shots ranking' })).not.toBeInTheDocument();
    expect(screen.getAllByRole('gridcell')).toHaveLength(4);

    requestRankBestShotsSpy.mockRestore();
  });

  it('triggers AI face detection from the Faces button, renders FaceModeBar chips and badges, selects soft faces, and exits cleanly', () => {
    const images = createContactSheetImages(4);
    const requestDetectFacesSpy = vi
      .spyOn(useAiStore.getState(), 'requestDetectFaces')
      .mockResolvedValue(undefined);

    useViewerStore.setState({
      currentIndex: 0,
      viewMode: 'grid',
      images,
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

    const facesButton = screen.getByRole('button', { name: 'Faces' });
    fireEvent.click(facesButton);
    expect(requestDetectFacesSpy).toHaveBeenCalledTimes(1);

    act(() => {
      useAiStore.setState({
        faceMode: {
          isActive: true,
          filter: 'all',
          results: [
            {
              path: 'C:/images/0.jpg',
              faceCount: 0,
              faces: [],
              bestFaceSharpness: 0,
              overallSharpness: 120,
            },
            {
              path: 'C:/images/1.jpg',
              faceCount: 1,
              faces: [
                { x: 0.2, y: 0.2, width: 0.3, height: 0.3, confidence: 0.9, sharpnessScore: 30 },
              ],
              bestFaceSharpness: 30,
              overallSharpness: 90,
            },
            {
              path: 'C:/images/2.jpg',
              faceCount: 2,
              faces: [
                { x: 0.1, y: 0.2, width: 0.2, height: 0.2, confidence: 0.95, sharpnessScore: 180 },
                { x: 0.5, y: 0.2, width: 0.2, height: 0.2, confidence: 0.88, sharpnessScore: 140 },
              ],
              bestFaceSharpness: 180,
              overallSharpness: 150,
            },
            {
              path: 'C:/images/3.jpg',
              faceCount: 1,
              faces: [
                {
                  x: 0.3,
                  y: 0.2,
                  width: 0.25,
                  height: 0.25,
                  confidence: 0.91,
                  sharpnessScore: 110,
                },
              ],
              bestFaceSharpness: 110,
              overallSharpness: 115,
            },
          ],
        },
      });
    });

    const modeBar = screen.getByRole('region', { name: 'AI face detection filter' });
    expect(within(modeBar).getByText('Faces')).toBeInTheDocument();
    expect(within(modeBar).getByText('3 photos with faces')).toBeInTheDocument();
    expect(within(modeBar).getByRole('button', { name: 'With Faces (3)' })).toBeInTheDocument();
    expect(within(modeBar).getByRole('button', { name: 'Sharp Faces (2)' })).toBeInTheDocument();
    expect(within(modeBar).getByRole('button', { name: 'Soft Faces (1)' })).toBeInTheDocument();

    expect(screen.getByText('2 faces · Sharp')).toBeInTheDocument();
    expect(screen.getByText('1 face · Sharp')).toBeInTheDocument();
    expect(screen.getByText('1 face · Soft')).toBeInTheDocument();

    // Filter to Sharp Faces -> sorted by bestFaceSharpness desc: 2.jpg then 3.jpg
    fireEvent.click(within(modeBar).getByRole('button', { name: 'Sharp Faces (2)' }));
    const sharpCells = screen.getAllByRole('gridcell');
    expect(sharpCells.map((cell) => cell.getAttribute('aria-label'))).toEqual(['2.jpg', '3.jpg']);

    // Filter to Soft Faces -> 1.jpg, then click Select soft faces (1)
    fireEvent.click(within(modeBar).getByRole('button', { name: 'Soft Faces (1)' }));
    const softCells = screen.getAllByRole('gridcell');
    expect(softCells.map((cell) => cell.getAttribute('aria-label'))).toEqual(['1.jpg']);

    fireEvent.click(within(modeBar).getByRole('button', { name: 'Select soft faces (1)' }));
    expect(softCells[0]).toHaveAttribute('aria-selected', 'true');

    // Exit faces restores normal grid
    fireEvent.click(within(modeBar).getByRole('button', { name: 'Exit faces' }));
    expect(
      screen.queryByRole('region', { name: 'AI face detection filter' })
    ).not.toBeInTheDocument();
    expect(screen.getAllByRole('gridcell')).toHaveLength(4);

    requestDetectFacesSpy.mockRestore();
  });

  it('opens touch-friendly context menu on grid tile long-press, suppresses trailing click, and allows marquee drag >10px', () => {
    vi.useFakeTimers();
    try {
      const images = createContactSheetImages(3);
      useViewerStore.setState({
        currentIndex: 0,
        viewMode: 'grid',
        images,
      });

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

      const content = container.querySelector('.contact-sheet-content') as HTMLElement;
      Object.defineProperty(content, 'clientWidth', { configurable: true, value: 800 });
      Object.defineProperty(content, 'clientHeight', { configurable: true, value: 600 });
      content.getBoundingClientRect = () =>
        ({
          left: 0,
          top: 0,
          right: 800,
          bottom: 600,
          width: 800,
          height: 600,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect;

      const tile = screen.getByRole('gridcell', { name: '1.jpg' });

      // Dragging >10px does not open context menu
      act(() => {
        fireEvent.pointerDown(tile, {
          button: 0,
          pointerId: 1,
          isPrimary: true,
          clientX: 100,
          clientY: 100,
        });
        fireEvent.pointerMove(window, { pointerId: 1, clientX: 130, clientY: 100 });
        vi.advanceTimersByTime(500);
      });
      expect(screen.queryByRole('menu', { name: 'Actions for 1.jpg' })).not.toBeInTheDocument();
      fireEvent.pointerUp(window, { pointerId: 1, button: 0 });

      // Stationary 500ms hold opens touch-friendly context menu
      act(() => {
        fireEvent.pointerDown(tile, {
          button: 0,
          pointerId: 2,
          pointerType: 'mouse',
          isPrimary: true,
          clientX: 120,
          clientY: 140,
        });
        vi.advanceTimersByTime(500);
      });

      const menu = screen.getByRole('menu', { name: 'Actions for 1.jpg' });
      expect(menu).toHaveAttribute('data-presentation', 'touch');
      expect(menu).toHaveClass('context-menu--touch');

      // Releasing pointer and firing trailing click does NOT open Quick Preview
      act(() => {
        fireEvent.pointerUp(window, { pointerId: 2, button: 0 });
        fireEvent.click(tile);
      });
      expect(screen.queryByRole('dialog', { name: /Quick preview/i })).not.toBeInTheDocument();
      expect(useViewerStore.getState().gridPreviewPath).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps grid touch context menu open across trailing pointercancel, right-click pointerdown, contextmenu, and delayed click', () => {
    vi.useFakeTimers();
    try {
      const images = createContactSheetImages(3);
      useViewerStore.setState({
        currentIndex: 0,
        viewMode: 'grid',
        images,
      });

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

      const content = container.querySelector('.contact-sheet-content') as HTMLElement;
      Object.defineProperty(content, 'clientWidth', { configurable: true, value: 800 });
      Object.defineProperty(content, 'clientHeight', { configurable: true, value: 600 });

      const tile = screen.getByRole('gridcell', { name: '1.jpg' });

      act(() => {
        fireEvent.pointerDown(tile, {
          button: 0,
          buttons: 1,
          pointerId: 4,
          pointerType: 'touch',
          isPrimary: true,
          clientX: 120,
          clientY: 140,
        });
        vi.advanceTimersByTime(500);
      });

      expect(screen.getByRole('menu', { name: 'Actions for 1.jpg' })).toBeInTheDocument();
      const backdrop = document.querySelector(
        '.contact-sheet-context-menu-backdrop'
      ) as HTMLElement;
      expect(backdrop).not.toBeNull();

      act(() => {
        fireEvent.pointerCancel(window, { pointerId: 4, button: 0 });
        fireEvent.pointerDown(backdrop, { button: 2, pointerId: 5 });
        fireEvent.contextMenu(backdrop);
        vi.advanceTimersByTime(150);
        fireEvent.click(tile);
      });

      expect(screen.getByRole('menu', { name: 'Actions for 1.jpg' })).toBeInTheDocument();
      expect(screen.queryByRole('dialog', { name: /Quick preview/i })).not.toBeInTheDocument();
      expect(useViewerStore.getState().gridPreviewPath).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not start marquee selection for touch pointers so native touch scrolling works', () => {
    const images = createContactSheetImages(6);
    useViewerStore.setState({
      images,
      allImages: images,
      currentIndex: 0,
      currentImagePath: images[0].path,
      viewMode: 'grid',
    });

    render(
      <ContactSheet
        onExitGridView={vi.fn()}
        onGoHome={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenFolder={vi.fn()}
        onRefreshFolder={vi.fn()}
        onStartSlideshow={vi.fn()}
      />
    );
    const content = document.querySelector('.contact-sheet-content') as HTMLDivElement;
    vi.spyOn(content, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 600,
      height: 500,
      right: 600,
      bottom: 500,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    fireEvent.pointerDown(content, {
      button: 0,
      pointerId: 7,
      pointerType: 'touch',
      isPrimary: true,
      clientX: 40,
      clientY: 40,
    });
    fireEvent.pointerMove(window, {
      pointerId: 7,
      pointerType: 'touch',
      clientX: 220,
      clientY: 220,
    });

    expect(screen.queryByTestId('contact-sheet-marquee')).not.toBeInTheDocument();
  });

  it('steps Quick Preview strictly across the filtered ContactSheet results rather than raw images', () => {
    const images = [
      {
        path: 'C:/images/cat-1.jpg',
        file_name: 'cat-1.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
      {
        path: 'C:/images/dog-1.jpg',
        file_name: 'dog-1.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
      {
        path: 'C:/images/cat-2.jpg',
        file_name: 'cat-2.jpg',
        extension: 'jpg',
        size_bytes: 100,
        modified_at: '1000',
      },
    ];
    useViewerStore.setState({
      images,
      allImages: images,
      currentIndex: 0,
      currentImagePath: images[0].path,
      viewMode: 'grid',
    });

    render(
      <ContactSheet
        onExitGridView={vi.fn()}
        onGoHome={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenFolder={vi.fn()}
        onRefreshFolder={vi.fn()}
        onStartSlideshow={vi.fn()}
      />
    );
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search filenames' }), {
      target: { value: 'cat' },
    });

    fireEvent.click(screen.getByRole('gridcell', { name: 'cat-1.jpg' }));
    expect(screen.getByRole('dialog', { name: 'Quick preview: cat-1.jpg' })).toBeInTheDocument();
    expect(screen.getByText('1 / 2')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Next image' }));
    expect(screen.getByRole('dialog', { name: 'Quick preview: cat-2.jpg' })).toBeInTheDocument();
    expect(useViewerStore.getState().gridPreviewPath).toBe('C:/images/cat-2.jpg');
    expect(screen.getByText('2 / 2')).toBeInTheDocument();
  });

  it('ignores Ctrl+F and Escape while Settings or Command Palette is open and closes open details on Escape first', () => {
    const images = createContactSheetImages(2);
    const onExitGridView = vi.fn(async () => true);
    useViewerStore.setState({
      images,
      allImages: images,
      currentIndex: 0,
      currentImagePath: images[0].path,
      viewMode: 'grid',
    });

    const { container } = render(
      <ContactSheet
        onExitGridView={onExitGridView}
        onGoHome={vi.fn()}
        onOpenFile={vi.fn()}
        onOpenFolder={vi.fn()}
        onRefreshFolder={vi.fn()}
        onStartSlideshow={vi.fn()}
      />
    );

    const searchBox = screen.getByRole('searchbox', { name: 'Search filenames' });
    fireEvent.change(searchBox, { target: { value: '0.jpg' } });

    // While Settings or Command Palette is open, Ctrl+F and Escape must be ignored.
    useViewerStore.setState({ showSettings: true });
    const ctrlFWhileSettings = new KeyboardEvent('keydown', {
      key: 'f',
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    fireEvent(window, ctrlFWhileSettings);
    expect(ctrlFWhileSettings.defaultPrevented).toBe(false);
    expect(document.activeElement).not.toBe(searchBox);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(searchBox).toHaveValue('0.jpg');
    expect(onExitGridView).not.toHaveBeenCalled();

    useViewerStore.setState({ showSettings: false, showCommandPalette: true });
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(searchBox).toHaveValue('0.jpg');
    expect(onExitGridView).not.toHaveBeenCalled();

    // When modals are closed, Escape closes an open <details> menu and focuses its summary before clearing search.
    useViewerStore.setState({ showCommandPalette: false });
    const root = container.querySelector('.contact-sheet-overlay')!;
    const details = document.createElement('details');
    details.open = true;
    const summary = document.createElement('summary');
    summary.textContent = 'Menu';
    details.appendChild(summary);
    root.appendChild(details);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(details.open).toBe(false);
    expect(document.activeElement).toBe(summary);
    expect(searchBox).toHaveValue('0.jpg');
    expect(onExitGridView).not.toHaveBeenCalled();
  });
});
