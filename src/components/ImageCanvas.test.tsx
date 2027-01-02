import { act, fireEvent, render } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ImageCanvas } from './ImageCanvas';
import { useViewerStore } from '../state/viewerStore';
import { NAVIGATION_CACHE_PRELOAD_DEBOUNCE_MS } from '../services/navigationCacheConfig';
import type { ImageMetadata } from '../types/image';

const {
  getPreviewAssetMock,
  requestFullAssetMock,
  preloadPreviewAssetMock,
  preloadFullAssetMock,
  setPreviewRetentionWindowMock,
  releaseRetainedPreviewHandleMock,
  clearPreviewRetentionWindowMock,
  trimFullImageAssetCacheMock,
  trimImageAssetCacheMock,
  invalidateImageAssetMock,
  getImageMetadataMock,
  getImageTileMock,
  generatedImageAssetToUrlMock,
  recordImageCodecTelemetryMock,
  recordFullResolutionReadyTelemetryMock,
  recordPreviewVisibleTelemetryMock,
  recordVisibleImageSourceUpdatedTelemetryMock,
  recordImageSelectedTelemetryMock,
  measurePerformanceSpanMock,
  zoomPanState,
} = vi.hoisted(() => ({
  getPreviewAssetMock: vi.fn(async () => 'asset://localhost/cache/preview.jpg?v=preview'),
  requestFullAssetMock: vi.fn(async () => 'asset://localhost/full.jpg'),
  preloadPreviewAssetMock: vi.fn(async () => undefined),
  preloadFullAssetMock: vi.fn(async () => undefined),
  setPreviewRetentionWindowMock: vi.fn(),
  releaseRetainedPreviewHandleMock: vi.fn(),
  clearPreviewRetentionWindowMock: vi.fn(),
  trimFullImageAssetCacheMock: vi.fn(),
  trimImageAssetCacheMock: vi.fn(),
  invalidateImageAssetMock: vi.fn(),
  getImageTileMock: vi.fn(async () => ({
    file_path: 'C:/cache/tile.jpg',
    cache_key: 'tile',
    width: 512,
    height: 512,
  })),
  generatedImageAssetToUrlMock: vi.fn(
    (asset: { file_path: string; cache_key: string }) =>
      `asset://localhost/${asset.file_path}?v=${asset.cache_key}`
  ),
  recordImageCodecTelemetryMock: vi.fn(),
  getImageMetadataMock: vi.fn<() => Promise<ImageMetadata>>(async () => ({
    width: 1200,
    height: 900,
    file_size_bytes: 1024,
    format: 'JPEG',
    codec_backend: 'rust_image',
    native_decode_supported: false,
    detail_backend: 'rust_image',
    detail_supported: true,
    rust_decode_supported: true,
  })),
  recordFullResolutionReadyTelemetryMock: vi.fn(),
  recordPreviewVisibleTelemetryMock: vi.fn(),
  recordVisibleImageSourceUpdatedTelemetryMock: vi.fn(),
  recordImageSelectedTelemetryMock: vi.fn(),
  measurePerformanceSpanMock: vi.fn(async (_metric: string, operation: () => Promise<unknown>) =>
    operation()
  ),
  zoomPanState: {
    zoomLevel: 1,
    panX: 0,
    panY: 0,
    isDragging: false,
  },
}));

vi.mock('../services/imageAssetCache', () => ({
  getPreviewAsset: getPreviewAssetMock,
  requestFullAsset: requestFullAssetMock,
  preloadPreviewAsset: preloadPreviewAssetMock,
  preloadFullAsset: preloadFullAssetMock,
  setPreviewRetentionWindow: setPreviewRetentionWindowMock,
  releaseRetainedPreviewHandle: releaseRetainedPreviewHandleMock,
  clearPreviewRetentionWindow: clearPreviewRetentionWindowMock,
  trimFullImageAssetCache: trimFullImageAssetCacheMock,
  trimImageAssetCache: trimImageAssetCacheMock,
  invalidateImageAsset: invalidateImageAssetMock,
}));

vi.mock('../services/thumbnailCache', () => ({
  pruneThumbnailsNotIn: vi.fn(),
}));

vi.mock('../services/imageWorkScheduler', () => ({
  IMAGE_WORK_PRIORITY: {
    currentPreview: 'current-preview',
    currentFull: 'current-full',
    currentMetadata: 'current-metadata',
    adjacentDirectional: 'adjacent-directional',
    visibleThumbnail: 'visible-thumbnail',
    backgroundPreload: 'background-preload',
  },
  imageWorkScheduler: {
    schedule: ({
      key,
      run,
    }: {
      key: string;
      run: (context: { signal: AbortSignal; key: string }) => unknown;
    }) => ({
      promise: Promise.resolve().then(() => run({ signal: new AbortController().signal, key })),
    }),
  },
}));

vi.mock('../services/tauriCommands', () => ({
  getImageMetadata: getImageMetadataMock,
  getImageTile: getImageTileMock,
  generatedImageAssetToUrl: generatedImageAssetToUrlMock,
}));

vi.mock('../services/performanceTelemetry', () => ({
  recordImageCodecTelemetry: recordImageCodecTelemetryMock,
  recordFullResolutionReadyTelemetry: recordFullResolutionReadyTelemetryMock,
  recordPreviewVisibleTelemetry: recordPreviewVisibleTelemetryMock,
  recordVisibleImageSourceUpdatedTelemetry: recordVisibleImageSourceUpdatedTelemetryMock,
  recordImageSelectedTelemetry: recordImageSelectedTelemetryMock,
  measurePerformanceSpan: measurePerformanceSpanMock,
}));

vi.mock('../hooks/useZoomPan', () => ({
  useZoomPan: () => ({
    zoomMode: 'fit',
    zoomLevel: zoomPanState.zoomLevel,
    panX: zoomPanState.panX,
    panY: zoomPanState.panY,
    isDragging: zoomPanState.isDragging,
    handleMouseDown: vi.fn(),
    handleMouseMove: vi.fn(),
    handleMouseUp: vi.fn(),
  }),
}));

