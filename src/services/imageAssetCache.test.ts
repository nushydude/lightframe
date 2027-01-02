import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { estimatePreviewAssetBytes } from './cacheMemory';

const convertFileSrcMock = vi.fn((path: string) => `asset://localhost/${path}`);
const retainDecodedImageMock = vi.fn((url: string) => ({ url }) as unknown as HTMLImageElement);
const releaseRetainedDecodedImageMock = vi.fn();
type GeneratedImageAssetMock = {
  file_path: string;
  cache_key: string;
  width?: number;
  height?: number;
};

const defaultGetPreviewImageMock = async (
  path: string,
  maxDimension: number,
  invalidationBust?: number
): Promise<GeneratedImageAssetMock> => ({
  file_path: `C:/cache/preview-${maxDimension}-${path.replace(/[:/]/g, '_')}-${invalidationBust ?? 'base'}.jpg`,
  cache_key: `preview-${maxDimension}-${path}-${invalidationBust ?? 'base'}`,
});
const getPreviewImageMock = vi.fn(defaultGetPreviewImageMock);

vi.mock('./tauriCommands', () => ({
  convertFileSrc: convertFileSrcMock,
  generatedImageAssetToUrl: (asset: { file_path: string; cache_key: string }) =>
    `${convertFileSrcMock(asset.file_path)}?v=${encodeURIComponent(asset.cache_key)}`,
  getPreviewImage: getPreviewImageMock,
}));

vi.mock('./retainedImage', () => ({
  retainDecodedImage: retainDecodedImageMock,
  releaseRetainedDecodedImage: releaseRetainedDecodedImageMock,
}));

async function loadCacheModule() {
  return import('./imageAssetCache');
}

function createDeferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('imageAssetCache', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    getPreviewImageMock.mockImplementation(defaultGetPreviewImageMock);
    retainDecodedImageMock.mockImplementation(
      (url: string) => ({ url }) as unknown as HTMLImageElement
    );
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns the same URL for repeated reads before invalidation', async () => {
    const { requestFullAsset } = await loadCacheModule();

    const first = await requestFullAsset('C:/images/a.jpg');
    const second = await requestFullAsset('C:/images/a.jpg');

    expect(first).toBe(second);
    expect(first).not.toContain('v=');
    expect(convertFileSrcMock).toHaveBeenCalledTimes(1);
  });

  it('invalidateImageAsset changes only the invalidated path URL', async () => {
    const { requestFullAsset, invalidateImageAsset } = await loadCacheModule();

    const pathA = 'C:/images/a.jpg';
    const pathB = 'C:/images/b.jpg';

    const firstA = await requestFullAsset(pathA);
    const firstB = await requestFullAsset(pathB);

    vi.setSystemTime(new Date('2026-01-01T00:00:05.000Z'));
    invalidateImageAsset(pathA);

    const secondA = await requestFullAsset(pathA);
    const secondB = await requestFullAsset(pathB);

    expect(secondA).not.toBe(firstA);
    expect(secondA).toContain('v=');
    expect(secondB).toBe(firstB);
    expect(convertFileSrcMock).toHaveBeenCalledTimes(3);
  });

  it('applies invalidation version when path is invalidated before first read', async () => {
    const { requestFullAsset, invalidateImageAsset } = await loadCacheModule();
    const path = 'C:/images/new.jpg';

    vi.setSystemTime(new Date('2026-01-01T00:00:09.000Z'));
    invalidateImageAsset(path);

    const url = await requestFullAsset(path);

    expect(url).toContain('v=1767225609000');
    expect(convertFileSrcMock).toHaveBeenCalledTimes(1);
  });

  it('preserves invalidation version across trim eviction for future reads', async () => {
    const { requestFullAsset, invalidateImageAsset, trimImageAssetCache } = await loadCacheModule();
    const path = 'C:/images/trim-race.jpg';

    await requestFullAsset(path);

    vi.setSystemTime(new Date('2026-01-01T00:00:12.000Z'));
    const invalidationVersion = Date.now();
    invalidateImageAsset(path);

    trimImageAssetCache(new Set(), 0);

    const urlAfterTrim = await requestFullAsset(path);
    expect(urlAfterTrim).toContain(`v=${invalidationVersion}`);
  });

  it('trimImageAssetCache keeps requested paths and evicts distant entries deterministically', async () => {
    const { requestFullAsset, trimImageAssetCache } = await loadCacheModule();

    const pathA = 'C:/images/a.jpg';
    const pathB = 'C:/images/b.jpg';
    const pathC = 'C:/images/c.jpg';
    const pathD = 'C:/images/d.jpg';

    await requestFullAsset(pathA);
    vi.setSystemTime(new Date('2026-01-01T00:00:01.000Z'));
    await requestFullAsset(pathB);
    vi.setSystemTime(new Date('2026-01-01T00:00:02.000Z'));
    await requestFullAsset(pathC);
    vi.setSystemTime(new Date('2026-01-01T00:00:03.000Z'));
    await requestFullAsset(pathD);

    expect(convertFileSrcMock).toHaveBeenCalledTimes(4);

    trimImageAssetCache(new Set([pathC]), 2);

    await requestFullAsset(pathC);
    await requestFullAsset(pathD);
    expect(convertFileSrcMock).toHaveBeenCalledTimes(4);

    await requestFullAsset(pathA);
    await requestFullAsset(pathB);
    expect(convertFileSrcMock).toHaveBeenCalledTimes(6);
  });

  it('trimImageAssetCache can prune non-keep paths even when cache is under max size', async () => {
    const { requestFullAsset, trimImageAssetCache } = await loadCacheModule();

    const keepPath = 'C:/images/keep.jpg';
    const stalePath = 'C:/images/stale.jpg';

    await requestFullAsset(keepPath);
    await requestFullAsset(stalePath);
    expect(convertFileSrcMock).toHaveBeenCalledTimes(2);

    trimImageAssetCache(new Set([keepPath]), 12, { pruneMissing: true });

    await requestFullAsset(keepPath);
    await requestFullAsset(stalePath);
    expect(convertFileSrcMock).toHaveBeenCalledTimes(3);
  });

  it('trimImageAssetCache can prune against a wider folder scope than the visible keep set', async () => {
    const { requestFullAsset, trimImageAssetCache } = await loadCacheModule();

    const visiblePath = 'C:/images/favorite.jpg';
    const hiddenPath = 'C:/images/not-favorite.jpg';
    const stalePath = 'C:/images/removed.jpg';

    await requestFullAsset(visiblePath);
    await requestFullAsset(hiddenPath);
    await requestFullAsset(stalePath);
    expect(convertFileSrcMock).toHaveBeenCalledTimes(3);

    trimImageAssetCache(new Set([visiblePath]), 12, {
      pruneMissing: true,
      pruneMissingPaths: new Set([visiblePath, hiddenPath]),
    });

    await requestFullAsset(visiblePath);
    await requestFullAsset(hiddenPath);
    await requestFullAsset(stalePath);
    expect(convertFileSrcMock).toHaveBeenCalledTimes(4);
  });

  it('caches preview asset URLs and reuses them for repeated reads', async () => {
    const { getPreviewAsset } = await loadCacheModule();
    const path = 'C:/images/preview-a.jpg';

    const first = await getPreviewAsset(path);
    const second = await getPreviewAsset(path);

    expect(first).toBe(second);
    expect(first).toContain('asset://localhost/');
    expect(first).toContain('v=preview-2048-C%3A%2Fimages%2Fpreview-a.jpg-base');
    expect(getPreviewImageMock).toHaveBeenCalledTimes(1);
    expect(getPreviewImageMock).toHaveBeenCalledWith(
      path,
      2048,
      undefined,
      expect.objectContaining({ signal: expect.any(AbortSignal), priority: 'current-preview' })
    );
  });

  it('invalidateImageAsset clears stale preview cache for that path', async () => {
    const { getPreviewAsset, invalidateImageAsset } = await loadCacheModule();
    const path = 'C:/images/preview-invalidate.jpg';

    getPreviewImageMock
      .mockResolvedValueOnce({
        file_path: 'C:/cache/preview-before.jpg',
        cache_key: 'before-edit',
      })
      .mockResolvedValueOnce({
        file_path: 'C:/cache/preview-after.jpg',
        cache_key: 'after-edit-busted',
      });

    const first = await getPreviewAsset(path);
    vi.setSystemTime(new Date('2026-01-01T00:00:05.000Z'));
    const invalidationVersion = Date.now();
    invalidateImageAsset(path);
    const second = await getPreviewAsset(path);

    expect(first).toContain('v=before-edit');
    expect(second).toContain('v=after-edit-busted');
    expect(second).not.toBe(first);
    expect(getPreviewImageMock).toHaveBeenCalledTimes(2);
    expect(getPreviewImageMock).toHaveBeenLastCalledWith(
      path,
      2048,
      invalidationVersion,
      expect.objectContaining({ generationToken: invalidationVersion })
    );
  });

  it('keeps the current preview cached even when the byte budget is exhausted', async () => {
    const { configureImageAssetCache, getPreviewAsset } = await loadCacheModule();
    const path = 'C:/images/current-pressure.jpg';

    configureImageAssetCache({ previewCacheBudgetBytes: 0 });

    await getPreviewAsset(path);
    await getPreviewAsset(path);

    expect(getPreviewImageMock).toHaveBeenCalledTimes(1);
  });

  it('evicts least-recently-used preview assets under byte pressure while protecting keep paths', async () => {
    const { configureImageAssetCache, getPreviewAsset, trimImageAssetCache } =
      await loadCacheModule();
    const paths = Array.from({ length: 3 }, (_, i) => `C:/images/preview-${i}.jpg`);

    const firstUrl = await getPreviewAsset(paths[0]);
    const perEntryBytes = estimatePreviewAssetBytes({
      maxDimension: 2048,
      url: firstUrl,
    });
    configureImageAssetCache({ previewCacheBudgetBytes: perEntryBytes * 2 });

    vi.setSystemTime(new Date('2026-01-01T00:00:01.000Z'));
    await getPreviewAsset(paths[1]);
    vi.setSystemTime(new Date('2026-01-01T00:00:02.000Z'));
    await getPreviewAsset(paths[2]);

    trimImageAssetCache(new Set([paths[1], paths[2]]), 12);

    await getPreviewAsset(paths[1]);
    await getPreviewAsset(paths[2]);
    expect(getPreviewImageMock).toHaveBeenCalledTimes(3);

    await getPreviewAsset(paths[0]);
    expect(getPreviewImageMock).toHaveBeenCalledTimes(4);
  });

  it('uses generated preview dimensions for byte-budget eviction', async () => {
    const { configureImageAssetCache, getPreviewAsset } = await loadCacheModule();
    const pathA = 'C:/images/small-preview-a.jpg';
    const pathB = 'C:/images/small-preview-b.jpg';

    getPreviewImageMock.mockImplementation(async (path: string, maxDimension: number) => ({
      file_path: `C:/cache/small-${path.replace(/[:/]/g, '_')}.jpg`,
      cache_key: `small-${maxDimension}-${path}`,
      width: 640,
      height: 360,
    }));

    const firstUrl = await getPreviewAsset(pathA);
    configureImageAssetCache({
      previewCacheBudgetBytes:
        estimatePreviewAssetBytes({
          maxDimension: 2048,
          url: firstUrl,
          width: 640,
          height: 360,
        }) *
          2 +
        4096,
    });

    await getPreviewAsset(pathB);
    await getPreviewAsset(pathA);

    expect(getPreviewImageMock).toHaveBeenCalledTimes(2);
  });

  it('demotes stale adjacent preview protections when the budget shrinks', async () => {
    const { configureImageAssetCache, getPreviewAsset, trimImageAssetCache } =
      await loadCacheModule();
    const paths = [
      'C:/images/current-preview.jpg',
      'C:/images/old-adjacent-a.jpg',
      'C:/images/old-adjacent-b.jpg',
    ];

    const currentUrl = await getPreviewAsset(paths[0]);
    await getPreviewAsset(paths[1]);
    await getPreviewAsset(paths[2]);

    trimImageAssetCache(new Set(paths), 12);
    configureImageAssetCache({
      previewCacheBudgetBytes: estimatePreviewAssetBytes({
        maxDimension: 2048,
        url: currentUrl,
      }),
    });

    await getPreviewAsset(paths[0]);
    expect(getPreviewImageMock).toHaveBeenCalledTimes(3);

    await getPreviewAsset(paths[1]);
    expect(getPreviewImageMock).toHaveBeenCalledTimes(4);
  });

  it('does not persist full asset cache entry when stale preload guard expires', async () => {
    const { requestFullAsset, preloadFullAsset } = await loadCacheModule();
    const path = 'C:/images/stale-preload-full.jpg';

    let guardCalls = 0;
    const pendingPreload = preloadFullAsset(path, {
      canStore: () => {
        guardCalls += 1;
        return guardCalls === 1;
      },
    });

    await pendingPreload;

    await requestFullAsset(path);
    expect(convertFileSrcMock).toHaveBeenCalledTimes(2);
  });

  it('does not persist preview cache entry when stale preload guard expires', async () => {
    const { getPreviewAsset, preloadPreviewAsset } = await loadCacheModule();
    const path = 'C:/images/stale-preload-preview.jpg';

    let resolvePreview: ((asset: { file_path: string; cache_key: string }) => void) | undefined;
    getPreviewImageMock.mockImplementationOnce(
      () =>
        new Promise<{ file_path: string; cache_key: string }>((resolve) => {
          resolvePreview = resolve;
        })
    );

    let isCurrentGeneration = true;
    const pendingPreload = preloadPreviewAsset(path, 2048, {
      canStore: () => isCurrentGeneration,
    });

    isCurrentGeneration = false;
    resolvePreview?.({
      file_path: 'C:/cache/stale-preload-preview.jpg',
      cache_key: `preview-2048-${path}`,
    });
    await pendingPreload;

    expect(retainDecodedImageMock).not.toHaveBeenCalled();

    await getPreviewAsset(path);
    expect(getPreviewImageMock).toHaveBeenCalledTimes(2);
    expect(retainDecodedImageMock).toHaveBeenCalledTimes(1);
  });

  it('does not retain decoded bitmaps for cold-start background preloads and skips throwaway Image()', async () => {
    const originalImage = globalThis.Image;
    const imageConstructor = vi.fn();
    globalThis.Image = imageConstructor as unknown as typeof Image;

    try {
      const { preloadPreviewAsset, setPreviewRetentionWindow } = await loadCacheModule();
      await preloadPreviewAsset('C:/images/cold-start-preload.jpg');

      expect(retainDecodedImageMock).not.toHaveBeenCalled();
      expect(imageConstructor).not.toHaveBeenCalled();

      const windowedPath = 'C:/images/preload-retained-only.jpg';
      setPreviewRetentionWindow(new Set([windowedPath]));
      await preloadPreviewAsset(windowedPath);

      expect(retainDecodedImageMock).toHaveBeenCalledTimes(1);
      expect(imageConstructor).not.toHaveBeenCalled();
    } finally {
      globalThis.Image = originalImage;
    }
  });

  it('cancels queued preview preload work before preview generation starts', async () => {
    const { preloadPreviewAsset } = await loadCacheModule();

    const firstDeferred = createDeferred<{ file_path: string; cache_key: string }>();
    getPreviewImageMock
      .mockImplementationOnce(() => firstDeferred.promise)
      .mockImplementationOnce(async () => ({
        file_path: 'C:/cache/should-not-run.jpg',
        cache_key: 'should-not-run',
      }));

    const staleAbortController = new AbortController();

    const firstPromise = preloadPreviewAsset('C:/images/active.jpg');
    const stalePromise = preloadPreviewAsset('C:/images/stale.jpg', 2048, {
      signal: staleAbortController.signal,
    });

    expect(getPreviewImageMock).toHaveBeenCalledTimes(1);

    staleAbortController.abort();
    firstDeferred.resolve({
      file_path: 'C:/cache/active.jpg',
      cache_key: 'active',
    });

    await firstPromise;
    await expect(stalePromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(getPreviewImageMock).toHaveBeenCalledTimes(1);
  });

  it('bounds mutation-version history after many invalidations', async () => {
    const { invalidateImageAsset, getImageAssetCacheVersionEntryCountForTests } =
      await loadCacheModule();

    for (let index = 0; index < 2500; index += 1) {
      invalidateImageAsset(`C:/images/folder-${index}/image.jpg`);
    }

    expect(getImageAssetCacheVersionEntryCountForTests()).toBeLessThanOrEqual(2048);
  });

  it('releases off-window retained preview handles during trim while keeping cached URLs', async () => {
    const { getPreviewAsset, trimImageAssetCache } = await loadCacheModule();
    const pathA = 'C:/images/retain-a.jpg';
    const pathB = 'C:/images/retain-b.jpg';

    const urlA = await getPreviewAsset(pathA);
    const urlB = await getPreviewAsset(pathB);
    expect(retainDecodedImageMock).toHaveBeenCalledTimes(2);
    const handleA = retainDecodedImageMock.mock.results[0]?.value;
    const handleB = retainDecodedImageMock.mock.results[1]?.value;

    trimImageAssetCache(new Set([pathA]), 12);

    expect(releaseRetainedDecodedImageMock).toHaveBeenCalledTimes(1);
    expect(releaseRetainedDecodedImageMock).toHaveBeenCalledWith(handleB);
    expect(releaseRetainedDecodedImageMock).not.toHaveBeenCalledWith(handleA);

    // Cached URL for pathB is still returned without re-invoking Rust IPC.
    expect(await getPreviewAsset(pathB)).toBe(urlB);
    expect(await getPreviewAsset(pathA)).toBe(urlA);
    expect(getPreviewImageMock).toHaveBeenCalledTimes(2);
  });

  it('caps retained decoded previews to active plus immediate neighbors while keeping farther URLs cached', async () => {
    const { getPreviewAsset, preloadPreviewAsset, trimImageAssetCache } = await loadCacheModule();
    const paths = [
      'C:/images/cap-0.jpg',
      'C:/images/cap-1.jpg',
      'C:/images/cap-2.jpg',
      'C:/images/cap-3.jpg',
      'C:/images/cap-4.jpg',
    ];

    const urls: string[] = [];
    for (const path of paths) {
      urls.push(await getPreviewAsset(path));
    }

    // Active window lists active + 4 neighbors; only the first 3 keep retained decoded bitmaps.
    trimImageAssetCache(new Set(paths), 12);

    const handle0 = retainDecodedImageMock.mock.results[0]?.value;
    const handle1 = retainDecodedImageMock.mock.results[1]?.value;
    const handle2 = retainDecodedImageMock.mock.results[2]?.value;
    const handle3 = retainDecodedImageMock.mock.results[3]?.value;
    const handle4 = retainDecodedImageMock.mock.results[4]?.value;

    expect(releaseRetainedDecodedImageMock).toHaveBeenCalledWith(handle3);
    expect(releaseRetainedDecodedImageMock).toHaveBeenCalledWith(handle4);
    expect(releaseRetainedDecodedImageMock).not.toHaveBeenCalledWith(handle2);

    // Farther preloaded previews outside the 3-item retained window do not retain detached bitmaps.
    retainDecodedImageMock.mockClear();
    await preloadPreviewAsset('C:/images/cap-5.jpg');
    expect(retainDecodedImageMock).not.toHaveBeenCalled();

    // Cached URLs for farther previews still hit without re-invoking Rust IPC.
    expect(await getPreviewAsset(paths[3])).toBe(urls[3]);
    expect(await getPreviewAsset(paths[4])).toBe(urls[4]);
    expect(getPreviewImageMock).toHaveBeenCalledTimes(6);

    // Unused handles are already released by cap enforcement.
    expect(handle0).toBeDefined();
    expect(handle1).toBeDefined();
  });

  it('trimIdleImageAssetCache evicts non-current previews while preserving the active preview URL', async () => {
    const { getPreviewAsset, trimIdleImageAssetCache } = await loadCacheModule();
    const pathA = 'C:/images/idle-a.jpg';
    const pathB = 'C:/images/idle-b.jpg';
    const pathC = 'C:/images/idle-c.jpg';

    await getPreviewAsset(pathA);
    const urlB = await getPreviewAsset(pathB);
    await getPreviewAsset(pathC);
    const handleA = retainDecodedImageMock.mock.results[0]?.value;
    const handleB = retainDecodedImageMock.mock.results[1]?.value;
    const handleC = retainDecodedImageMock.mock.results[2]?.value;

    trimIdleImageAssetCache(pathB);

    expect(releaseRetainedDecodedImageMock).toHaveBeenCalledTimes(2);
    expect(releaseRetainedDecodedImageMock).toHaveBeenCalledWith(handleA);
    expect(releaseRetainedDecodedImageMock).toHaveBeenCalledWith(handleC);
    expect(releaseRetainedDecodedImageMock).not.toHaveBeenCalledWith(handleB);

    // Active preview still hits cache without IPC.
    expect(await getPreviewAsset(pathB)).toBe(urlB);
    expect(getPreviewImageMock).toHaveBeenCalledTimes(3);

    // Evicted non-active previews re-fetch via IPC when requested again.
    await getPreviewAsset(pathA);
    expect(getPreviewImageMock).toHaveBeenCalledTimes(4);

    // Calling again with null releases and evicts the remaining active preview.
    trimIdleImageAssetCache(null);
    expect(releaseRetainedDecodedImageMock).toHaveBeenCalledWith(handleB);
    await getPreviewAsset(pathB);
    expect(getPreviewImageMock).toHaveBeenCalledTimes(5);
  });

  it('bounds fullImageAssetCache by entry cap and estimated byte budget', async () => {
    const { configureImageAssetCache, requestFullAsset, trimFullImageAssetCache } =
      await loadCacheModule();

    const per40MpBytes = 8000 * 5000 * 4;
    configureImageAssetCache({
      fullAssetCacheBudgetBytes: per40MpBytes + 16_384,
      maxFullAssetEntries: 2,
    });

    await requestFullAsset('C:/images/full-a.jpg', { width: 8000, height: 5000 });
    vi.setSystemTime(new Date('2026-01-01T00:00:01.000Z'));
    await requestFullAsset('C:/images/full-b.jpg', { width: 8000, height: 5000 });
    expect(convertFileSrcMock).toHaveBeenCalledTimes(2);

    // full-a was evicted by the byte budget when full-b arrived; requesting full-b hits cache.
    await requestFullAsset('C:/images/full-b.jpg', { width: 8000, height: 5000 });
    expect(convertFileSrcMock).toHaveBeenCalledTimes(2);
    await requestFullAsset('C:/images/full-a.jpg', { width: 8000, height: 5000 });
    expect(convertFileSrcMock).toHaveBeenCalledTimes(3);

    trimFullImageAssetCache(new Set(), 0);
    await requestFullAsset('C:/images/full-a.jpg', { width: 8000, height: 5000 });
    expect(convertFileSrcMock).toHaveBeenCalledTimes(4);
  });

  it('trimIdleImageAssetCache evicts non-current full assets and all full assets on null', async () => {
    const { requestFullAsset, trimIdleImageAssetCache } = await loadCacheModule();
    const pathA = 'C:/images/idle-full-a.jpg';
    const pathB = 'C:/images/idle-full-b.jpg';

    await requestFullAsset(pathA);
    await requestFullAsset(pathB);
    expect(convertFileSrcMock).toHaveBeenCalledTimes(2);

    trimIdleImageAssetCache(pathB);
    await requestFullAsset(pathB);
    expect(convertFileSrcMock).toHaveBeenCalledTimes(2);

    await requestFullAsset(pathA);
    expect(convertFileSrcMock).toHaveBeenCalledTimes(3);

    trimIdleImageAssetCache(null);
    await requestFullAsset(pathB);
    expect(convertFileSrcMock).toHaveBeenCalledTimes(4);
  });

  it('releases single retained preview handles and clears the retention window on unmount', async () => {
    const { clearPreviewRetentionWindow, getPreviewAsset, releaseRetainedPreviewHandle } =
      await loadCacheModule();

    const pathA = 'C:/images/release-a.jpg';
    const pathB = 'C:/images/release-b.jpg';
    await getPreviewAsset(pathA);
    await getPreviewAsset(pathB);
    const handleA = retainDecodedImageMock.mock.results[0]?.value;
    const handleB = retainDecodedImageMock.mock.results[1]?.value;

    releaseRetainedPreviewHandle(pathA);
    expect(releaseRetainedDecodedImageMock).toHaveBeenCalledTimes(1);
    expect(releaseRetainedDecodedImageMock).toHaveBeenCalledWith(handleA);

    clearPreviewRetentionWindow();
    expect(releaseRetainedDecodedImageMock).toHaveBeenCalledWith(handleB);
  });

  it('assigns strictly monotonic cache-busting versions for same-millisecond invalidations', async () => {
    const { invalidateImageAsset, requestFullAsset } = await loadCacheModule();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);

    try {
      const path = 'C:/images/same-ms.jpg';
      invalidateImageAsset(path);
      const firstUrl = await requestFullAsset(path);

      invalidateImageAsset(path);
      const secondUrl = await requestFullAsset(path);

      expect(firstUrl).not.toBe(secondUrl);
      const firstVersion = Number(new URL(firstUrl).searchParams.get('v'));
      const secondVersion = Number(new URL(secondUrl).searchParams.get('v'));
      expect(secondVersion).toBeGreaterThan(firstVersion);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('invalidates cached full-asset URLs when a new session or rotated image_id is registered', async () => {
    const { registerSession } = await import('./folderSession');
    const { requestFullAsset } = await loadCacheModule();
    const path = 'C:/images/session-bound.jpg';

    let callIndex = 0;
    convertFileSrcMock.mockImplementation(() => `lightframe-media://localhost/call-${++callIndex}`);

    registerSession({
      sessionId: 'session-1',
      folderPath: 'C:/images',
      images: [
        {
          path,
          file_name: 'session-bound.jpg',
          extension: 'jpg',
          size_bytes: 100,
          modified_at: null,
          image_id: 'img-1',
        },
      ],
    });

    const first = await requestFullAsset(path);
    const cached = await requestFullAsset(path);
    expect(cached).toBe(first);
    expect(convertFileSrcMock).toHaveBeenCalledTimes(1);

    // Reopening the same folder with a new session ID must bypass the stale cached URL.
    registerSession({
      sessionId: 'session-2',
      folderPath: 'C:/images',
      images: [
        {
          path,
          file_name: 'session-bound.jpg',
          extension: 'jpg',
          size_bytes: 100,
          modified_at: null,
          image_id: 'img-1',
        },
      ],
    });

    const afterNewSession = await requestFullAsset(path);
    expect(afterNewSession).not.toBe(first);
    expect(convertFileSrcMock).toHaveBeenCalledTimes(2);

    // Rotating image_id within the same session must also bypass the stale cached URL.
    registerSession({
      sessionId: 'session-2',
      folderPath: 'C:/images',
      images: [
        {
          path,
          file_name: 'session-bound.jpg',
          extension: 'jpg',
          size_bytes: 100,
          modified_at: null,
          image_id: 'img-2',
        },
      ],
    });

    const afterRotatedId = await requestFullAsset(path);
    expect(afterRotatedId).not.toBe(afterNewSession);
    expect(convertFileSrcMock).toHaveBeenCalledTimes(3);
  });

  it('retains decoded preview images with crossOrigin="anonymous" before src assignment', async () => {
    const actualRetained = await vi.importActual<{
      retainDecodedImage: (url: string) => HTMLImageElement | undefined;
    }>('./retainedImage');
    const assignmentOrder: string[] = [];
    const OriginalImage = globalThis.Image;
    class TrackingImage {
      private _crossOrigin: string | null = null;
      decoding = '';
      decode = vi.fn().mockResolvedValue(undefined);
      get crossOrigin() {
        return this._crossOrigin;
      }
      set crossOrigin(value: string | null) {
        this._crossOrigin = value;
        assignmentOrder.push(`crossOrigin:${value}`);
      }
      set src(value: string) {
        assignmentOrder.push(`src:${value}`);
      }
      removeAttribute = vi.fn();
      onload = null;
      onerror = null;
    }

    vi.stubGlobal('Image', TrackingImage);
    try {
      const handle = actualRetained.retainDecodedImage(
        'lightframe-media://localhost/generated/previews/test.jpg'
      );
      expect(handle?.crossOrigin).toBe('anonymous');
      expect(assignmentOrder).toEqual([
        'crossOrigin:anonymous',
        'src:lightframe-media://localhost/generated/previews/test.jpg',
      ]);
    } finally {
      vi.stubGlobal('Image', OriginalImage);
    }
  });

  it('sets crossOrigin="anonymous" before src in preloadFullAsset', async () => {
    const { preloadFullAsset } = await loadCacheModule();
    const assignmentOrder: string[] = [];
    const OriginalImage = globalThis.Image;
    class TrackingImage {
      private _crossOrigin: string | null = null;
      get crossOrigin() {
        return this._crossOrigin;
      }
      set crossOrigin(value: string | null) {
        this._crossOrigin = value;
        assignmentOrder.push(`crossOrigin:${value}`);
      }
      set src(value: string) {
        assignmentOrder.push(`src:${value}`);
      }
    }

    convertFileSrcMock.mockReturnValueOnce('lightframe-media://localhost/preload-cors.jpg');
    vi.stubGlobal('Image', TrackingImage);
    try {
      await preloadFullAsset('C:/images/preload-cors.jpg');
      expect(assignmentOrder).toEqual([
        'crossOrigin:anonymous',
        'src:lightframe-media://localhost/preload-cors.jpg',
      ]);
    } finally {
      vi.stubGlobal('Image', OriginalImage);
    }
  });
});
