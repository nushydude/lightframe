import { generatedImageAssetToUrl, getThumbnail, type GeneratedImageAsset } from './tauriCommands';
import { imageWorkScheduler } from './imageWorkScheduler';
import {
  recordThumbnailCacheHit,
  recordThumbnailCacheMiss,
  setThumbnailCacheBudgetBytesTelemetry,
  setThumbnailCacheEstimatedBytesTelemetry,
  setThumbnailCacheEntryCountTelemetry,
} from './performanceTelemetry';
import { estimateThumbnailAssetBytes } from './cacheMemory';
import { getPerformanceModeProfile } from './performanceMode';

const DEFAULT_FALLBACK_THUMBNAIL_SIZE = 160;
type ThumbnailCacheEntry = {
  token: string;
  url?: string;
  estimatedBytes: number;
  lastAccessedAt: number;
  inFlightPromise?: Promise<string>;
  inFlightCancel?: () => void;
  inFlightConsumers?: Set<symbol>;
  inFlightCleanups?: Set<() => void>;
};

type ThumbnailLoadedCallback = (path: string) => void;

type PreloadThumbnailOptions = {
  onLoaded?: ThumbnailLoadedCallback;
  isActive?: () => boolean;
  priority?: 'foreground-thumbnail' | 'visible-thumbnail';
  signal?: AbortSignal;
};

export type ThumbnailRequest = {
  path: string;
  sizeBytes?: number;
  modifiedAt?: string | null;
};

const thumbnailCache = new Map<string, ThumbnailCacheEntry>();
const requestMetadataByPath = new Map<string, ThumbnailRequest>();
const listenersByPath = new Map<string, Map<ThumbnailLoadedCallback, PreloadThumbnailOptions>>();
let latestKeepPaths = new Set<string>();
let latestVisiblePaths = new Set<string>();
const defaultOwner = Symbol('thumbnail-cache');
const consumerPaths = new Map<symbol, { keep: Set<string>; visible: Set<string> }>();

let accessCounter = 0;
let thumbnailCacheBudgetBytes = getPerformanceModeProfile('balanced').thumbnailCacheBudgetBytes;
let thumbnailCacheEstimatedBytes = 0;

function syncThumbnailTelemetry(): void {
  setThumbnailCacheEntryCountTelemetry(thumbnailCache.size);
  setThumbnailCacheEstimatedBytesTelemetry(thumbnailCacheEstimatedBytes);
  setThumbnailCacheBudgetBytesTelemetry(thumbnailCacheBudgetBytes);
}

function touchEntry(entry: ThumbnailCacheEntry): void {
  accessCounter += 1;
  entry.lastAccessedAt = accessCounter;
}

