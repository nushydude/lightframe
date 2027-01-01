import { beforeEach, describe, expect, it, vi } from 'vitest';
import { estimateThumbnailAssetBytes } from './cacheMemory';
import type { MediaWorkContext } from './nativeMedia';

const getThumbnailMock = vi.fn<
  (
    path: string,
    sizeBytes?: number,
    modifiedAt?: string,
    context?: MediaWorkContext
  ) => Promise<{
    file_path: string;
    cache_key: string;
  }>
>();

vi.mock('./tauriCommands', () => ({
  generatedImageAssetToUrl: (asset: { file_path: string; cache_key: string }) =>
    `asset://localhost/${asset.file_path}?v=${encodeURIComponent(asset.cache_key)}`,
  getThumbnail: getThumbnailMock,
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

async function loadThumbnailCacheModule() {
  return import('./thumbnailCache');
}

describe('thumbnailCache', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
  });

  it('returns cached thumbnails without re-requesting from Tauri', async () => {
    const { clearThumbnailCacheForTests, getCachedThumbnail, loadThumbnail } =
      await loadThumbnailCacheModule();

    getThumbnailMock.mockResolvedValueOnce({
      file_path: 'C:/cache/a.jpg',
      cache_key: 'AAA',
    });

    const first = await loadThumbnail('C:/images/a.jpg');
    const cached = getCachedThumbnail('C:/images/a.jpg');
    const second = await loadThumbnail('C:/images/a.jpg');

    expect(first).toBe('asset://localhost/C:/cache/a.jpg?v=AAA');
    expect(cached).toBe('asset://localhost/C:/cache/a.jpg?v=AAA');
    expect(second).toBe('asset://localhost/C:/cache/a.jpg?v=AAA');
    expect(getThumbnailMock).toHaveBeenCalledTimes(1);

    clearThumbnailCacheForTests();
  });

  it('treats known fallback assets as cacheable thumbnail results', async () => {
    const { clearThumbnailCacheForTests, getCachedThumbnail, loadThumbnail } =
      await loadThumbnailCacheModule();

    const request = { path: 'C:/images/unsupported.heic', sizeBytes: 128, modifiedAt: '42' };
    getThumbnailMock.mockResolvedValueOnce({
      file_path: 'C:/cache/fallback.svg',
      cache_key: 'FALLBACK',
    });

    const first = await loadThumbnail(request);
    const cached = getCachedThumbnail(request);
    const second = await loadThumbnail(request);

    expect(first).toBe('asset://localhost/C:/cache/fallback.svg?v=FALLBACK');
    expect(cached).toBe('asset://localhost/C:/cache/fallback.svg?v=FALLBACK');
    expect(second).toBe('asset://localhost/C:/cache/fallback.svg?v=FALLBACK');
    expect(getThumbnailMock).toHaveBeenCalledTimes(1);
    expect(getThumbnailMock).toHaveBeenCalledWith(
      'C:/images/unsupported.heic',
      128,
      '42',
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );

    clearThumbnailCacheForTests();
  });

  it('reuses cached thumbnails for identical structured requests', async () => {
    const { clearThumbnailCacheForTests, loadThumbnail } = await loadThumbnailCacheModule();
    getThumbnailMock.mockResolvedValueOnce({
      file_path: 'C:/cache/structured.jpg',
      cache_key: 'STRUCTURED',
    });

    const request = { path: 'C:/images/structured.jpg', sizeBytes: 300, modifiedAt: '10' };
    const first = await loadThumbnail(request);
    const second = await loadThumbnail(request);

    expect(first).toBe('asset://localhost/C:/cache/structured.jpg?v=STRUCTURED');
    expect(second).toBe('asset://localhost/C:/cache/structured.jpg?v=STRUCTURED');
    expect(getThumbnailMock).toHaveBeenCalledTimes(1);
    expect(getThumbnailMock).toHaveBeenCalledWith(
      'C:/images/structured.jpg',
      300,
      '10',
      expect.objectContaining({ signal: expect.any(AbortSignal) })
    );

    clearThumbnailCacheForTests();
  });

  it('drops stale path entries when metadata changes for the same image path', async () => {
    const { clearThumbnailCacheForTests, getCachedThumbnail, loadThumbnail } =
      await loadThumbnailCacheModule();

    getThumbnailMock
      .mockResolvedValueOnce({ file_path: 'C:/cache/old.jpg', cache_key: 'OLD' })
      .mockResolvedValueOnce({ file_path: 'C:/cache/new.jpg', cache_key: 'NEW' });

    await loadThumbnail({ path: 'C:/images/a.jpg', sizeBytes: 100, modifiedAt: '1' });

    expect(getCachedThumbnail({ path: 'C:/images/a.jpg', sizeBytes: 100, modifiedAt: '1' })).toBe(
      'asset://localhost/C:/cache/old.jpg?v=OLD'
    );

    expect(
      getCachedThumbnail({ path: 'C:/images/a.jpg', sizeBytes: 100, modifiedAt: '2' })
    ).toBeUndefined();

    const refreshed = await loadThumbnail({
      path: 'C:/images/a.jpg',
      sizeBytes: 100,
      modifiedAt: '2',
    });

    expect(refreshed).toBe('asset://localhost/C:/cache/new.jpg?v=NEW');
    expect(getThumbnailMock).toHaveBeenNthCalledWith(
      1,
      'C:/images/a.jpg',
      100,
      '1',
      expect.any(Object)
    );
    expect(getThumbnailMock).toHaveBeenNthCalledWith(
      2,
      'C:/images/a.jpg',
      100,
      '2',
      expect.any(Object)
    );

    clearThumbnailCacheForTests();
  });

  it('distinguishes sub-second metadata tokens for same-size images', async () => {
    const { clearThumbnailCacheForTests, getCachedThumbnail, loadThumbnail } =
      await loadThumbnailCacheModule();
    const firstRequest = {
      path: 'C:/images/rapid-edit.jpg',
      sizeBytes: 100,
      modifiedAt: '1700000000123456789',
    };
    const secondRequest = {
      ...firstRequest,
      modifiedAt: '1700000000123456790',
    };

    getThumbnailMock
      .mockResolvedValueOnce({ file_path: 'C:/cache/old.jpg', cache_key: 'OLD' })
      .mockResolvedValueOnce({ file_path: 'C:/cache/new.jpg', cache_key: 'NEW' });

    await loadThumbnail(firstRequest);
    expect(getCachedThumbnail(secondRequest)).toBeUndefined();
    await loadThumbnail(secondRequest);

    expect(getThumbnailMock).toHaveBeenNthCalledWith(
      2,
      secondRequest.path,
      secondRequest.sizeBytes,
      secondRequest.modifiedAt,
      expect.any(Object)
    );
    clearThumbnailCacheForTests();
  });

  it('ignores stale in-flight completions when metadata changes mid-flight', async () => {
    const { clearThumbnailCacheForTests, getCachedThumbnail, loadThumbnail } =
      await loadThumbnailCacheModule();
    const deferredA = createDeferred<{ file_path: string; cache_key: string }>();
    const deferredB = createDeferred<{ file_path: string; cache_key: string }>();

    getThumbnailMock
      .mockImplementationOnce(() => deferredA.promise)
      .mockImplementationOnce(() => deferredB.promise);

    const requestA = { path: 'C:/images/race.jpg', sizeBytes: 100, modifiedAt: '1' };
    const requestB = { path: 'C:/images/race.jpg', sizeBytes: 100, modifiedAt: '2' };

    const promiseA = loadThumbnail(requestA);
    const promiseB = loadThumbnail(requestB);

    expect(promiseA).not.toBe(promiseB);
    expect(getThumbnailMock).toHaveBeenCalledTimes(2);

    deferredA.resolve({ file_path: 'C:/cache/old.jpg', cache_key: 'OLD' });
    await expect(promiseA).resolves.toBe('asset://localhost/C:/cache/old.jpg?v=OLD');
    expect(getCachedThumbnail(requestB)).toBeUndefined();

    deferredB.resolve({ file_path: 'C:/cache/new.jpg', cache_key: 'NEW' });
    await expect(promiseB).resolves.toBe('asset://localhost/C:/cache/new.jpg?v=NEW');
    expect(getCachedThumbnail(requestB)).toBe('asset://localhost/C:/cache/new.jpg?v=NEW');

    clearThumbnailCacheForTests();
  });

  it('deduplicates in-flight thumbnail requests for the same path', async () => {
    const { clearThumbnailCacheForTests, loadThumbnail } = await loadThumbnailCacheModule();
    const deferred = createDeferred<{ file_path: string; cache_key: string }>();
    getThumbnailMock.mockImplementationOnce(() => deferred.promise);

    const firstPromise = loadThumbnail('C:/images/in-flight.jpg');
    const secondPromise = loadThumbnail('C:/images/in-flight.jpg');

    expect(firstPromise).toBe(secondPromise);
    expect(getThumbnailMock).toHaveBeenCalledTimes(1);

    deferred.resolve({ file_path: 'C:/cache/inflight.jpg', cache_key: 'INFLIGHT' });
    await expect(firstPromise).resolves.toBe('asset://localhost/C:/cache/inflight.jpg?v=INFLIGHT');
    await expect(secondPromise).resolves.toBe('asset://localhost/C:/cache/inflight.jpg?v=INFLIGHT');

    clearThumbnailCacheForTests();
  });

  it('keeps visible thumbnails cached even when the byte budget is exhausted', async () => {
    const {
      clearThumbnailCacheForTests,
      configureThumbnailCache,
      evictThumbnailsExcept,
      loadThumbnail,
    } = await loadThumbnailCacheModule();

    getThumbnailMock.mockResolvedValueOnce({
      file_path: 'C:/cache/current.jpg',
      cache_key: 'CURRENT',
    });

    evictThumbnailsExcept(new Set(['C:/images/current.jpg']));
    configureThumbnailCache({ cacheBudgetBytes: 0 });

    await loadThumbnail('C:/images/current.jpg');
    await loadThumbnail('C:/images/current.jpg');

    expect(getThumbnailMock).toHaveBeenCalledTimes(1);

    clearThumbnailCacheForTests();
  });

  it('evicts least-recently-used thumbnails deterministically while keeping pinned paths', async () => {
    const {
      clearThumbnailCacheForTests,
      configureThumbnailCache,
      evictThumbnailsExcept,
      getCachedThumbnail,
      loadThumbnail,
    } = await loadThumbnailCacheModule();

    getThumbnailMock
      .mockResolvedValueOnce({ file_path: 'C:/cache/a.jpg', cache_key: 'A' })
      .mockResolvedValueOnce({ file_path: 'C:/cache/b.jpg', cache_key: 'B' })
      .mockResolvedValueOnce({ file_path: 'C:/cache/c.jpg', cache_key: 'C' });

    await loadThumbnail('C:/images/a.jpg');
    await loadThumbnail('C:/images/b.jpg');
    await loadThumbnail('C:/images/c.jpg');

    // Refresh A so B becomes the oldest evictable entry.
    expect(getCachedThumbnail('C:/images/a.jpg')).toBe('asset://localhost/C:/cache/a.jpg?v=A');

    evictThumbnailsExcept(new Set(['C:/images/a.jpg']));
    configureThumbnailCache({
      cacheBudgetBytes:
        estimateThumbnailAssetBytes({
          url: 'asset://localhost/C:/cache/a.jpg?v=A',
        }) * 2,
    });

    expect(getCachedThumbnail('C:/images/a.jpg')).toBe('asset://localhost/C:/cache/a.jpg?v=A');
    expect(getCachedThumbnail('C:/images/b.jpg')).toBeUndefined();
    expect(getCachedThumbnail('C:/images/c.jpg')).toBe('asset://localhost/C:/cache/c.jpg?v=C');

    clearThumbnailCacheForTests();
  });

  it('notifies preload listeners once and skips inactive callbacks', async () => {
    const { clearThumbnailCacheForTests, loadThumbnail, preloadThumbnails } =
      await loadThumbnailCacheModule();

    const deferredByPath = new Map<
      string,
      ReturnType<typeof createDeferred<{ file_path: string; cache_key: string }>>
    >();
    getThumbnailMock.mockImplementation((path: string) => {
      let deferred = deferredByPath.get(path);
      if (!deferred) {
        deferred = createDeferred<{ file_path: string; cache_key: string }>();
        deferredByPath.set(path, deferred);
      }
      return deferred.promise;
    });

    const onLoaded = vi.fn();
    preloadThumbnails(['C:/images/visible.jpg'], {
      onLoaded,
      isActive: () => true,
    });
    preloadThumbnails(['C:/images/visible.jpg'], {
      onLoaded,
      isActive: () => true,
    });

    const visiblePromise = loadThumbnail('C:/images/visible.jpg');
    deferredByPath
      .get('C:/images/visible.jpg')
      ?.resolve({ file_path: 'C:/cache/visible.jpg', cache_key: 'VISIBLE' });
    await visiblePromise;

    expect(getThumbnailMock).toHaveBeenCalledTimes(1);
    expect(onLoaded).toHaveBeenCalledTimes(1);
    expect(onLoaded).toHaveBeenCalledWith('C:/images/visible.jpg');

    const onUnmountedLoaded = vi.fn();
    let isMounted = true;
    preloadThumbnails(['C:/images/unmounted.jpg'], {
      onLoaded: onUnmountedLoaded,
      isActive: () => isMounted,
    });

    const unmountedPromise = loadThumbnail('C:/images/unmounted.jpg');
    isMounted = false;
    deferredByPath
      .get('C:/images/unmounted.jpg')
      ?.resolve({ file_path: 'C:/cache/unmounted.jpg', cache_key: 'UNMOUNTED' });
    await unmountedPromise;

    expect(onUnmountedLoaded).not.toHaveBeenCalled();

    clearThumbnailCacheForTests();
  });

  it('keeps only retained results after out-of-range in-flight work settles', async () => {
    const {
      clearThumbnailCacheForTests,
      configureThumbnailCache,
      evictThumbnailsExcept,
      getCachedThumbnail,
      loadThumbnail,
      preloadThumbnails,
    } = await loadThumbnailCacheModule();

    const deferredByPath = new Map<
      string,
      ReturnType<typeof createDeferred<{ file_path: string; cache_key: string }>>
    >();
    getThumbnailMock.mockImplementation((path: string) => {
      let deferred = deferredByPath.get(path);
      if (!deferred) {
        deferred = createDeferred<{ file_path: string; cache_key: string }>();
        deferredByPath.set(path, deferred);
      }
      return deferred.promise;
    });

    const droppedListener = vi.fn();
    const keptListener = vi.fn();
    const paths = ['C:/images/a.jpg', 'C:/images/b.jpg', 'C:/images/c.jpg', 'C:/images/d.jpg'];

    preloadThumbnails(paths);
    preloadThumbnails(['C:/images/b.jpg'], {
      onLoaded: droppedListener,
      isActive: () => true,
    });
    preloadThumbnails(['C:/images/c.jpg'], {
      onLoaded: keptListener,
      isActive: () => true,
    });
    const inFlight = paths.map((path) => loadThumbnail(path).catch(() => undefined));

    evictThumbnailsExcept(new Set(['C:/images/c.jpg']));
    configureThumbnailCache({
      cacheBudgetBytes:
        estimateThumbnailAssetBytes({
          url: 'asset://localhost/C:/cache/a.jpg?v=A',
        }) * 2,
    });

    deferredByPath.get('C:/images/a.jpg')?.resolve({ file_path: 'C:/cache/a.jpg', cache_key: 'A' });
    deferredByPath.get('C:/images/b.jpg')?.resolve({ file_path: 'C:/cache/b.jpg', cache_key: 'B' });
    deferredByPath.get('C:/images/c.jpg')?.resolve({ file_path: 'C:/cache/c.jpg', cache_key: 'C' });
    deferredByPath.get('C:/images/d.jpg')?.resolve({ file_path: 'C:/cache/d.jpg', cache_key: 'D' });

    await Promise.all(inFlight);

    expect(getCachedThumbnail('C:/images/a.jpg')).toBeUndefined();
    expect(getCachedThumbnail('C:/images/b.jpg')).toBeUndefined();
    expect(getCachedThumbnail('C:/images/c.jpg')).toBe('asset://localhost/C:/cache/c.jpg?v=C');
    expect(getCachedThumbnail('C:/images/d.jpg')).toBeUndefined();
    expect(droppedListener).not.toHaveBeenCalled();
    expect(keptListener).toHaveBeenCalledTimes(1);

    clearThumbnailCacheForTests();
  });

  it('re-schedules a cancelled thumbnail immediately when scrolled back into range', async () => {
    const {
      clearThumbnailCacheForTests,
      evictThumbnailsExcept,
      getCachedThumbnail,
      preloadThumbnails,
    } = await loadThumbnailCacheModule();

    const firstDeferred = createDeferred<{ file_path: string; cache_key: string }>();
    const secondDeferred = createDeferred<{ file_path: string; cache_key: string }>();
    let callCount = 0;
    getThumbnailMock.mockImplementation(() => {
      callCount += 1;
      return callCount === 1 ? firstDeferred.promise : secondDeferred.promise;
    });

    const path = 'C:/images/reenter.jpg';
    const onReloaded = vi.fn();

    preloadThumbnails([path]);
    evictThumbnailsExcept(new Set());
    preloadThumbnails([path], { onLoaded: onReloaded, isActive: () => true });

    firstDeferred.reject(new Error('cancelled'));
    secondDeferred.resolve({ file_path: 'C:/cache/reenter.jpg', cache_key: 'REENTER' });

    await vi.waitFor(() => {
      expect(getCachedThumbnail(path)).toBe('asset://localhost/C:/cache/reenter.jpg?v=REENTER');
      expect(onReloaded).toHaveBeenCalledWith(path);
    });

    clearThumbnailCacheForTests();
  });

  it('cancels queued stale thumbnails before invoking Tauri thumbnail generation', async () => {
    const { clearThumbnailCacheForTests, evictThumbnailsExcept, loadThumbnail } =
      await loadThumbnailCacheModule();

    const deferredByPath = new Map<
      string,
      ReturnType<typeof createDeferred<{ file_path: string; cache_key: string }>>
    >();
    getThumbnailMock.mockImplementation((path: string) => {
      let deferred = deferredByPath.get(path);
      if (!deferred) {
        deferred = createDeferred<{ file_path: string; cache_key: string }>();
        deferredByPath.set(path, deferred);
      }
      return deferred.promise;
    });

    const activePaths = ['C:/images/a.jpg', 'C:/images/b.jpg', 'C:/images/c.jpg'];
    const stalePath = 'C:/images/stale.jpg';

    const activePromises = activePaths.map((path) => loadThumbnail(path));
    const stalePromise = loadThumbnail(stalePath);

    expect(getThumbnailMock).toHaveBeenCalledTimes(3);
    expect(getThumbnailMock).not.toHaveBeenCalledWith(
      stalePath,
      undefined,
      undefined,
      expect.any(Object)
    );

    evictThumbnailsExcept(new Set(activePaths));

    await expect(stalePromise).rejects.toMatchObject({ name: 'AbortError' });
    expect(getThumbnailMock).toHaveBeenCalledTimes(3);

    activePaths.forEach((path, index) => {
      deferredByPath
        .get(path)
        ?.resolve({ file_path: `C:/cache/${index}.jpg`, cache_key: String(index) });
    });

    await Promise.all(activePromises);

    clearThumbnailCacheForTests();
  });

  it('cancels native-queued thumbnails on rapid scroll while retaining visible consumers and physical accounting', async () => {
    const {
      clearThumbnailCacheForTests,
      evictThumbnailsExcept,
      getCachedThumbnail,
      loadThumbnail,
    } = await loadThumbnailCacheModule();
    const { imageWorkScheduler } = await import('./imageWorkScheduler');

    const deferredByPath = new Map<
      string,
      ReturnType<typeof createDeferred<{ file_path: string; cache_key: string }>>
    >();
    const contexts = new Map<string, MediaWorkContext>();
    const nativeQueue: string[] = [];
    const nativeRunning = new Set<string>();
    const nativeStarts: string[] = [];
    const pumpNative = () => {
      while (nativeRunning.size < 2 && nativeQueue.length > 0) {
        const path = nativeQueue.shift()!;
        nativeRunning.add(path);
        nativeStarts.push(path);
      }
    };
    getThumbnailMock.mockImplementation((path, _size, _modified, context = {}) => {
      const deferred = createDeferred<{ file_path: string; cache_key: string }>();
      deferredByPath.set(path, deferred);
      contexts.set(path, context);
      nativeQueue.push(path);
      context.signal?.addEventListener(
        'abort',
        () => {
          const index = nativeQueue.indexOf(path);
          if (index >= 0) {
            nativeQueue.splice(index, 1);
            deferred.reject(
              Object.assign(new Error('Native queued work canceled'), { name: 'AbortError' })
            );
          }
          // An uninterruptible running codec settles only when explicitly released below.
        },
        { once: true }
      );
      pumpNative();
      return deferred.promise;
    });
    const retained = 'C:/images/retained.jpg';
    const staleRunning = 'C:/images/stale-running.jpg';
    const staleQueued = 'C:/images/stale-native-queued.jpg';
    const fresh = 'C:/images/fresh.jpg';
    const retainedPromise = loadThumbnail(retained);
    const stalePromises = [staleRunning, staleQueued].map((path) =>
      loadThumbnail(path).catch(() => undefined)
    );
    const freshPromise = loadThumbnail(fresh);
    expect(nativeStarts).toEqual([retained, staleRunning]);
    expect(nativeQueue).toEqual([staleQueued]);
    expect(imageWorkScheduler.getSnapshot().inFlight).toBe(3);

    evictThumbnailsExcept(new Set([retained, fresh]));
    expect(contexts.get(staleRunning)?.signal?.aborted).toBe(true);
    expect(contexts.get(staleQueued)?.signal?.aborted).toBe(true);
    expect(contexts.get(retained)?.signal?.aborted).toBe(false);
    expect(imageWorkScheduler.getSnapshot().inFlight).toBe(3);
    await vi.waitFor(() => expect(nativeQueue).toEqual([fresh]));
    expect(contexts.get(fresh)?.signal?.aborted).toBe(false);
    expect(nativeStarts).not.toContain(staleQueued);

    const finishNative = (path: string) => {
      nativeRunning.delete(path);
      deferredByPath.get(path)!.resolve({ file_path: `cache:${path}`, cache_key: path });
      pumpNative();
    };
    finishNative(staleRunning);
    expect(nativeStarts).toEqual([retained, staleRunning, fresh]);
    finishNative(fresh);
    finishNative(retained);
    await Promise.all([retainedPromise, freshPromise, ...stalePromises]);
    expect(getCachedThumbnail(fresh)).toBeDefined();
    expect(getCachedThumbnail(staleRunning)).toBeUndefined();
    expect(getCachedThumbnail(staleQueued)).toBeUndefined();
    clearThumbnailCacheForTests();
  });

  it('keeps visible consumers while evicting warm speculative grid entries under Low Memory pressure', async () => {
    const {
      clearThumbnailCacheForTests,
      configureThumbnailCache,
      evictThumbnailsExcept,
      getCachedThumbnail,
      loadThumbnail,
    } = await loadThumbnailCacheModule();
    clearThumbnailCacheForTests();
    configureThumbnailCache({ cacheBudgetBytes: 128 * 1024 * 1024 });
    getThumbnailMock.mockImplementation(async (path) => ({ file_path: path, cache_key: path }));
    const paths = Array.from({ length: 484 }, (_, index) => 'C:/images/' + index + '.jpg');
    await Promise.all(paths.map((path) => loadThumbnail(path)));
    const gridOwner = Symbol('grid');
    const stripOwner = Symbol('strip');
    const visible = new Set(paths.slice(0, 120));
    evictThumbnailsExcept(new Set(paths), undefined, visible, gridOwner);
    evictThumbnailsExcept(new Set([paths[483]]), undefined, new Set([paths[483]]), stripOwner);
    configureThumbnailCache({ cacheBudgetBytes: 32 * 1024 * 1024 });
    expect(paths.slice(0, 120).every((path) => getCachedThumbnail(path))).toBe(true);
    expect(getCachedThumbnail(paths[483])).toBeDefined();
    const retained = paths.filter((path) => getCachedThumbnail(path));
    expect(retained.length).toBeLessThan(484);
    expect(
      retained.reduce(
        (total, path) =>
          total +
          estimateThumbnailAssetBytes({ url: getCachedThumbnail(path)!, fallbackSize: 160 }),
        0
      )
    ).toBeLessThanOrEqual(32 * 1024 * 1024);
    evictThumbnailsExcept(new Set(), 0, new Set(), gridOwner);
    expect(getCachedThumbnail(paths[483])).toBeDefined();
    expect(getCachedThumbnail(paths[0])).toBeUndefined();
    evictThumbnailsExcept(new Set(), undefined, new Set(), stripOwner);
    expect(getCachedThumbnail(paths[483])).toBeUndefined();
    clearThumbnailCacheForTests();
  });

  it('promotes queued overscan into a free foreground slot without adding a consumer', async () => {
    const {
      clearThumbnailCacheForTests,
      evictThumbnailsExcept,
      loadThumbnail,
      preloadThumbnails,
      getCachedThumbnail,
    } = await loadThumbnailCacheModule();
    const { imageWorkScheduler } = await import('./imageWorkScheduler');
    clearThumbnailCacheForTests();
    imageWorkScheduler.configure({
      maxConcurrent: 3,
      maxVisibleConcurrent: 1,
      maxForegroundConcurrent: 1,
    });
    const blocker = 'C:/images/blocker.jpg';
    const target = 'C:/images/target.jpg';
    const speculativeOwner = Symbol('overscan');
    const visibleOwner = Symbol('visible');
    const work = new Map<
      string,
      ReturnType<typeof createDeferred<{ file_path: string; cache_key: string }>>
    >();
    const signals = new Map<string, AbortSignal>();
    getThumbnailMock.mockImplementation((path, _size, _modified, context) => {
      const deferred = createDeferred<{ file_path: string; cache_key: string }>();
      work.set(path, deferred);
      signals.set(path, context!.signal!);
      return deferred.promise;
    });
    evictThumbnailsExcept(
      new Set([blocker, target]),
      undefined,
      new Set([blocker]),
      speculativeOwner
    );
    const blocked = loadThumbnail(blocker).catch(() => undefined);
    let speculativeActive = true;
    const speculativeLoaded = vi.fn();
    const visibleLoaded = vi.fn();
    preloadThumbnails([target], {
      onLoaded: speculativeLoaded,
      isActive: () => speculativeActive,
      priority: 'visible-thumbnail',
    });
    expect(getThumbnailMock).toHaveBeenCalledTimes(1);
    expect(imageWorkScheduler.getSnapshot().queueDepth).toBe(1);
    evictThumbnailsExcept(new Set([target]), undefined, new Set([target]), visibleOwner);
    preloadThumbnails([target], { onLoaded: visibleLoaded, priority: 'foreground-thumbnail' });
    expect(getThumbnailMock).toHaveBeenCalledTimes(2);
    expect(imageWorkScheduler.getSnapshot().queueDepth).toBe(0);
    expect(signals.get(target)?.aborted).toBe(false);
    speculativeActive = false;
    evictThumbnailsExcept(new Set(), undefined, new Set(), speculativeOwner);
    expect(signals.get(target)?.aborted).toBe(false);
    work.get(target)!.resolve({ file_path: target, cache_key: 'target' });
    work.get(blocker)!.resolve({ file_path: blocker, cache_key: 'blocker' });
    await blocked;
    await vi.waitFor(() => expect(getCachedThumbnail(target)).toBeDefined());
    expect(visibleLoaded).toHaveBeenCalledTimes(1);
    expect(speculativeLoaded).not.toHaveBeenCalled();
    expect(getThumbnailMock.mock.calls.filter(([path]) => path === target)).toHaveLength(1);
    expect(imageWorkScheduler.getSnapshot()).toMatchObject({ queueDepth: 0, inFlight: 0 });
    clearThumbnailCacheForTests();
  });

  it('trimIdleThumbnailCache evicts non-visible cached thumbnails while preserving visible ones', async () => {
    const {
      clearThumbnailCacheForTests,
      evictThumbnailsExcept,
      getCachedThumbnail,
      loadThumbnail,
      trimIdleThumbnailCache,
    } = await loadThumbnailCacheModule();
    clearThumbnailCacheForTests();

    getThumbnailMock
      .mockResolvedValueOnce({ file_path: 'C:/cache/vis.jpg', cache_key: 'VIS' })
      .mockResolvedValueOnce({ file_path: 'C:/cache/off.jpg', cache_key: 'OFF' });

    const visUrl = await loadThumbnail('C:/images/vis.jpg');
    await loadThumbnail('C:/images/off.jpg');

    evictThumbnailsExcept(
      new Set(['C:/images/vis.jpg', 'C:/images/off.jpg']),
      undefined,
      new Set(['C:/images/vis.jpg'])
    );

    trimIdleThumbnailCache();

    expect(getCachedThumbnail('C:/images/vis.jpg')).toBe(visUrl);
    expect(getCachedThumbnail('C:/images/off.jpg')).toBeUndefined();

    // When no thumbnails are visible, idle trim evicts the remaining cached entries.
    evictThumbnailsExcept(new Set(), undefined, new Set());
    trimIdleThumbnailCache();
    expect(getCachedThumbnail('C:/images/vis.jpg')).toBeUndefined();

    clearThumbnailCacheForTests();
  });

  it('pruneThumbnailsNotIn evicts prior-folder entries immediately', async () => {
    const { clearThumbnailCacheForTests, getCachedThumbnail, loadThumbnail, pruneThumbnailsNotIn } =
      await loadThumbnailCacheModule();
    clearThumbnailCacheForTests();

    getThumbnailMock
      .mockResolvedValueOnce({ file_path: 'C:/cache/old.jpg', cache_key: 'OLD' })
      .mockResolvedValueOnce({ file_path: 'C:/cache/keep.jpg', cache_key: 'KEEP' });

    await loadThumbnail('C:/folder-a/old.jpg');
    const keepUrl = await loadThumbnail('C:/folder-b/keep.jpg');

    pruneThumbnailsNotIn(['C:/folder-b/keep.jpg']);

    expect(getCachedThumbnail('C:/folder-a/old.jpg')).toBeUndefined();
    expect(getCachedThumbnail('C:/folder-b/keep.jpg')).toBe(keepUrl);

    clearThumbnailCacheForTests();
  });

  it('does not double-count cache hits in preloadThumbnails and respects abort/inactive cancellation', async () => {
    const { clearThumbnailCacheForTests, loadThumbnail, preloadThumbnails } =
      await loadThumbnailCacheModule();
    const {
      getPerformanceTelemetrySnapshot,
      resetPerformanceTelemetryForTests,
      setPerformanceTelemetryEnabled,
    } = await import('./performanceTelemetry');

    clearThumbnailCacheForTests();
    resetPerformanceTelemetryForTests();
    setPerformanceTelemetryEnabled(true);

    getThumbnailMock.mockResolvedValueOnce({ file_path: 'C:/cache/hit.jpg', cache_key: 'HIT' });
    await loadThumbnail('C:/images/hit.jpg');

    const hitsBefore = getPerformanceTelemetrySnapshot().caches.thumbnail.hits;
    const onLoaded = vi.fn();
    preloadThumbnails(['C:/images/hit.jpg'], { onLoaded, isActive: () => true });
    const hitsAfter = getPerformanceTelemetrySnapshot().caches.thumbnail.hits;

    expect(hitsAfter - hitsBefore).toBe(1);
    expect(onLoaded).not.toHaveBeenCalled();

    // Inactive caller must not schedule new thumbnail work.
    preloadThumbnails(['C:/images/inactive.jpg'], { isActive: () => false });
    expect(getThumbnailMock).toHaveBeenCalledTimes(1);

    // Aborted signal must cancel queued preload work before invoking Tauri.
    const controller = new AbortController();
    controller.abort();
    preloadThumbnails(['C:/images/aborted.jpg'], { signal: controller.signal });
    expect(getThumbnailMock).toHaveBeenCalledTimes(1);

    setPerformanceTelemetryEnabled(false);
    clearThumbnailCacheForTests();
  });

  it('keeps shared in-flight thumbnail alive for Caller B when Caller A aborts its signal', async () => {
    const { clearThumbnailCacheForTests, getCachedThumbnail, loadThumbnail, preloadThumbnails } =
      await loadThumbnailCacheModule();
    clearThumbnailCacheForTests();

    const deferred = createDeferred<{ file_path: string; cache_key: string }>();
    getThumbnailMock.mockImplementationOnce(() => deferred.promise);

    const path = 'C:/images/shared-abort.jpg';
    const c1 = new AbortController();
    const c2 = new AbortController();
    const cb1 = vi.fn();
    const cb2 = vi.fn();

    preloadThumbnails([path], { signal: c1.signal, onLoaded: cb1 });
    preloadThumbnails([path], { signal: c2.signal, onLoaded: cb2 });
    const directPromise = loadThumbnail(path);

    c1.abort();

    deferred.resolve({ file_path: 'C:/cache/shared.jpg', cache_key: 'SHARED' });
    await expect(directPromise).resolves.toBe('asset://localhost/C:/cache/shared.jpg?v=SHARED');
    expect(getCachedThumbnail(path)).toBe('asset://localhost/C:/cache/shared.jpg?v=SHARED');
    expect(cb1).not.toHaveBeenCalled();
    expect(cb2).toHaveBeenCalledTimes(1);
    expect(cb2).toHaveBeenCalledWith(path);

    clearThumbnailCacheForTests();
  });

  it('schedules a fresh load when a second preload synchronously follows aborting the first', async () => {
    const { clearThumbnailCacheForTests, getCachedThumbnail, preloadThumbnails } =
      await loadThumbnailCacheModule();
    clearThumbnailCacheForTests();

    const firstDeferred = createDeferred<{ file_path: string; cache_key: string }>();
    const secondDeferred = createDeferred<{ file_path: string; cache_key: string }>();
    let calls = 0;
    getThumbnailMock.mockImplementation(() => {
      calls += 1;
      return calls === 1 ? firstDeferred.promise : secondDeferred.promise;
    });

    const path = 'C:/images/sync-reschedule.jpg';
    const c1 = new AbortController();
    const c2 = new AbortController();
    const cb1 = vi.fn();
    const cb2 = vi.fn();

    preloadThumbnails([path], { signal: c1.signal, onLoaded: cb1 });
    c1.abort();
    preloadThumbnails([path], { signal: c2.signal, onLoaded: cb2 });

    expect(getThumbnailMock).toHaveBeenCalledTimes(2);

    firstDeferred.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
    secondDeferred.resolve({ file_path: 'C:/cache/fresh.jpg', cache_key: 'FRESH' });

    await vi.waitFor(() => {
      expect(getCachedThumbnail(path)).toBe('asset://localhost/C:/cache/fresh.jpg?v=FRESH');
      expect(cb2).toHaveBeenCalledTimes(1);
      expect(cb2).toHaveBeenCalledWith(path);
    });
    expect(cb1).not.toHaveBeenCalled();

    clearThumbnailCacheForTests();
  });
});