describe('ImageCanvas', () => {
  const originalImage = globalThis.Image;
  const currentImage = {
    path: 'C:/images/current.jpg',
    file_name: 'current.jpg',
    extension: 'jpg',
    size_bytes: 1,
    modified_at: '1',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    zoomPanState.zoomLevel = 1;
    zoomPanState.panX = 0;
    zoomPanState.panY = 0;
    zoomPanState.isDragging = false;
    getPreviewAssetMock.mockImplementation(
      async () => 'asset://localhost/cache/preview.jpg?v=preview'
    );
    requestFullAssetMock.mockImplementation(async () => 'asset://localhost/full.jpg');
    getImageTileMock.mockImplementation(async () => ({
      file_path: 'C:/cache/tile.jpg',
      cache_key: 'tile',
      width: 512,
      height: 512,
    }));
    measurePerformanceSpanMock.mockImplementation(
      async (_metric: string, operation: () => Promise<unknown>) => operation()
    );
    generatedImageAssetToUrlMock.mockImplementation(
      (asset: { file_path: string; cache_key: string }) =>
        `asset://localhost/${asset.file_path}?v=${asset.cache_key}`
    );
    getImageMetadataMock.mockImplementation(async () => ({
      width: 1200,
      height: 900,
      file_size_bytes: 1024,
      format: 'JPEG',
      rust_decode_supported: true,
    }));
    vi.useFakeTimers();
    useViewerStore.getState().reset();
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.Image = originalImage;
  });

  function seedCurrentImage() {
    useViewerStore.setState({
      currentImagePath: currentImage.path,
      currentIndex: 0,
      images: [currentImage],
    });
  }

  function stubCanvasRect() {
    return vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      () =>
        ({
          width: 800,
          height: 600,
          left: 100,
          top: 50,
          right: 900,
          bottom: 650,
          x: 100,
          y: 50,
          toJSON: () => ({}),
        }) as DOMRect
    );
  }

  function firePointerTap(canvas: Element, x: number, y = 300, pointerId = 1) {
    fireEvent.pointerDown(canvas, {
      pointerId,
      pointerType: 'touch',
      button: 0,
      clientX: x,
      clientY: y,
    });
    fireEvent.pointerUp(canvas, {
      pointerId,
      pointerType: 'touch',
      button: 0,
      clientX: x,
      clientY: y,
    });
  }

  it('dispatches previous navigation from a double-tap on the left viewer zone', () => {
    seedCurrentImage();
    const rectSpy = stubCanvasRect();
    const onPrev = vi.fn();
    const onNext = vi.fn();

    const { container } = render(
      <ImageCanvas onVirtualNavPrev={onPrev} onVirtualNavNext={onNext} />
    );
    const canvas = container.querySelector('.image-canvas') as HTMLDivElement;

    firePointerTap(canvas, 240);
    firePointerTap(canvas, 245);

    expect(onPrev).toHaveBeenCalledTimes(1);
    expect(onNext).not.toHaveBeenCalled();

    rectSpy.mockRestore();
  });

  it('dispatches next navigation from a double-tap on the right viewer zone', () => {
    seedCurrentImage();
    const rectSpy = stubCanvasRect();
    const onPrev = vi.fn();
    const onNext = vi.fn();

    const { container } = render(
      <ImageCanvas onVirtualNavPrev={onPrev} onVirtualNavNext={onNext} />
    );
    const canvas = container.querySelector('.image-canvas') as HTMLDivElement;

    firePointerTap(canvas, 760);
    firePointerTap(canvas, 755);

    expect(onNext).toHaveBeenCalledTimes(1);
    expect(onPrev).not.toHaveBeenCalled();

    rectSpy.mockRestore();
  });

  it('does not navigate for a single tap or a moved pointer gesture', () => {
    seedCurrentImage();
    const rectSpy = stubCanvasRect();
    const onPrev = vi.fn();
    const onNext = vi.fn();

    const { container } = render(
      <ImageCanvas onVirtualNavPrev={onPrev} onVirtualNavNext={onNext} />
    );
    const canvas = container.querySelector('.image-canvas') as HTMLDivElement;

    firePointerTap(canvas, 240);
    fireEvent.pointerDown(canvas, {
      pointerId: 2,
      pointerType: 'touch',
      button: 0,
      clientX: 760,
      clientY: 300,
    });
    fireEvent.pointerUp(canvas, {
      pointerId: 2,
      pointerType: 'touch',
      button: 0,
      clientX: 790,
      clientY: 330,
    });
    firePointerTap(canvas, 760, 300, 3);

    expect(onPrev).not.toHaveBeenCalled();
    expect(onNext).not.toHaveBeenCalled();

    rectSpy.mockRestore();
  });

  it('clears pending virtual-nav tap state on CANCEL_CANVAS_DRAG_EVENT and pointercancel', () => {
    seedCurrentImage();
    const rectSpy = stubCanvasRect();
    const onPrev = vi.fn();
    const onNext = vi.fn();

    const { container } = render(
      <ImageCanvas onVirtualNavPrev={onPrev} onVirtualNavNext={onNext} />
    );
    const canvas = container.querySelector('.image-canvas') as HTMLDivElement;

    // First tap followed by CANCEL_CANVAS_DRAG_EVENT (long-press trigger) clears pending tap
    firePointerTap(canvas, 760, 300, 1);
    window.dispatchEvent(new CustomEvent('lightframe:cancel-canvas-drag'));
    firePointerTap(canvas, 760, 300, 2);
    expect(onNext).not.toHaveBeenCalled();

    // First tap followed by pointercancel clears pending tap
    firePointerTap(canvas, 240, 300, 3);
    fireEvent.pointerCancel(canvas, { pointerId: 3, pointerType: 'touch' });
    firePointerTap(canvas, 240, 300, 4);
    expect(onPrev).not.toHaveBeenCalled();

    rectSpy.mockRestore();
  });

  it('does not steal crop or zoomed-pan interactions', async () => {
    seedCurrentImage();
    const rectSpy = stubCanvasRect();
    const onPrev = vi.fn();
    const onNext = vi.fn();
    const { container, rerender } = render(
      <ImageCanvas onVirtualNavPrev={onPrev} onVirtualNavNext={onNext} />
    );
    const canvas = container.querySelector('.image-canvas') as HTMLDivElement;

    await act(async () => {
      useViewerStore.getState().enterCropMode();
      await Promise.resolve();
    });
    firePointerTap(canvas, 240);
    firePointerTap(canvas, 240);

    await act(async () => {
      useViewerStore.getState().exitCropMode();
      useViewerStore.getState().setZoomMode('custom');
      await Promise.resolve();
    });
    rerender(<ImageCanvas onVirtualNavPrev={onPrev} onVirtualNavNext={onNext} />);
    firePointerTap(canvas, 760);
    firePointerTap(canvas, 760);

    expect(onPrev).not.toHaveBeenCalled();
    expect(onNext).not.toHaveBeenCalled();

    rectSpy.mockRestore();
  });

  it('prevents handled virtual navigation from bubbling into fullscreen double-click handling', () => {
    seedCurrentImage();
    const rectSpy = stubCanvasRect();
    const onPrev = vi.fn();
    const onFullscreenDoubleClick = vi.fn();

    const { container } = render(
      <div onDoubleClick={onFullscreenDoubleClick}>
        <ImageCanvas onVirtualNavPrev={onPrev} onVirtualNavNext={vi.fn()} />
      </div>
    );
    const canvas = container.querySelector('.image-canvas') as HTMLDivElement;

    firePointerTap(canvas, 240);
    firePointerTap(canvas, 240);
    fireEvent.doubleClick(canvas);

    expect(onPrev).toHaveBeenCalledTimes(1);
    expect(onFullscreenDoubleClick).not.toHaveBeenCalled();

    rectSpy.mockRestore();
  });

  it('keeps mouse double-clicks on the fullscreen path instead of virtual navigation', () => {
    seedCurrentImage();
    const rectSpy = stubCanvasRect();
    const onPrev = vi.fn();
    const onNext = vi.fn();
    const onFullscreenDoubleClick = vi.fn();

    const { container } = render(
      <div onDoubleClick={onFullscreenDoubleClick}>
        <ImageCanvas onVirtualNavPrev={onPrev} onVirtualNavNext={onNext} />
      </div>
    );
    const canvas = container.querySelector('.image-canvas') as HTMLDivElement;

    fireEvent.pointerDown(canvas, {
      pointerId: 1,
      pointerType: 'mouse',
      button: 0,
      clientX: 240,
      clientY: 300,
    });
    fireEvent.pointerUp(canvas, {
      pointerId: 1,
      pointerType: 'mouse',
      button: 0,
      clientX: 240,
      clientY: 300,
    });
    fireEvent.pointerDown(canvas, {
      pointerId: 1,
      pointerType: 'mouse',
      button: 0,
      clientX: 240,
      clientY: 300,
    });
    fireEvent.pointerUp(canvas, {
      pointerId: 1,
      pointerType: 'mouse',
      button: 0,
      clientX: 240,
      clientY: 300,
    });
    fireEvent.doubleClick(canvas);

    expect(onPrev).not.toHaveBeenCalled();
    expect(onNext).not.toHaveBeenCalled();
    expect(onFullscreenDoubleClick).toHaveBeenCalledTimes(1);

    rectSpy.mockRestore();
  });

  it('preloads adjacent images with preview intent by default', async () => {
    useViewerStore.setState({
      currentImagePath: 'C:/images/current.jpg',
      currentIndex: 1,
      images: [
        {
          path: 'C:/images/prev.jpg',
          file_name: 'prev.jpg',
          extension: 'jpg',
          size_bytes: 1,
          modified_at: '1',
        },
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
        {
          path: 'C:/images/next2.jpg',
          file_name: 'next2.jpg',
          extension: 'jpg',
          size_bytes: 1,
          modified_at: '1',
        },
      ],
    });

    render(<ImageCanvas />);

    await act(async () => {
      vi.advanceTimersByTime(NAVIGATION_CACHE_PRELOAD_DEBOUNCE_MS);
      await Promise.resolve();
    });

    expect(preloadPreviewAssetMock).toHaveBeenCalledTimes(3);
    expect(preloadFullAssetMock).not.toHaveBeenCalled();
  });

  it('retains full-folder cache entries while favorites-only navigation is filtered', async () => {
    const allImages = [
      {
        path: 'C:/images/hidden-a.jpg',
        file_name: 'hidden-a.jpg',
        extension: 'jpg',
        size_bytes: 1,
        modified_at: '1',
      },
      {
        path: 'C:/images/favorite.jpg',
        file_name: 'favorite.jpg',
        extension: 'jpg',
        size_bytes: 1,
        modified_at: '1',
      },
      {
        path: 'C:/images/hidden-b.jpg',
        file_name: 'hidden-b.jpg',
        extension: 'jpg',
        size_bytes: 1,
        modified_at: '1',
      },
    ];
    const visibleImages = [allImages[1]];
    const expectedRetentionPaths = allImages.map((image) => image.path).sort();

    useViewerStore.setState({
      currentImagePath: visibleImages[0].path,
      currentIndex: 0,
      images: visibleImages,
      allImages,
      showOnlyFavorites: true,
    });

    render(<ImageCanvas />);

    const folderPruneCall = trimImageAssetCacheMock.mock.calls.find(
      ([, maxEntries]) => maxEntries === Number.POSITIVE_INFINITY
    );
    expect(Array.from(folderPruneCall?.[0] as Set<string>).sort()).toEqual(expectedRetentionPaths);
    expect(folderPruneCall?.[2]).toMatchObject({ pruneMissing: true });

    await act(async () => {
      vi.advanceTimersByTime(NAVIGATION_CACHE_PRELOAD_DEBOUNCE_MS);
      await Promise.resolve();
      await Promise.resolve();
    });

    const navigationTrimCall = trimImageAssetCacheMock.mock.calls.find(([, maxEntries]) =>
      Number.isFinite(maxEntries as number)
    );
    const navigationTrimOptions = navigationTrimCall?.[2] as
      { pruneMissingPaths?: Set<string>; cancelOutsidePaths?: Set<string> } | undefined;
    expect(Array.from(navigationTrimOptions?.pruneMissingPaths ?? []).sort()).toEqual(
      expectedRetentionPaths
    );
    expect(Array.from(navigationTrimOptions?.cancelOutsidePaths ?? []).sort()).toEqual(
      expectedRetentionPaths
    );
  });

  it('prioritizes leading adjacent preloads in the current navigation direction', async () => {
    const images = Array.from({ length: 7 }, (_, index) => ({
      path: `C:/images/${index}.jpg`,
      file_name: `${index}.jpg`,
      extension: 'jpg',
      size_bytes: 1,
      modified_at: '1',
    }));

    useViewerStore.setState({
      currentImagePath: images[2].path,
      currentIndex: 2,
      images,
    });

    render(<ImageCanvas />);

    await act(async () => {
      vi.advanceTimersByTime(NAVIGATION_CACHE_PRELOAD_DEBOUNCE_MS);
      await Promise.resolve();
    });

    preloadPreviewAssetMock.mockClear();

    await act(async () => {
      useViewerStore.getState().setCurrentIndex(3);
      await Promise.resolve();
    });

    await act(async () => {
      vi.advanceTimersByTime(NAVIGATION_CACHE_PRELOAD_DEBOUNCE_MS);
      await Promise.resolve();
    });

    const callsByPath = new Map(
      (
        preloadPreviewAssetMock.mock.calls as unknown as Array<
          [string, number, { priority?: string } | undefined]
        >
      ).map(([path, , options]) => [path, options])
    );

    expect(callsByPath.get(images[4].path)).toMatchObject({
      priority: 'adjacent-directional',
    });
    expect(callsByPath.get(images[5].path)).toMatchObject({
      priority: 'adjacent-directional',
    });
    const backgroundPreviewCall = callsByPath.get(images[2].path);
    const backgroundFullCall = (
      preloadFullAssetMock.mock.calls as unknown as Array<
        [string, { priority?: string } | undefined]
      >
    ).find(([path]) => path === images[2].path)?.[1];

    expect(backgroundPreviewCall ?? backgroundFullCall).toMatchObject({
      priority: 'background-preload',
    });
  });

  it('skips stale same-folder preload writes and trims after fast navigation', async () => {
    const images = Array.from({ length: 6 }, (_, index) => ({
      path: `C:/images/${index}.jpg`,
      file_name: `${index}.jpg`,
      extension: 'jpg',
      size_bytes: 1,
      modified_at: '1',
    }));

    const oldDeferredResolves: Array<() => void> = [];
    const oldCanStoreGuards: Array<() => boolean> = [];
    let phase: 'old' | 'new' = 'old';

    preloadPreviewAssetMock.mockImplementation((async (
      _path: string,
      _maxDimension: number,
      options?: { canStore?: () => boolean }
    ) => {
      if (phase === 'old') {
        if (options?.canStore) {
          oldCanStoreGuards.push(options.canStore);
        }
        await new Promise<void>((resolve) => {
          oldDeferredResolves.push(resolve);
        });
        return;
      }
    }) as unknown as () => Promise<undefined>);

    useViewerStore.setState({
      currentImagePath: images[1].path,
      currentIndex: 1,
      images,
    });

    render(<ImageCanvas />);

    await act(async () => {
      vi.advanceTimersByTime(NAVIGATION_CACHE_PRELOAD_DEBOUNCE_MS);
      await Promise.resolve();
    });

    expect(oldDeferredResolves.length).toBeGreaterThan(0);

    await act(async () => {
      useViewerStore.getState().setCurrentIndex(3);
      await Promise.resolve();
    });
    phase = 'new';

    for (const guard of oldCanStoreGuards) {
      expect(guard()).toBe(false);
    }

    await act(async () => {
      vi.advanceTimersByTime(NAVIGATION_CACHE_PRELOAD_DEBOUNCE_MS);
      await Promise.resolve();
    });

    const keepWindowCallsBeforeOldResolve = trimImageAssetCacheMock.mock.calls.filter(
      ([, maxEntries]) => Number.isFinite(maxEntries as number)
    );
    expect(keepWindowCallsBeforeOldResolve).toHaveLength(1);
    expect(Array.from(keepWindowCallsBeforeOldResolve[0][0] as Set<string>).sort()).toEqual(
      [images[2].path, images[3].path, images[4].path, images[5].path].sort()
    );

    for (const resolve of oldDeferredResolves) {
      resolve();
    }

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const keepWindowCallsAfterOldResolve = trimImageAssetCacheMock.mock.calls.filter(
      ([, maxEntries]) => Number.isFinite(maxEntries as number)
    );
    expect(keepWindowCallsAfterOldResolve).toHaveLength(1);
    expect(Array.from(keepWindowCallsAfterOldResolve[0][0] as Set<string>).sort()).toEqual(
      [images[2].path, images[3].path, images[4].path, images[5].path].sort()
    );
  });

  it('surfaces full asset URL creation failures instead of staying stuck loading', async () => {
    requestFullAssetMock.mockImplementationOnce(async () => {
      throw new Error('convert failed');
    });
    getPreviewAssetMock.mockImplementationOnce(() => new Promise(() => {}));
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    useViewerStore.setState({
      currentImagePath: 'C:/images/current.jpg',
      currentIndex: 0,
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

    render(<ImageCanvas />);

    await act(async () => {
      await Promise.resolve();
    });
    expect(requestFullAssetMock).toHaveBeenCalledWith('C:/images/current.jpg', expect.anything());
    expect(useViewerStore.getState().errorMessage).toContain('Could not create image URL');

    consoleErrorSpy.mockRestore();
  });

  it('renders the full asset when preview rendering stalls', async () => {
    getPreviewAssetMock.mockImplementationOnce(() => new Promise(() => {}));
    getImageMetadataMock.mockResolvedValueOnce({
      width: 4000,
      height: 3000,
      file_size_bytes: 1024,
      format: 'JPEG',
      rust_decode_supported: true,
    });

    class FakeImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;

      set src(_value: string) {
        this.onload?.();
      }
    }
    globalThis.Image = FakeImage as unknown as typeof Image;

    useViewerStore.setState({
      currentImagePath: 'C:/images/current.jpg',
      currentIndex: 0,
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

    const { container } = render(<ImageCanvas />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      vi.advanceTimersByTime(350);
      await Promise.resolve();
      await Promise.resolve();
    });

    const previewImage = container.querySelector('img');
    expect(previewImage).not.toBeNull();
    expect(previewImage?.getAttribute('src')).toBe('asset://localhost/full.jpg');

    await act(async () => {
      fireEvent.error(previewImage as HTMLImageElement);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(requestFullAssetMock).toHaveBeenCalledWith('C:/images/current.jpg', expect.anything());
    expect(useViewerStore.getState().errorMessage).toContain('Could not display image');
  });

  it('loads the full asset after React StrictMode remount checks', async () => {
    getPreviewAssetMock.mockImplementation(() => new Promise(() => {}));

    useViewerStore.setState({
      currentImagePath: 'C:/images/current.jpg',
      currentIndex: 0,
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

    const { container } = render(
      <StrictMode>
        <ImageCanvas />
      </StrictMode>
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(requestFullAssetMock).toHaveBeenCalledWith('C:/images/current.jpg', expect.anything());
    expect(container.querySelector('img')?.getAttribute('src')).toBe('asset://localhost/full.jpg');
  });

  it('does not record visible-source telemetry from a stale prior image during navigation', async () => {
    getPreviewAssetMock.mockImplementation((async (path: string) => {
      if (path === 'C:/images/next.jpg') {
        return new Promise<string>(() => {});
      }

      return 'asset://localhost/cache/current-preview.jpg?v=current';
    }) as unknown as () => Promise<string>);
    requestFullAssetMock.mockImplementation((async (path: string) => {
      return path === 'C:/images/next.jpg'
        ? 'asset://localhost/next-full.jpg'
        : 'asset://localhost/current-full.jpg';
    }) as unknown as () => Promise<string>);

    useViewerStore.setState({
      currentImagePath: 'C:/images/current.jpg',
      currentIndex: 0,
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

    render(<ImageCanvas />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    recordVisibleImageSourceUpdatedTelemetryMock.mockClear();

    await act(async () => {
      useViewerStore.getState().setCurrentImage('C:/images/next.jpg', 1);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(recordVisibleImageSourceUpdatedTelemetryMock).toHaveBeenCalledTimes(1);
    expect(recordVisibleImageSourceUpdatedTelemetryMock).toHaveBeenCalledWith('C:/images/next.jpg');
  });

  it('ignores stale prior-image load events after navigation until the next source loads', async () => {
    getPreviewAssetMock.mockImplementation((async (path: string) => {
      if (path === 'C:/images/next.jpg') {
        return new Promise<string>(() => {});
      }

      return 'asset://localhost/cache/current-preview.jpg?v=current';
    }) as unknown as () => Promise<string>);
    requestFullAssetMock.mockImplementation((async (path: string) => {
      return path === 'C:/images/next.jpg'
        ? 'asset://localhost/next-full.jpg'
        : 'asset://localhost/current-full.jpg';
    }) as unknown as () => Promise<string>);

    useViewerStore.setState({
      currentImagePath: 'C:/images/current.jpg',
      currentIndex: 0,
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

    const { container } = render(<ImageCanvas />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const visibleImage = container.querySelector('img:not(.image-full-loader)');
    const fullLoaderImage = container.querySelector('img.image-full-loader');
    expect(visibleImage?.getAttribute('src')).toBe(
      'asset://localhost/cache/current-preview.jpg?v=current'
    );

    recordPreviewVisibleTelemetryMock.mockClear();
    recordFullResolutionReadyTelemetryMock.mockClear();

    await act(async () => {
      useViewerStore.getState().setCurrentImage('C:/images/next.jpg', 1);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('img:not(.image-full-loader)')?.getAttribute('src')).toBe(
      'asset://localhost/next-full.jpg'
    );

    await act(async () => {
      fireEvent.load(visibleImage as HTMLImageElement);
      fireEvent.load(fullLoaderImage as HTMLImageElement);
      await Promise.resolve();
    });

    expect(recordPreviewVisibleTelemetryMock).not.toHaveBeenCalledWith('C:/images/next.jpg');
    expect(recordFullResolutionReadyTelemetryMock).not.toHaveBeenCalledWith('C:/images/next.jpg');
  });

  it('keeps the preview visible when the full asset cannot render', async () => {
    useViewerStore.setState({
      currentImagePath: 'C:/images/current.jpg',
      currentIndex: 0,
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

    const { container } = render(<ImageCanvas />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const visibleImage = container.querySelector('img:not(.image-full-loader)');
    const fullLoader = container.querySelector('img.image-full-loader');

    expect(visibleImage?.getAttribute('src')).toBe('asset://localhost/cache/preview.jpg?v=preview');
    expect(fullLoader?.getAttribute('src')).toBe('asset://localhost/full.jpg');

    await act(async () => {
      fireEvent.error(fullLoader as HTMLImageElement);
      await Promise.resolve();
    });

    expect(container.querySelector('img:not(.image-full-loader)')?.getAttribute('src')).toBe(
      'asset://localhost/cache/preview.jpg?v=preview'
    );
    expect(useViewerStore.getState().errorMessage).toBeNull();
  });

  it('uses the full asset immediately when preview generation stalls', async () => {
    getPreviewAssetMock.mockImplementationOnce(() => new Promise(() => {}));

    class FakeImage {
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;

      set src(_value: string) {
        this.onload?.();
      }
    }
    globalThis.Image = FakeImage as unknown as typeof Image;

    useViewerStore.setState({
      currentImagePath: 'C:/images/current.jpg',
      currentIndex: 0,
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

    const { container } = render(<ImageCanvas />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(requestFullAssetMock).toHaveBeenCalledWith('C:/images/current.jpg', expect.anything());
    expect(container.querySelector('img')?.getAttribute('src')).toBe('asset://localhost/full.jpg');
  });

  it('uses tiles instead of a full asset for deep-zoom huge JPEGs', async () => {
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      () =>
        ({
          width: 1000,
          height: 800,
          left: 0,
          top: 0,
          right: 1000,
          bottom: 800,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect
    );
    zoomPanState.zoomLevel = 1.5;
    getImageMetadataMock.mockResolvedValueOnce({
      width: 12_000,
      height: 8_000,
      file_size_bytes: 48_000_000,
      format: 'JPEG',
      rust_decode_supported: true,
    });

    useViewerStore.setState({
      currentImagePath: 'C:/images/huge.jpg',
      currentIndex: 0,
      zoomMode: 'custom',
      images: [
        {
          path: 'C:/images/huge.jpg',
          file_name: 'huge.jpg',
          extension: 'jpg',
          size_bytes: 48_000_000,
          modified_at: '1',
        },
      ],
    });

    const { container } = render(<ImageCanvas />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(requestFullAssetMock).not.toHaveBeenCalled();
    expect(container.querySelector('.tiled-image-renderer')).not.toBeNull();
    expect(getImageTileMock).toHaveBeenCalled();

    rectSpy.mockRestore();
  });

  it('uses native tiled detail for large HEIC images with Windows codec support', async () => {
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      () =>
        ({
          width: 1000,
          height: 800,
          left: 0,
          top: 0,
          right: 1000,
          bottom: 800,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect
    );
    zoomPanState.zoomLevel = 1.5;
    getImageMetadataMock.mockResolvedValueOnce({
      width: 12_000,
      height: 8_000,
      file_size_bytes: 48_000_000,
      format: 'HEIC',
      codec_backend: 'windows_native',
      native_decode_supported: true,
      detail_backend: 'windows_native',
      detail_supported: true,
      rust_decode_supported: false,
    });

    useViewerStore.setState({
      currentImagePath: 'C:/images/huge.heic',
      currentIndex: 0,
      zoomMode: 'custom',
      images: [
        {
          path: 'C:/images/huge.heic',
          file_name: 'huge.heic',
          extension: 'heic',
          size_bytes: 48_000_000,
          modified_at: '1',
        },
      ],
    });

    const { container } = render(<ImageCanvas />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(requestFullAssetMock).not.toHaveBeenCalled();
    expect(container.querySelector('.tiled-image-renderer')).not.toBeNull();
    expect(getImageTileMock).toHaveBeenCalled();

    rectSpy.mockRestore();
  });

  it('keeps zoomed-out huge JPEGs on the preview path', async () => {
    zoomPanState.zoomLevel = 0.1;
    getImageMetadataMock.mockResolvedValueOnce({
      width: 20_000,
      height: 16_000,
      file_size_bytes: 80_000_000,
      format: 'JPEG',
      rust_decode_supported: true,
    });

    useViewerStore.setState({
      currentImagePath: 'C:/images/huge.jpg',
      currentIndex: 0,
      zoomMode: 'custom',
      images: [
        {
          path: 'C:/images/huge.jpg',
          file_name: 'huge.jpg',
          extension: 'jpg',
          size_bytes: 80_000_000,
          modified_at: '1',
        },
      ],
    });

    const { container } = render(<ImageCanvas />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('.tiled-image-renderer')).toBeNull();
    expect(getImageTileMock).not.toHaveBeenCalled();
    expect(requestFullAssetMock).not.toHaveBeenCalled();
    expect(container.querySelector('img')?.getAttribute('src')).toBe(
      'asset://localhost/cache/preview.jpg?v=preview'
    );
  });

  it('keeps oversized non-JPEG images on the preview path during deep zoom', async () => {
    zoomPanState.zoomLevel = 1.5;
    getImageMetadataMock.mockResolvedValueOnce({
      width: 20_000,
      height: 12_000,
      file_size_bytes: 180_000_000,
      format: 'TIFF',
      rust_decode_supported: true,
    });

    useViewerStore.setState({
      currentImagePath: 'C:/images/huge.tif',
      currentIndex: 0,
      zoomMode: 'custom',
      images: [
        {
          path: 'C:/images/huge.tif',
          file_name: 'huge.tif',
          extension: 'tif',
          size_bytes: 180_000_000,
          modified_at: '1',
        },
      ],
    });

    const { container } = render(<ImageCanvas />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(requestFullAssetMock).not.toHaveBeenCalled();
    expect(getImageTileMock).not.toHaveBeenCalled();
    expect(container.querySelector('img')?.getAttribute('src')).toBe(
      'asset://localhost/cache/preview.jpg?v=preview'
    );
    expect(useViewerStore.getState().errorMessage).toContain('Full-resolution zoom is limited');

    await act(async () => {
      fireEvent.load(container.querySelector('img') as HTMLImageElement);
      await Promise.resolve();
    });

    expect(useViewerStore.getState().errorMessage).toContain('Full-resolution zoom is limited');
  });

  it('does not use stale previous-image metadata to authorize full-resolution loads', async () => {
    zoomPanState.zoomLevel = 1.5;
    let resolveHugeMetadata:
      ((metadata: Awaited<ReturnType<typeof getImageMetadataMock>>) => void) | null = null;
    getImageMetadataMock
      .mockResolvedValueOnce({
        width: 1200,
        height: 900,
        file_size_bytes: 1024,
        format: 'JPEG',
        rust_decode_supported: true,
      })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveHugeMetadata = resolve;
          })
      );

    const firstImage = {
      path: 'C:/images/small.jpg',
      file_name: 'small.jpg',
      extension: 'jpg',
      size_bytes: 1,
      modified_at: '1',
    };
    const secondImage = {
      path: 'C:/images/huge.tif',
      file_name: 'huge.tif',
      extension: 'tif',
      size_bytes: 180_000_000,
      modified_at: '1',
    };

    useViewerStore.setState({
      currentImagePath: firstImage.path,
      currentIndex: 0,
      zoomMode: 'custom',
      images: [firstImage, secondImage],
    });

    render(<ImageCanvas />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(requestFullAssetMock).toHaveBeenCalledWith(firstImage.path, expect.anything());
    requestFullAssetMock.mockClear();

    await act(async () => {
      useViewerStore.getState().setCurrentImage(secondImage.path, 1);
      useViewerStore.getState().setZoomLevel(1.5);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(requestFullAssetMock).not.toHaveBeenCalled();

    await act(async () => {
      resolveHugeMetadata?.({
        width: 20_000,
        height: 12_000,
        file_size_bytes: 180_000_000,
        format: 'TIFF',
        rust_decode_supported: true,
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(requestFullAssetMock).not.toHaveBeenCalled();
    expect(useViewerStore.getState().errorMessage).toContain('Full-resolution zoom is limited');
  });

  it('falls back to the browser asset when a safe native-codec preview is unavailable', async () => {
    getPreviewAssetMock.mockRejectedValueOnce(new Error('native preview unavailable'));
    getImageMetadataMock.mockResolvedValueOnce({
      width: 4000,
      height: 3000,
      file_size_bytes: 12_000_000,
      format: 'HEIC',
      rust_decode_supported: false,
    });

    useViewerStore.setState({
      currentImagePath: 'C:/images/native.heic',
      currentIndex: 0,
      images: [
        {
          path: 'C:/images/native.heic',
          file_name: 'native.heic',
          extension: 'heic',
          size_bytes: 12_000_000,
          modified_at: '1',
        },
      ],
    });

    render(<ImageCanvas />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(requestFullAssetMock).toHaveBeenCalledWith('C:/images/native.heic', expect.anything());
  });

  it('falls back to the full asset when safe tiled decoding fails', async () => {
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      () =>
        ({
          width: 1000,
          height: 800,
          left: 0,
          top: 0,
          right: 1000,
          bottom: 800,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    zoomPanState.zoomLevel = 1.5;
    getImageTileMock.mockRejectedValueOnce(new Error('tile decode failed'));
    getImageMetadataMock.mockResolvedValueOnce({
      width: 8000,
      height: 6000,
      file_size_bytes: 48_000_000,
      format: 'JPEG',
      rust_decode_supported: true,
    });

    useViewerStore.setState({
      currentImagePath: 'C:/images/huge.jpg',
      currentIndex: 0,
      zoomMode: 'custom',
      images: [
        {
          path: 'C:/images/huge.jpg',
          file_name: 'huge.jpg',
          extension: 'jpg',
          size_bytes: 48_000_000,
          modified_at: '1',
        },
      ],
    });

    render(<ImageCanvas />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getImageTileMock).toHaveBeenCalled();
    expect(requestFullAssetMock).toHaveBeenCalledWith('C:/images/huge.jpg', expect.anything());

    warnSpy.mockRestore();
    rectSpy.mockRestore();
  });

  it('keeps oversized JPEGs on preview when tiled decoding fails', async () => {
    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      () =>
        ({
          width: 1000,
          height: 800,
          left: 0,
          top: 0,
          right: 1000,
          bottom: 800,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect
    );
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    zoomPanState.zoomLevel = 1.5;
    getImageTileMock.mockRejectedValueOnce(new Error('tile decode failed'));
    getImageMetadataMock.mockResolvedValueOnce({
      width: 12_000,
      height: 8_000,
      file_size_bytes: 96_000_000,
      format: 'JPEG',
      rust_decode_supported: true,
    });

    useViewerStore.setState({
      currentImagePath: 'C:/images/oversized.jpg',
      currentIndex: 0,
      zoomMode: 'custom',
      images: [
        {
          path: 'C:/images/oversized.jpg',
          file_name: 'oversized.jpg',
          extension: 'jpg',
          size_bytes: 96_000_000,
          modified_at: '1',
        },
      ],
    });

    render(<ImageCanvas />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getImageTileMock).toHaveBeenCalled();
    expect(requestFullAssetMock).not.toHaveBeenCalled();
    expect(useViewerStore.getState().errorMessage).toContain('Full-resolution zoom is limited');

    warnSpy.mockRestore();
    rectSpy.mockRestore();
  });

  it('shows a bounded preview while basic metadata is unresolved without authorizing full decode', async () => {
    let finish!: (value: ImageMetadata) => void;
    getImageMetadataMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    seedCurrentImage();
    const { container } = render(<ImageCanvas />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('img')?.getAttribute('src')).toContain('preview.jpg');
    expect(requestFullAssetMock).not.toHaveBeenCalled();
    await act(async () => {
      finish({ width: 1200, height: 900, file_size_bytes: 1, format: 'JPEG' });
      await Promise.resolve();
    });
  });

  it.each([
    [
      'oversized',
      { width: 30000, height: 20000, file_size_bytes: 1, format: 'TIFF', browser_renderable: true },
    ],
    [
      'native-only',
      { width: 1200, height: 900, file_size_bytes: 1, format: 'HEIC', browser_renderable: false },
    ],
    [
      'safe browser',
      { width: 4000, height: 3000, file_size_bytes: 1, format: 'JPEG', browser_renderable: true },
    ],
  ] as const)('gates a preview DOM failure on fresh %s metadata', async (_label, freshMetadata) => {
    let finish!: (value: ImageMetadata) => void;
    getImageMetadataMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    seedCurrentImage();
    const { container } = render(<ImageCanvas />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const preview = container.querySelector('img')!;
    fireEvent.error(preview);
    expect(requestFullAssetMock).not.toHaveBeenCalled();
    await act(async () => {
      finish(freshMetadata);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(requestFullAssetMock).toHaveBeenCalledTimes(freshMetadata.format === 'JPEG' ? 1 : 0);
  });

  it('revalidates a revisited path and does not authorize adjacent full decode from old dimensions', async () => {
    const other = { ...currentImage, path: 'C:/images/other.jpg', file_name: 'other.jpg' };
    useViewerStore.setState({
      currentImagePath: currentImage.path,
      currentIndex: 0,
      images: [currentImage, other],
    });
    const { container } = render(<ImageCanvas />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    const oldPreview = container.querySelector('img')!;
    await act(async () => {
      useViewerStore.getState().setCurrentIndex(1);
      await Promise.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      vi.advanceTimersByTime(200);
      await Promise.resolve();
    });
    expect(preloadFullAssetMock).not.toHaveBeenCalled();
    requestFullAssetMock.mockClear();
    getImageMetadataMock.mockResolvedValueOnce({
      width: 30000,
      height: 20000,
      file_size_bytes: 1,
      format: 'TIFF',
      browser_renderable: false,
    });
    await act(async () => {
      useViewerStore.getState().setCurrentIndex(0);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getImageMetadataMock).toHaveBeenCalledTimes(3);
    fireEvent.error(oldPreview);
    const newPreview = container.querySelector('img')!;
    fireEvent.error(newPreview);
    expect(requestFullAssetMock).not.toHaveBeenCalled();
  });

  it('recovers a failed DOM preview at 25 percent zoom after safe tile-candidate metadata resolves', async () => {
    zoomPanState.zoomLevel = 0.25;
    let finish!: (value: ImageMetadata) => void;
    getImageMetadataMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    seedCurrentImage();
    useViewerStore.setState({ zoomMode: 'custom', zoomLevel: 0.25 });
    const { container } = render(<ImageCanvas />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const preview = container.querySelector('img')!;
    fireEvent.error(preview);
    expect(requestFullAssetMock).not.toHaveBeenCalled();
    await act(async () => {
      finish({
        width: 9000,
        height: 6000,
        file_size_bytes: 1,
        format: 'JPEG',
        browser_renderable: true,
      });
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getImageTileMock).not.toHaveBeenCalled();
    expect(requestFullAssetMock).toHaveBeenCalledTimes(1);
    expect(useViewerStore.getState().errorMessage).toBeNull();
  });

  it('keeps ordinary source deferral while a low-zoom tile-candidate preview works', async () => {
    zoomPanState.zoomLevel = 0.25;
    getImageMetadataMock.mockResolvedValueOnce({
      width: 9000,
      height: 6000,
      file_size_bytes: 1,
      format: 'JPEG',
      browser_renderable: true,
    });
    seedCurrentImage();
    useViewerStore.setState({ zoomMode: 'custom', zoomLevel: 0.25 });
    const { container } = render(<ImageCanvas />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    fireEvent.load(container.querySelector('img')!);
    await act(async () => {
      vi.advanceTimersByTime(500);
      await Promise.resolve();
    });
    expect(requestFullAssetMock).not.toHaveBeenCalled();
    expect(getImageTileMock).not.toHaveBeenCalled();
  });

  it('lets active tiles recover a failed preview without reporting a source-size error', async () => {
    const rectSpy = stubCanvasRect();
    zoomPanState.zoomLevel = 1.5;
    let finish!: (value: ImageMetadata) => void;
    getImageMetadataMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    seedCurrentImage();
    useViewerStore.setState({ zoomMode: 'custom', zoomLevel: 1.5 });
    const { container } = render(<ImageCanvas />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    fireEvent.error(container.querySelector('img')!);
    await act(async () => {
      finish({
        width: 20000,
        height: 12000,
        file_size_bytes: 1,
        format: 'JPEG',
        browser_renderable: true,
      });
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('.tiled-image-renderer')).not.toBeNull();
    expect(getImageTileMock).toHaveBeenCalled();
    expect(requestFullAssetMock).not.toHaveBeenCalled();
    expect(useViewerStore.getState().errorMessage).toBeNull();
    expect(releaseRetainedPreviewHandleMock).toHaveBeenCalledWith('C:/images/current.jpg');
    rectSpy.mockRestore();
  });

  it('trims full cache immediately on navigation and clears preview retention on unmount', async () => {
    seedCurrentImage();
    const { unmount } = render(<ImageCanvas />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(setPreviewRetentionWindowMock).toHaveBeenCalled();
    expect(trimFullImageAssetCacheMock).toHaveBeenCalled();

    unmount();
    expect(clearPreviewRetentionWindowMock).toHaveBeenCalledTimes(1);
  });

  it('computes letterbox-adjusted fit-mode clipPath and falls back cleanly on 0x0 rects', async () => {
    getImageMetadataMock.mockResolvedValue({
      width: 1600,
      height: 800,
      file_size_bytes: 1024,
      format: 'JPEG',
      rust_decode_supported: true,
    });
    seedCurrentImage();
    useViewerStore.setState({
      zoomMode: 'fit',
      pendingCropPreview: { x: 0.1, y: 0.25, width: 0.5, height: 0.5 },
    });

    const originalResizeObserver = globalThis.ResizeObserver;
    let resizeCallback: (() => void) | null = null;
    const observeMock = vi.fn();
    const disconnectMock = vi.fn();
    globalThis.ResizeObserver = class {
      constructor(callback: ResizeObserverCallback) {
        resizeCallback = () => callback([], this as unknown as ResizeObserver);
      }
      observe = observeMock;
      unobserve = vi.fn();
      disconnect = disconnectMock;
    } as unknown as typeof ResizeObserver;

    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
      () =>
        ({
          width: 0,
          height: 0,
          left: 0,
          top: 0,
          right: 0,
          bottom: 0,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect
    );

    try {
      const { container, unmount } = render(<ImageCanvas />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const img = container.querySelector(
        'img[data-active-viewer-image="true"]'
      ) as HTMLImageElement;
      expect(img).not.toBeNull();
      expect(img.style.clipPath).toBe('inset(25% 40% 25% 10%)');
      expect(img.style.clipPath).not.toContain('NaN');
      expect(observeMock).toHaveBeenCalledWith(img);

      Object.defineProperty(img, 'naturalWidth', { value: 1600, configurable: true });
      Object.defineProperty(img, 'naturalHeight', { value: 800, configurable: true });
      rectSpy.mockImplementation(
        () =>
          ({
            width: 800,
            height: 600,
            left: 0,
            top: 0,
            right: 800,
            bottom: 600,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          }) as DOMRect
      );

      await act(async () => {
        resizeCallback?.();
      });

      expect(img.style.clipPath).toBe('inset(33.3333% 40% 33.3333% 10%)');

      unmount();
      expect(disconnectMock).toHaveBeenCalled();
    } finally {
      rectSpy.mockRestore();
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it('does not reconstruct ResizeObserver across panX/panY ticks', async () => {
    const currentPath = 'C:/Photos/pan-observer.jpg';
    useViewerStore.setState({
      currentImagePath: currentPath,
      images: [
        {
          path: currentPath,
          file_name: 'pan-observer.jpg',
          extension: 'jpg',
          size_bytes: 1024,
          modified_at: '1000',
        },
      ],
      currentIndex: 0,
      zoomMode: 'custom',
      isCropMode: false,
      pendingCropPreview: { x: 0.1, y: 0.25, width: 0.5, height: 0.5 },
    });

    const originalResizeObserver = globalThis.ResizeObserver;
    let constructorCount = 0;
    const observeMock = vi.fn();
    const disconnectMock = vi.fn();
    globalThis.ResizeObserver = class {
      constructor() {
        constructorCount += 1;
      }
      observe = observeMock;
      unobserve = vi.fn();
      disconnect = disconnectMock;
    } as unknown as typeof ResizeObserver;

    try {
      const { rerender, unmount } = render(<ImageCanvas />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const initialConstructors = constructorCount;
      expect(initialConstructors).toBeGreaterThan(0);

      zoomPanState.panX = 12;
      zoomPanState.panY = -8;
      rerender(<ImageCanvas />);
      zoomPanState.panX = 24;
      zoomPanState.panY = -16;
      rerender(<ImageCanvas />);

      expect(constructorCount).toBe(initialConstructors);
      expect(disconnectMock).not.toHaveBeenCalled();

      unmount();
      expect(disconnectMock).toHaveBeenCalledTimes(1);
    } finally {
      zoomPanState.panX = 0;
      zoomPanState.panY = 0;
      globalThis.ResizeObserver = originalResizeObserver;
    }
  });

  it('skips getBoundingClientRect measurements on pan/zoom frames when Crop and Analysis overlays are off', async () => {
    seedCurrentImage();
    useViewerStore.setState({
      zoomMode: 'custom',
      isCropMode: false,
      pendingCropPreview: null,
    });

    const rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect');
    try {
      const { rerender } = render(<ImageCanvas />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      rectSpy.mockClear();
      zoomPanState.panX = 25;
      zoomPanState.panY = -15;
      zoomPanState.zoomLevel = 2;
      rerender(<ImageCanvas />);

      zoomPanState.panX = 60;
      zoomPanState.panY = -40;
      zoomPanState.zoomLevel = 2.5;
      rerender(<ImageCanvas />);

      expect(rectSpy).not.toHaveBeenCalled();
    } finally {
      zoomPanState.panX = 0;
      zoomPanState.panY = 0;
      zoomPanState.zoomLevel = 1;
      rectSpy.mockRestore();
    }
  });

  it('switches immediately from a broken preview URL to the full-resolution fallback URL on preview error', async () => {
    getImageMetadataMock.mockResolvedValue({
      width: 1600,
      height: 1200,
      file_size_bytes: 1024,
      format: 'JPEG',
      rust_decode_supported: true,
    });
    seedCurrentImage();
    const { container } = render(<ImageCanvas />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const previewImg = container.querySelector(
      'img[data-active-viewer-image="true"]'
    ) as HTMLImageElement;
    expect(previewImg).not.toBeNull();
    expect(previewImg.getAttribute('src')).toContain('preview');

    fireEvent.error(previewImg);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const fallbackImg = container.querySelector(
      'img[data-active-viewer-image="true"]'
    ) as HTMLImageElement;
    expect(fallbackImg).not.toBeNull();
    expect(fallbackImg.getAttribute('src')).toContain('full');
  });

  it('expires touch double-tap dblclick suppression so a later mouse double-click is not swallowed', async () => {
    vi.useFakeTimers();
    const rectSpy = stubCanvasRect();
    const onVirtualNavNext = vi.fn();
    const onVirtualNavPrev = vi.fn();
    const parentDoubleClick = vi.fn();

    try {
      seedCurrentImage();
      const { container } = render(
        <div onDoubleClick={parentDoubleClick}>
          <ImageCanvas onVirtualNavNext={onVirtualNavNext} onVirtualNavPrev={onVirtualNavPrev} />
        </div>
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const canvas = container.querySelector('.image-canvas') as HTMLDivElement;
      fireEvent.pointerDown(canvas, {
        pointerType: 'touch',
        pointerId: 1,
        clientX: 700,
        clientY: 200,
      });
      fireEvent.pointerUp(canvas, {
        pointerType: 'touch',
        pointerId: 1,
        clientX: 700,
        clientY: 200,
      });
      fireEvent.pointerDown(canvas, {
        pointerType: 'touch',
        pointerId: 1,
        clientX: 702,
        clientY: 200,
      });
      fireEvent.pointerUp(canvas, {
        pointerType: 'touch',
        pointerId: 1,
        clientX: 702,
        clientY: 200,
      });
      expect(onVirtualNavNext).toHaveBeenCalledTimes(1);

      // Advance past suppression deadline without firing synthetic dblclick.
      vi.advanceTimersByTime(600);
      fireEvent.doubleClick(canvas);
      expect(parentDoubleClick).toHaveBeenCalledTimes(1);
    } finally {
      rectSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('unmounts the tiled preview image when preview display fails in tiled mode', async () => {
    const rectSpy = stubCanvasRect();
    zoomPanState.zoomLevel = 1.5;
    getImageMetadataMock.mockResolvedValue({
      width: 20000,
      height: 12000,
      file_size_bytes: 1,
      format: 'JPEG',
      browser_renderable: true,
    });
    seedCurrentImage();
    useViewerStore.setState({ zoomMode: 'custom', zoomLevel: 1.5 });

    try {
      const { container } = render(<ImageCanvas />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });

      const tiledPreview = container.querySelector('.tiled-image-preview') as HTMLImageElement;
      expect(tiledPreview).not.toBeNull();

      fireEvent.error(tiledPreview);
      expect(container.querySelector('.tiled-image-preview')).toBeNull();
    } finally {
      zoomPanState.zoomLevel = 1;
      rectSpy.mockRestore();
    }
  });

  it('sets crossOrigin="anonymous" on both active viewer and preload full-resolution img elements', async () => {
    const rectSpy = stubCanvasRect();
    let resolveFull!: (url: string) => void;
    requestFullAssetMock.mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          resolveFull = resolve;
        })
    );
    seedCurrentImage();
    useViewerStore.setState({ zoomMode: 'actual', zoomLevel: 1 });

    try {
      const { container } = render(<ImageCanvas />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      const activeImg = container.querySelector(
        'img[data-active-viewer-image="true"]'
      ) as HTMLImageElement | null;
      expect(activeImg).not.toBeNull();
      expect(activeImg).toHaveAttribute('crossOrigin', 'anonymous');

      await act(async () => {
        resolveFull('lightframe-media://localhost/session/s/image/full');
        await Promise.resolve();
      });

      const preloadImg = container.querySelector(
        'img.image-full-loader'
      ) as HTMLImageElement | null;
      expect(preloadImg).not.toBeNull();
      expect(preloadImg).toHaveAttribute('crossOrigin', 'anonymous');
    } finally {
      rectSpy.mockRestore();
    }
  });
});