function normalizeLimit(value: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function deleteThumbnailCacheEntry(path: string): void {
  const entry = thumbnailCache.get(path);
  if (!entry) {
    return;
  }

  thumbnailCache.delete(path);
  thumbnailCacheEstimatedBytes -= entry.estimatedBytes;
}

function setThumbnailCacheEntry(path: string, entry: ThumbnailCacheEntry): void {
  deleteThumbnailCacheEntry(path);
  thumbnailCache.set(path, entry);
  thumbnailCacheEstimatedBytes += entry.estimatedBytes;
}

function updateThumbnailEntryAsset(
  entry: ThumbnailCacheEntry,
  url: string,
  width?: number | null,
  height?: number | null
): void {
  thumbnailCacheEstimatedBytes -= entry.estimatedBytes;
  entry.url = url;
  entry.estimatedBytes = estimateThumbnailAssetBytes({
    url,
    width,
    height,
    fallbackSize: DEFAULT_FALLBACK_THUMBNAIL_SIZE,
  });
  thumbnailCacheEstimatedBytes += entry.estimatedBytes;
}

function getOrCreateEntry(path: string, token: string): ThumbnailCacheEntry {
  const existing = thumbnailCache.get(path);
  if (existing && existing.token === token) {
    touchEntry(existing);
    return existing;
  }

  const created: ThumbnailCacheEntry = {
    token,
    estimatedBytes: 0,
    lastAccessedAt: 0,
  };
  touchEntry(created);
  setThumbnailCacheEntry(path, created);
  return created;
}

function normalizeRequest(request: string | ThumbnailRequest): ThumbnailRequest {
  if (typeof request === 'string') {
    return { path: request };
  }
  return request;
}

function normalizeModifiedAt(value: string | null | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized || undefined;
}

function metadataToken(request: ThumbnailRequest): string {
  return `${request.sizeBytes ?? ''}|${normalizeModifiedAt(request.modifiedAt) ?? ''}`;
}

function requestKey(path: string, token: string): string {
  return `thumbnail:${path}::${token}`;
}

function addListener(path: string, options: PreloadThumbnailOptions): void {
  if (!options.onLoaded) return;

  let listeners = listenersByPath.get(path);
  if (!listeners) {
    listeners = new Map<ThumbnailLoadedCallback, PreloadThumbnailOptions>();
    listenersByPath.set(path, listeners);
  }

  listeners.set(options.onLoaded, options);
}

function removeListener(path: string, callback: ThumbnailLoadedCallback): void {
  const listeners = listenersByPath.get(path);
  if (!listeners) return;
  listeners.delete(callback);
  if (listeners.size === 0) {
    listenersByPath.delete(path);
  }
}

function clearListeners(path: string): void {
  listenersByPath.delete(path);
}

function cleanupInFlightEntry(entry: ThumbnailCacheEntry): void {
  if (entry.inFlightCleanups) {
    for (const cleanup of entry.inFlightCleanups) {
      cleanup();
    }
    entry.inFlightCleanups.clear();
    entry.inFlightCleanups = undefined;
  }
  entry.inFlightConsumers = undefined;
  entry.inFlightPromise = undefined;
  entry.inFlightCancel = undefined;
}

function cancelEntryInFlight(path: string, entry: ThumbnailCacheEntry): boolean {
  const cancel = entry.inFlightCancel;
  if (!cancel) {
    return false;
  }
  cleanupInFlightEntry(entry);
  if (!entry.url) {
    deleteThumbnailCacheEntry(path);
    requestMetadataByPath.delete(path);
  }
  cancel();
  return true;
}

function notifyLoaded(path: string): void {
  const listeners = listenersByPath.get(path);
  if (!listeners) return;

  for (const options of listeners.values()) {
    if (options.isActive && !options.isActive()) {
      continue;
    }

    try {
      options.onLoaded?.(path);
    } catch (error) {
      console.error('Thumbnail onLoaded callback failed:', error);
    }
  }

  listenersByPath.delete(path);
}

function clearStaleListeners(keepPaths: Set<string>): void {
  for (const path of listenersByPath.keys()) {
    if (!keepPaths.has(path)) {
      listenersByPath.delete(path);
    }
  }
}

function enforceCacheLimit(): void {
  if (thumbnailCacheEstimatedBytes <= thumbnailCacheBudgetBytes) {
    return;
  }

  const evictable = Array.from(thumbnailCache.entries())
    .filter(([path, entry]) => !latestVisiblePaths.has(path) && !entry.inFlightPromise)
    .sort((a, b) => {
      if (a[1].lastAccessedAt !== b[1].lastAccessedAt) {
        return a[1].lastAccessedAt - b[1].lastAccessedAt;
      }
      return a[0].localeCompare(b[0]);
    });

  for (const [path] of evictable) {
    if (thumbnailCacheEstimatedBytes <= thumbnailCacheBudgetBytes) {
      break;
    }

    deleteThumbnailCacheEntry(path);
    listenersByPath.delete(path);
    requestMetadataByPath.delete(path);
  }

  syncThumbnailTelemetry();
}

function resolveSuccess(
  path: string,
  token: string,
  asset: GeneratedImageAsset,
  promise: Promise<string>
): string {
  const url = generatedImageAssetToUrl(asset);
  const entry = thumbnailCache.get(path);
  let isCurrentToken = false;
  if (entry && entry.token === token && entry.inFlightPromise === promise) {
    isCurrentToken = true;
    updateThumbnailEntryAsset(entry, url, asset.width, asset.height);
    touchEntry(entry);
    cleanupInFlightEntry(entry);
  }

  if (isCurrentToken) {
    notifyLoaded(path);
  }

  enforceCacheLimit();
  syncThumbnailTelemetry();
  return url;
}

function resolveError(
  path: string,
  token: string,
  error: unknown,
  promise: Promise<string>
): never {
  const entry = thumbnailCache.get(path);
  if (entry?.token === token && entry.inFlightPromise === promise) {
    cleanupInFlightEntry(entry);
    if (!entry.url) {
      deleteThumbnailCacheEntry(path);
      requestMetadataByPath.delete(path);
    }
    clearListeners(path);
  }

  enforceCacheLimit();
  syncThumbnailTelemetry();
  throw error;
}

function createAbortError(message: string): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function attachInFlightConsumer(
  path: string,
  entry: ThumbnailCacheEntry,
  options?: { signal?: AbortSignal; onLoaded?: ThumbnailLoadedCallback }
): void {
  const consumerId = Symbol('thumbnail-consumer');
  if (!entry.inFlightConsumers) {
    entry.inFlightConsumers = new Set();
  }
  entry.inFlightConsumers.add(consumerId);

  const signal = options?.signal;
  if (!signal) {
    return;
  }

  if (!entry.inFlightCleanups) {
    entry.inFlightCleanups = new Set();
  }

  const cleanup = () => {
    signal.removeEventListener('abort', onAbort);
  };

  const onAbort = () => {
    entry.inFlightCleanups?.delete(cleanup);
    entry.inFlightConsumers?.delete(consumerId);
    if (options.onLoaded) {
      removeListener(path, options.onLoaded);
    }
    if (entry.inFlightConsumers && entry.inFlightConsumers.size === 0) {
      if (cancelEntryInFlight(path, entry)) {
        syncThumbnailTelemetry();
      }
    }
  };

  entry.inFlightCleanups.add(cleanup);
  signal.addEventListener('abort', onAbort, { once: true });
}

function loadThumbnailWithPriority(
  request: string | ThumbnailRequest,
  priority: 'foreground-thumbnail' | 'visible-thumbnail' = 'visible-thumbnail',
  options?: { skipCacheCheck?: boolean; signal?: AbortSignal; onLoaded?: ThumbnailLoadedCallback }
): Promise<string> {
  const normalized = normalizeRequest(request);
  const { path, sizeBytes, modifiedAt } = normalized;
  const token = metadataToken(normalized);
  const existingMetadata = requestMetadataByPath.get(path);
  if (existingMetadata && metadataToken(existingMetadata) !== token) {
    imageWorkScheduler.cancelQueued((job) => job.key.startsWith(`thumbnail:${path}::`));
    deleteThumbnailCacheEntry(path);
  }

  if (!options?.skipCacheCheck) {
    const cached = getCachedThumbnail(normalized);
    if (cached) {
      return Promise.resolve(cached);
    }
  }

  if (options?.signal?.aborted) {
    return Promise.reject(createAbortError('Thumbnail work aborted before scheduling.'));
  }

  recordThumbnailCacheMiss();
  const entry = getOrCreateEntry(path, token);
  if (entry.inFlightPromise) {
    imageWorkScheduler.promote(requestKey(path, token), priority);
    attachInFlightConsumer(path, entry, options);
    return entry.inFlightPromise;
  }

  requestMetadataByPath.set(path, { path, sizeBytes, modifiedAt });
  const scheduled = imageWorkScheduler.schedule({
    key: requestKey(path, token),
    sourcePath: path,
    priority,
    generationToken: token,
    run: async (context) => {
      const { signal } = context;
      if (signal.aborted) {
        throw createAbortError('Thumbnail work aborted before execution.');
      }

      const latestRequest = requestMetadataByPath.get(path);
      if (!latestRequest || metadataToken(latestRequest) !== token) {
        throw createAbortError('Thumbnail request became stale before execution.');
      }

      const asset = await getThumbnail(path, sizeBytes, modifiedAt ?? undefined, context);
      if (signal.aborted) {
        throw createAbortError('Thumbnail work aborted after execution.');
      }

      return asset;
    },
  });
  entry.inFlightCancel = scheduled.cancel;
  const inFlightPromise: Promise<string> = scheduled.promise
    .then((asset) => resolveSuccess(path, token, asset, inFlightPromise))
    .catch((error) => resolveError(path, token, error, inFlightPromise));
  entry.inFlightPromise = inFlightPromise;
  attachInFlightConsumer(path, entry, options);

  syncThumbnailTelemetry();
  return entry.inFlightPromise;
}

export function getCachedThumbnail(request: string | ThumbnailRequest): string | undefined {
  const normalized = normalizeRequest(request);
  const { path } = normalized;
  const existingMetadata = requestMetadataByPath.get(path);
  if (existingMetadata && metadataToken(existingMetadata) !== metadataToken(normalized)) {
    deleteThumbnailCacheEntry(path);
    requestMetadataByPath.set(path, normalized);
  }

  const entry = thumbnailCache.get(path);
  if (!entry?.url || entry.token !== metadataToken(normalized)) {
    return undefined;
  }

  touchEntry(entry);
  recordThumbnailCacheHit();
  syncThumbnailTelemetry();
  return entry.url;
}

// Direct loader is part of the cache test seam.
// fallow-ignore-next-line unused-export -- direct cache loader test seam
export function loadThumbnail(request: string | ThumbnailRequest): Promise<string> {
  return loadThumbnailWithPriority(request, 'visible-thumbnail');
}

export function invalidateThumbnail(path: string): void {
  const existing = thumbnailCache.get(path);
  if (existing) {
    cancelEntryInFlight(path, existing);
  }
  imageWorkScheduler.cancelQueued(
    (job) => job.sourcePath === path && job.key.startsWith(`thumbnail:${path}::`)
  );
  deleteThumbnailCacheEntry(path);
  requestMetadataByPath.delete(path);
  listenersByPath.delete(path);
  syncThumbnailTelemetry();
}

export function preloadThumbnails(
  requests: Array<string | ThumbnailRequest>,
  options: PreloadThumbnailOptions = {}
): void {
  if (options.signal?.aborted || (options.isActive && !options.isActive())) {
    return;
  }

  const uniqueRequests = new Map<string, ThumbnailRequest>();
  requests.forEach((request) => {
    const normalized = normalizeRequest(request);
    uniqueRequests.set(normalized.path, normalized);
  });

  uniqueRequests.forEach((request, path) => {
    if (options.signal?.aborted || (options.isActive && !options.isActive())) {
      return;
    }

    if (getCachedThumbnail(request)) {
      return;
    }

    if (options.onLoaded) {
      addListener(path, options);
    }

    void loadThumbnailWithPriority(request, options.priority ?? 'visible-thumbnail', {
      skipCacheCheck: true,
      signal: options.signal,
      onLoaded: options.onLoaded,
    }).catch(() => {
      // Ignore preload failures and let future attempts retry.
    });
  });
}

function cancelOutOfScopeInFlightThumbnails(keepPaths: Set<string>): boolean {
  // A frontend-running request may still be queued in the native executor. Cancel
  // its consumer too; the scheduler retains physical accounting until run settles.
  let cancelledAny = false;
  for (const [path, entry] of Array.from(thumbnailCache.entries())) {
    if (!keepPaths.has(path) && cancelEntryInFlight(path, entry)) {
      cancelledAny = true;
    }
  }
  return cancelledAny;
}

export function evictThumbnailsExcept(
  keepPaths: Set<string>,
  cacheBudgetBytesOverride?: number,
  visiblePaths: Set<string> = keepPaths,
  owner: symbol = defaultOwner
): void {
  if (typeof cacheBudgetBytesOverride === 'number') {
    thumbnailCacheBudgetBytes = normalizeLimit(cacheBudgetBytesOverride, thumbnailCacheBudgetBytes);
  }

  if (keepPaths.size === 0) consumerPaths.delete(owner);
  else consumerPaths.set(owner, { keep: new Set(keepPaths), visible: new Set(visiblePaths) });
  latestKeepPaths = new Set();
  latestVisiblePaths = new Set();
  for (const consumer of consumerPaths.values()) {
    for (const path of consumer.keep) latestKeepPaths.add(path);
    for (const path of consumer.visible) latestVisiblePaths.add(path);
  }
  clearStaleListeners(latestKeepPaths);
  const cancelledAny = cancelOutOfScopeInFlightThumbnails(latestKeepPaths);
  imageWorkScheduler.cancelQueued(
    (job) =>
      (job.priority === 'visible-thumbnail' || job.priority === 'foreground-thumbnail') &&
      job.key.startsWith('thumbnail:') &&
      !latestKeepPaths.has(job.sourcePath)
  );
  enforceCacheLimit();
  if (cancelledAny) {
    syncThumbnailTelemetry();
  }
}

export function pruneThumbnailsNotIn(keepPaths: Iterable<string>): void {
  const keepSet = keepPaths instanceof Set ? keepPaths : new Set(keepPaths);
  let prunedAny = false;
  for (const [path, entry] of Array.from(thumbnailCache.entries())) {
    if (!keepSet.has(path)) {
      if (entry.inFlightCancel) {
        const cancel = entry.inFlightCancel;
        entry.inFlightPromise = undefined;
        entry.inFlightCancel = undefined;
        cancel();
      }
      deleteThumbnailCacheEntry(path);
      listenersByPath.delete(path);
      requestMetadataByPath.delete(path);
      prunedAny = true;
    }
  }
  for (const path of Array.from(requestMetadataByPath.keys())) {
    if (!keepSet.has(path)) {
      requestMetadataByPath.delete(path);
    }
  }
  for (const path of Array.from(listenersByPath.keys())) {
    if (!keepSet.has(path)) {
      listenersByPath.delete(path);
    }
  }
  imageWorkScheduler.cancelQueued(
    (job) =>
      (job.priority === 'visible-thumbnail' || job.priority === 'foreground-thumbnail') &&
      job.key.startsWith('thumbnail:') &&
      !keepSet.has(job.sourcePath)
  );
  if (prunedAny) {
    syncThumbnailTelemetry();
  }
}

export function trimIdleThumbnailCache(): void {
  let evictedAny = false;
  for (const [path, entry] of Array.from(thumbnailCache.entries())) {
    if (!latestVisiblePaths.has(path) && !entry.inFlightPromise) {
      deleteThumbnailCacheEntry(path);
      listenersByPath.delete(path);
      requestMetadataByPath.delete(path);
      evictedAny = true;
    }
  }
  if (evictedAny) {
    syncThumbnailTelemetry();
  }
}

export function configureThumbnailCache(options: { cacheBudgetBytes?: number }): void {
  thumbnailCacheBudgetBytes = normalizeLimit(
    options.cacheBudgetBytes ?? thumbnailCacheBudgetBytes,
    thumbnailCacheBudgetBytes
  );
  enforceCacheLimit();
  syncThumbnailTelemetry();
}

// Reset hook is intentionally test-only.
// fallow-ignore-next-line unused-export -- test-only cache reset seam
export function clearThumbnailCacheForTests(): void {
  imageWorkScheduler.resetForTests();
  thumbnailCache.clear();
  consumerPaths.clear();
  thumbnailCacheEstimatedBytes = 0;
  listenersByPath.clear();
  requestMetadataByPath.clear();
  latestKeepPaths = new Set();
  latestVisiblePaths = new Set();
  accessCounter = 0;
  thumbnailCacheBudgetBytes = getPerformanceModeProfile('balanced').thumbnailCacheBudgetBytes;
  syncThumbnailTelemetry();
}
