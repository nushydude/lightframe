import { act, render } from '@testing-library/react';
import { useRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { imageWorkScheduler } from '../services/imageWorkScheduler';
import type { ImageMetadata } from '../types/image';
import { TiledImageRenderer } from './TiledImageRenderer';

const { getImageTileMock, generatedImageAssetToUrlMock } = vi.hoisted(() => ({
  getImageTileMock: vi.fn(),
  generatedImageAssetToUrlMock: vi.fn(
    (asset: { file_path: string; cache_key: string }) =>
      `asset://localhost/${asset.file_path}?v=${asset.cache_key}`
  ),
}));

vi.mock('../services/tauriCommands', () => ({
  getImageTile: getImageTileMock,
  generatedImageAssetToUrl: generatedImageAssetToUrlMock,
}));

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function metadata(): ImageMetadata {
  return {
    width: 12_000,
    height: 8_000,
    file_size_bytes: 48_000_000,
    format: 'JPEG',
    rust_decode_supported: true,
  };
}

function Harness({ panX }: { panX: number }) {
  const containerRef = useRef<HTMLDivElement | null>(null);

  return (
    <div ref={containerRef}>
      <TiledImageRenderer
        containerRef={containerRef}
        filePath="C:/images/huge.jpg"
        metadata={metadata()}
        previewSrc="asset://localhost/preview.jpg"
        zoomMode="custom"
        zoomLevel={1.5}
        panX={panX}
        panY={0}
        onPreviewLoad={vi.fn()}
        onPreviewError={vi.fn()}
        onTileError={vi.fn()}
      />
    </div>
  );
}

describe('TiledImageRenderer', () => {
  let rectSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    getImageTileMock.mockClear();
    generatedImageAssetToUrlMock.mockClear();
    getImageTileMock.mockImplementation(() => createDeferred().promise);
    imageWorkScheduler.resetForTests();
    rectSpy = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(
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
  });

  afterEach(() => {
    rectSpy.mockRestore();
    imageWorkScheduler.resetForTests();
  });

  it('does not restart identical tile work while panning inside the same tile window', async () => {
    const { rerender } = render(<Harness panX={0} />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getImageTileMock).toHaveBeenCalledTimes(2);
    expect(getImageTileMock.mock.calls[0]?.[6]).toMatchObject({ generationToken: 0 });

    rerender(<Harness panX={10} />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getImageTileMock).toHaveBeenCalledTimes(2);
  });

  it('aborts running native tile consumers when the renderer leaves the image', async () => {
    const pending = createDeferred<{ file_path: string; cache_key: string }>();
    getImageTileMock.mockImplementation(() => pending.promise);
    const { unmount } = render(<Harness panX={0} />);
    await act(async () => {
      await Promise.resolve();
    });
    const contexts = getImageTileMock.mock.calls.map((call) => call[6] as { signal: AbortSignal });
    expect(contexts).toHaveLength(2);
    expect(contexts.every((context) => !context.signal.aborted)).toBe(true);
    unmount();
    expect(contexts.every((context) => context.signal.aborted)).toBe(true);
    await act(async () => {
      pending.resolve({ file_path: 'stale', cache_key: 'stale' });
    });
    expect(generatedImageAssetToUrlMock).not.toHaveBeenCalledWith({
      file_path: 'stale',
      cache_key: 'stale',
    });
  });

  it('bounds tile requests using performanceMode profile limits', async () => {
    rectSpy.mockImplementation(
      () =>
        ({
          width: 4000,
          height: 3000,
          left: 0,
          top: 0,
          right: 4000,
          bottom: 3000,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect
    );

    function LowMemoryHarness() {
      const containerRef = useRef<HTMLDivElement | null>(null);
      return (
        <div ref={containerRef}>
          <TiledImageRenderer
            containerRef={containerRef}
            filePath="C:/images/huge-lowmem.jpg"
            metadata={metadata()}
            previewSrc="asset://localhost/preview.jpg"
            zoomMode="custom"
            zoomLevel={1}
            panX={0}
            panY={0}
            performanceMode="lowMemory"
            onPreviewLoad={vi.fn()}
            onPreviewError={vi.fn()}
            onTileError={vi.fn()}
          />
        </div>
      );
    }

    render(<LowMemoryHarness />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getImageTileMock.mock.calls.length).toBeLessThanOrEqual(24);
  });

  it('evicts off-viewport cached tile URLs on idle trim even when few visible tiles loaded', async () => {
    function ZoomedHarness({ panX }: { panX: number }) {
      const containerRef = useRef<HTMLDivElement | null>(null);
      return (
        <div ref={containerRef}>
          <TiledImageRenderer
            containerRef={containerRef}
            filePath="C:/images/huge-idle.jpg"
            metadata={metadata()}
            previewSrc="asset://localhost/preview.jpg"
            zoomMode="custom"
            zoomLevel={8}
            panX={panX}
            panY={0}
            onPreviewLoad={vi.fn()}
            onPreviewError={vi.fn()}
            onTileError={vi.fn()}
          />
        </div>
      );
    }

    getImageTileMock.mockImplementation(async (path, _w, _h, _tileSize, tileX, tileY) => ({
      file_path: `${path}-${tileX}-${tileY}.png`,
      cache_key: `${tileX}:${tileY}`,
    }));

    const { container, rerender } = render(<ZoomedHarness panX={0} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const firstCall = getImageTileMock.mock.calls[0];
    expect(firstCall).toBeDefined();
    const initialTileX = firstCall?.[4] as number;
    const initialTileY = firstCall?.[5] as number;
    expect(container.querySelectorAll('.tiled-image-tile').length).toBeGreaterThan(0);

    // Pan far right so the initial tiles leave the viewport; hold new tiles pending in-flight
    // (cancelling cleanly on abort so imageWorkScheduler slots free up when panning back).
    getImageTileMock.mockImplementation(
      (_path, _w, _h, _tileSize, _tileX, _tileY, context?: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          const abort = () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (context?.signal?.aborted) {
            abort();
            return;
          }
          context?.signal?.addEventListener('abort', abort, { once: true });
        })
    );
    rerender(<ZoomedHarness panX={-3000} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // Dispatch idle trim while fewer than keepKeys.size tiles loaded in the new viewport.
    act(() => {
      window.dispatchEvent(new CustomEvent('lightframe:idle-memory-trim'));
    });

    // Panning back to panX=0 aborts the pending viewport requests and must re-request the evicted tile.
    getImageTileMock.mockImplementation(async (path, _w, _h, _tileSize, tileX, tileY) => ({
      file_path: `${path}-${tileX}-${tileY}.png`,
      cache_key: `${tileX}:${tileY}`,
    }));
    rerender(<ZoomedHarness panX={0} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const callsAfterReturn = getImageTileMock.mock.calls.filter(
      (call) => call[4] === initialTileX && call[5] === initialTileY
    ).length;
    expect(callsAfterReturn).toBe(2);
  });

  it('aborts in-flight tile requests when the visible tile list becomes empty and positions tiles with translate3d', async () => {
    const pending = createDeferred<{ file_path: string; cache_key: string }>();
    getImageTileMock.mockImplementation(() => pending.promise);

    const { container, rerender } = render(<Harness panX={0} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const renderer = container.querySelector('.tiled-image-renderer') as HTMLElement | null;
    expect(renderer).not.toBeNull();
    expect(renderer!.style.left).toBe('0px');
    expect(renderer!.style.top).toBe('0px');
    expect(renderer!.style.transform).toContain('translate3d(');

    const contexts = getImageTileMock.mock.calls.map((call) => call[6] as { signal: AbortSignal });
    expect(contexts.length).toBeGreaterThan(0);
    expect(contexts.every((context) => !context.signal.aborted)).toBe(true);

    // Pan far outside the viewport so getVisibleTileRequests returns an empty array
    rerender(<Harness panX={100_000} />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(contexts.every((context) => context.signal.aborted)).toBe(true);
  });

  it('applies lookPreviewFilter to the tiled renderer container in deep-zoom mode', async () => {
    getImageTileMock.mockResolvedValue({
      file_path: 'C:/cache/tile.png',
      cache_key: '0:0',
    });

    function FilteredHarness() {
      const containerRef = useRef<HTMLDivElement | null>(null);
      return (
        <div ref={containerRef}>
          <TiledImageRenderer
            containerRef={containerRef}
            filePath="C:/images/huge-filtered.jpg"
            metadata={metadata()}
            previewSrc="asset://localhost/preview.jpg"
            zoomMode="custom"
            zoomLevel={2}
            panX={0}
            panY={0}
            lookPreviewFilter="brightness(1.2) contrast(1.1)"
            onPreviewLoad={vi.fn()}
            onPreviewError={vi.fn()}
            onTileError={vi.fn()}
          />
        </div>
      );
    }

    const { container } = render(<FilteredHarness />);
    const renderer = container.querySelector('.tiled-image-renderer') as HTMLElement | null;
    expect(renderer).not.toBeNull();
    expect(renderer!.style.filter).toBe('brightness(1.2) contrast(1.1)');
  });

  it('re-requests tiles with a fresh scheduler key when cacheBuster increments', async () => {
    let tileSeq = 0;
    getImageTileMock.mockImplementation(async () => ({
      file_path: `C:/cache/tile-${++tileSeq}.png`,
      cache_key: `cb-${tileSeq}`,
    }));

    function CacheBustedHarness({ cacheBuster }: { cacheBuster: number }) {
      const containerRef = useRef<HTMLDivElement | null>(null);
      return (
        <div ref={containerRef}>
          <TiledImageRenderer
            containerRef={containerRef}
            filePath="C:/images/huge-edited.jpg"
            metadata={metadata()}
            cacheBuster={cacheBuster}
            previewSrc="asset://localhost/preview.jpg"
            zoomMode="custom"
            zoomLevel={1.5}
            panX={0}
            panY={0}
            onPreviewLoad={vi.fn()}
            onPreviewError={vi.fn()}
            onTileError={vi.fn()}
          />
        </div>
      );
    }

    const { rerender } = render(<CacheBustedHarness cacheBuster={1} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    const firstBatchCount = getImageTileMock.mock.calls.length;
    expect(firstBatchCount).toBeGreaterThan(0);

    rerender(<CacheBustedHarness cacheBuster={2} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getImageTileMock.mock.calls.length).toBeGreaterThan(firstBatchCount);
  });

  it('sets crossOrigin="anonymous" on both preview and tile img elements', async () => {
    let tileSeq = 0;
    getImageTileMock.mockImplementation(async () => ({
      file_path: `C:/cache/cors-tile-${++tileSeq}.png`,
      cache_key: `cors-${tileSeq}`,
    }));

    const { container } = render(<Harness panX={0} />);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const previewImg = container.querySelector('.tiled-image-preview');
    expect(previewImg).toHaveAttribute('crossOrigin', 'anonymous');

    const tileImgs = container.querySelectorAll('.tiled-image-tile');
    expect(tileImgs.length).toBeGreaterThan(0);
    for (const tileImg of tileImgs) {
      expect(tileImg).toHaveAttribute('crossOrigin', 'anonymous');
    }
  });
});
