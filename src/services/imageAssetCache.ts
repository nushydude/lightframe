import { invalidateImageMetadata } from './imageMetadataCache';
import { imageMetadataIdentity } from './folderSession';
import {
  convertFileSrc,
  generatedImageAssetToUrl,
  getPreviewImage,
  type GeneratedImageAsset,
} from './tauriCommands';
import {
  IMAGE_WORK_PRIORITY,
  imageWorkScheduler,
  type ImageWorkPriority,
} from './imageWorkScheduler';
import {
  measurePerformanceSpan,
  recordFullAssetCacheHit,
  recordFullAssetCacheMiss,
  recordPreviewAssetCacheHit,
  recordPreviewAssetCacheMiss,
  setFullAssetCacheEntryCountTelemetry,
  setPreviewAssetCacheBudgetBytesTelemetry,
  setPreviewAssetCacheEstimatedBytesTelemetry,
  setPreviewAssetCacheEntryCountTelemetry,
} from './performanceTelemetry';
import { estimateFullAssetBytes, estimatePreviewAssetBytes } from './cacheMemory';
import { getPerformanceModeProfile } from './performanceMode';
import {
  releaseRetainedDecodedImage,
  retainDecodedImage,
  type RetainedImageHandle,
} from './retainedImage';

type ImageAssetEntry = {
  url: string;
  version: number;
  sessionIdentity?: string;
  estimatedBytes: number;
  lastUsedAt: number;
};

type PreviewAssetEntry = {
  url: string;
  version: number;
  maxDimension: number;
  estimatedBytes: number;
  lastUsedAt: number;
  retainedImage?: RetainedImageHandle;
};

type CacheStoreGuard = () => boolean;

type CacheReadOptions = {
  canStore?: CacheStoreGuard;
  signal?: AbortSignal;
  width?: number | null;
  height?: number | null;
};

type ScheduledCacheReadOptions = CacheReadOptions & {
  priority?: ImageWorkPriority;
};

type CacheTrimOptions = {
  pruneMissing?: boolean;
  pruneMissingPaths?: Set<string>;
  cancelOutsidePaths?: Set<string>;
};

const fullImageAssetCache = new Map<string, ImageAssetEntry>();
const previewImageAssetCache = new Map<string, PreviewAssetEntry>();
const pendingInvalidations = new Map<string, number>();
const latestMutationVersions = new Map<string, number>();
const activeMutationVersionRefs = new Map<string, number>();
const MAX_MUTATION_VERSION_ENTRIES = 2048;
const DEFAULT_PREVIEW_MAX_DIMENSION = 2048;
const BALANCED_PROFILE = getPerformanceModeProfile('balanced');
let maxRetainedPreviewImages = BALANCED_PROFILE.maxRetainedPreviewImages;
let maxFullAssetEntries = BALANCED_PROFILE.maxFullAssetEntries;
let fullAssetCacheBudgetBytes = BALANCED_PROFILE.fullAssetCacheBudgetBytes;
let fullImageAssetCacheEstimatedBytes = 0;
let previewCacheBudgetBytes = BALANCED_PROFILE.previewCacheBudgetBytes;
let previewImageAssetCacheEstimatedBytes = 0;
let latestProtectedPreviewPaths = new Set<string>();
let latestRetainedPreviewPaths = new Set<string>();
let latestPrimaryProtectedPreviewPath: string | null = null;
let lastMutationVersion = 0;

function nextMutationVersion(): number {
  const now = Date.now();
  lastMutationVersion = now > lastMutationVersion ? now : lastMutationVersion + 1;
  return lastMutationVersion;
}

function syncImageAssetTelemetry(): void {
  setFullAssetCacheEntryCountTelemetry(fullImageAssetCache.size);
  setPreviewAssetCacheEntryCountTelemetry(previewImageAssetCache.size);
  setPreviewAssetCacheEstimatedBytesTelemetry(previewImageAssetCacheEstimatedBytes);
  setPreviewAssetCacheBudgetBytesTelemetry(previewCacheBudgetBytes);
}

function applyVersionToUrl(url: string, version: number): string {
  if (version <= 0) {
    return removeVersionFromUrl(url);
  }

  return updateUrlSearchParams(url, (params) => params.set('v', String(version)));
}

function removeVersionFromUrl(url: string): string {
  return updateUrlSearchParams(url, (params) => params.delete('v'));
}

function updateUrlSearchParams(url: string, update: (params: URLSearchParams) => void): string {
  try {
    const parsed = new URL(url);
    update(parsed.searchParams);
    return parsed.toString();
  } catch {
    const hashIndex = url.indexOf('#');
    const hash = hashIndex >= 0 ? url.slice(hashIndex) : '';
    const base = hashIndex >= 0 ? url.slice(0, hashIndex) : url;
    const [pathPart, queryPart = ''] = base.split('?', 2);
    const params = new URLSearchParams(queryPart);
    update(params);
    const query = params.toString();
    return `${pathPart}${query ? `?${query}` : ''}${hash}`;
  }
}

function createCacheEntry(
  path: string,
  version: number,
  sessionIdentity: string | undefined,
  dimensions?: { width?: number | null; height?: number | null }
): ImageAssetEntry {
  const baseUrl = convertFileSrc(path);
  const url = applyVersionToUrl(baseUrl, version);
  return {
    url,
    version,
    sessionIdentity,
    estimatedBytes: estimateFullAssetBytes({
      url,
      width: dimensions?.width,
      height: dimensions?.height,
    }),
    lastUsedAt: Date.now(),
  };
}

function currentVersion(path: string): number {
  return Math.max(pendingInvalidations.get(path) ?? 0, latestMutationVersions.get(path) ?? 0);
}

function mutationRefKey(path: string, version: number): string {
  return `${path}\u0000${version}`;
}

function retainMutationVersion(path: string, version: number): void {
  const key = mutationRefKey(path, version);
  activeMutationVersionRefs.set(key, (activeMutationVersionRefs.get(key) ?? 0) + 1);
}

function releaseMutationVersion(path: string, version: number): void {
  const key = mutationRefKey(path, version);
  const count = activeMutationVersionRefs.get(key) ?? 0;
  if (count <= 1) activeMutationVersionRefs.delete(key);
  else activeMutationVersionRefs.set(key, count - 1);
}

function pruneMutationVersionHistory(): void {
  if (latestMutationVersions.size <= MAX_MUTATION_VERSION_ENTRIES) return;
  const activePaths = new Set<string>();
  for (const key of activeMutationVersionRefs.keys()) {
    const separatorIndex = key.indexOf('\u0000');
    activePaths.add(separatorIndex >= 0 ? key.slice(0, separatorIndex) : key);
  }
  const candidates = Array.from(latestMutationVersions.entries())
    .filter(([path]) => {
      return (
        !activePaths.has(path) &&
        !fullImageAssetCache.has(path) &&
        !previewImageAssetCache.has(path)
      );
    })
    .sort(([, left], [, right]) => left - right);
  for (const [path] of candidates) {
    if (latestMutationVersions.size <= MAX_MUTATION_VERSION_ENTRIES) break;
    latestMutationVersions.delete(path);
    pendingInvalidations.delete(path);
  }
}

// Test-only cardinality inspector for the bounded stale-result history.
// fallow-ignore-next-line unused-export -- deterministic cache retention tests
export function getImageAssetCacheVersionEntryCountForTests(): number {
  return latestMutationVersions.size;
}

function getLeastRecentlyUsedEntries<T extends { lastUsedAt: number }>(
  cache: Map<string, T>,
  keepPaths: Set<string>
): Array<[string, T]> {
  return Array.from(cache.entries())
    .filter(([path]) => !keepPaths.has(path))
    .sort((a, b) => {
      if (a[1].lastUsedAt !== b[1].lastUsedAt) {
        return a[1].lastUsedAt - b[1].lastUsedAt;
      }
      return a[0].localeCompare(b[0]);
    });
}

function deleteFullAssetEntry(path: string): void {
  const entry = fullImageAssetCache.get(path);
  if (!entry) {
    return;
  }

  fullImageAssetCache.delete(path);
  fullImageAssetCacheEstimatedBytes = Math.max(
    0,
    fullImageAssetCacheEstimatedBytes - entry.estimatedBytes
  );
}

function setFullAssetEntry(path: string, entry: ImageAssetEntry): void {
  deleteFullAssetEntry(path);
  fullImageAssetCache.set(path, entry);
  fullImageAssetCacheEstimatedBytes += entry.estimatedBytes;
}

function maybePruneFullAssetEntries(keepPaths: Set<string>): void {
  for (const path of Array.from(fullImageAssetCache.keys())) {
    if (!keepPaths.has(path)) {
      deleteFullAssetEntry(path);
    }
  }
}

function trimFullAssetCacheEntries(keepPaths: Set<string>, maxEntries: number): void {
  const effectiveMaxEntries = Number.isFinite(maxEntries)
    ? Math.max(0, Math.floor(maxEntries))
    : maxFullAssetEntries;

  if (
    fullImageAssetCache.size > effectiveMaxEntries ||
    fullImageAssetCacheEstimatedBytes > fullAssetCacheBudgetBytes
  ) {
    for (const [path] of getLeastRecentlyUsedEntries(fullImageAssetCache, keepPaths)) {
      if (
        fullImageAssetCache.size <= effectiveMaxEntries &&
        fullImageAssetCacheEstimatedBytes <= fullAssetCacheBudgetBytes
      ) {
        break;
      }
      deleteFullAssetEntry(path);
    }
  }

  if (fullImageAssetCacheEstimatedBytes <= fullAssetCacheBudgetBytes) {
    return;
  }

  const primaryKeepPath = firstSetValue(keepPaths);
  const protectedSet = primaryKeepPath ? new Set([primaryKeepPath]) : new Set<string>();
  for (const [path] of getLeastRecentlyUsedEntries(fullImageAssetCache, protectedSet)) {
    if (fullImageAssetCacheEstimatedBytes <= fullAssetCacheBudgetBytes) {
      break;
    }
    deleteFullAssetEntry(path);
  }
}

function normalizePositiveCount(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) {
    return fallback;
  }

  return Math.max(1, Math.floor(value));
}

function normalizeBudgetBytes(value: number, fallback: number): number {
  if (!Number.isFinite(value)) {
    return fallback;
  }

  return Math.max(0, Math.floor(value));
}

function shouldStore(options?: CacheReadOptions): boolean {
  return options?.canStore?.() ?? true;
}

function releasePreviewAssetEntry(entry: PreviewAssetEntry): void {
  if (!entry.retainedImage) {
    return;
  }
  releaseRetainedDecodedImage(entry.retainedImage);
  entry.retainedImage = undefined;
}

function retainPreviewAssetEntry(entry: PreviewAssetEntry): void {
  entry.retainedImage = retainDecodedImage(entry.url);
}

function selectRetainedPreviewPaths(paths: Iterable<string>): Set<string> {
  const selected = new Set<string>();
  for (const path of paths) {
    if (selected.size >= maxRetainedPreviewImages) {
      break;
    }
    selected.add(path);
  }
  return selected;
}

function shouldRetainPreview(path: string, priority: ImageWorkPriority): boolean {
  if (priority === IMAGE_WORK_PRIORITY.currentPreview) {
    return true;
  }
  if (latestRetainedPreviewPaths.size === 0) {
    return false;
  }
  return latestRetainedPreviewPaths.has(path);
}

function enforceRetainedPreviewCap(preferredPaths: Set<string>, releaseAllWhenEmpty = false): void {
  const retainedEntries: Array<[string, PreviewAssetEntry]> = [];
  for (const [path, entry] of previewImageAssetCache.entries()) {
    if (!entry.retainedImage) {
      continue;
    }
    if ((releaseAllWhenEmpty || preferredPaths.size > 0) && !preferredPaths.has(path)) {
      releasePreviewAssetEntry(entry);
      continue;
    }
    retainedEntries.push([path, entry]);
  }

  if (retainedEntries.length <= maxRetainedPreviewImages) {
    return;
  }

  retainedEntries.sort((a, b) => {
    if (a[1].lastUsedAt !== b[1].lastUsedAt) {
      return a[1].lastUsedAt - b[1].lastUsedAt;
    }
    return a[0].localeCompare(b[0]);
  });

  let remaining = retainedEntries.length;
  for (const [, entry] of retainedEntries) {
    if (remaining <= maxRetainedPreviewImages) {
      break;
    }
    releasePreviewAssetEntry(entry);
    remaining -= 1;
  }
}

function deletePreviewAssetEntry(path: string): void {
  const entry = previewImageAssetCache.get(path);
  if (!entry) {
    return;
  }

  previewImageAssetCache.delete(path);
  previewImageAssetCacheEstimatedBytes -= entry.estimatedBytes;
  releasePreviewAssetEntry(entry);
}

function setPreviewAssetEntry(path: string, entry: PreviewAssetEntry): void {
  deletePreviewAssetEntry(path);
  previewImageAssetCache.set(path, entry);
  previewImageAssetCacheEstimatedBytes += entry.estimatedBytes;
}

function prunePreviewAssetEntries(keepPaths: Set<string>): void {
  for (const path of previewImageAssetCache.keys()) {
    if (!keepPaths.has(path)) {
      deletePreviewAssetEntry(path);
    }
  }
}

function firstSetValue(values: Set<string>): string | null {
  const first = values.values().next();
  return first.done ? null : first.value;
}

function createAbortError(message: string): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function buildFullAssetEntry(
  path: string,
  sessionIdentity: string | undefined,
  options?: CacheReadOptions
): ImageAssetEntry {
  const startVersion = currentVersion(path);
  const entry = createCacheEntry(path, startVersion, sessionIdentity, options);
  const resolvedVersion = Math.max(startVersion, currentVersion(path));

  if (resolvedVersion !== entry.version) {
    entry.version = resolvedVersion;
    entry.url = applyVersionToUrl(entry.url, resolvedVersion);
    entry.estimatedBytes = estimateFullAssetBytes({
      url: entry.url,
      width: options?.width,
      height: options?.height,
    });
  }

  return entry;
}

function createPreviewAssetEntry(
  asset: GeneratedImageAsset,
  version: number,
  maxDimension: number
): PreviewAssetEntry {
  const url = generatedImageAssetToUrl(asset);
  return {
    url,
    version,
    maxDimension,
    estimatedBytes: estimatePreviewAssetBytes({
      maxDimension,
      url,
      width: asset.width,
      height: asset.height,
    }),
    lastUsedAt: Date.now(),
  };
}

function fullAssetWorkKey(
  path: string,
  version: number,
  sessionIdentity: string | undefined
): string {
  return `full::${path}::${version}::${sessionIdentity ?? ''}`;
}

function previewAssetWorkKey(path: string, maxDimension: number, version: number): string {
  return `preview::${path}::${maxDimension}::${version}`;
}

function workScope(priority: ImageWorkPriority): 'interactive' | 'background' {
  return priority === IMAGE_WORK_PRIORITY.currentPreview ||
    priority === IMAGE_WORK_PRIORITY.currentFull
    ? 'interactive'
    : 'background';
}

function scopedFullAssetWorkKey(
  path: string,
  version: number,
  sessionIdentity: string | undefined,
  priority: ImageWorkPriority
): string {
  return `${fullAssetWorkKey(path, version, sessionIdentity)}::${workScope(priority)}`;
}

function scopedPreviewAssetWorkKey(
  path: string,
  maxDimension: number,
  version: number,
  priority: ImageWorkPriority
): string {
  return `${previewAssetWorkKey(path, maxDimension, version)}::${workScope(priority)}`;
}

function storeFullAsset(path: string, entry: ImageAssetEntry, options?: CacheReadOptions): string {
  if (!shouldStore(options) || imageMetadataIdentity(path) !== entry.sessionIdentity) {
    syncImageAssetTelemetry();
    return entry.url;
  }

  const current = fullImageAssetCache.get(path);
  if (
    current &&
    current.sessionIdentity === entry.sessionIdentity &&
    current.version >= entry.version
  ) {
    current.lastUsedAt = Date.now();
    recordFullAssetCacheHit();
    syncImageAssetTelemetry();
    return current.url;
  }

  setFullAssetEntry(path, entry);
  if (entry.version > 0) {
    latestMutationVersions.set(path, entry.version);
  }

  if (pendingInvalidations.get(path) === entry.version) {
    pendingInvalidations.delete(path);
  }

  trimFullAssetCacheEntries(new Set([path]), maxFullAssetEntries);
  syncImageAssetTelemetry();
  return entry.url;
}

function storePreviewAsset(
  path: string,
  entry: PreviewAssetEntry,
  priority: ImageWorkPriority,
  options?: CacheReadOptions
): string {
  if (!shouldStore(options)) {
    releasePreviewAssetEntry(entry);
    syncImageAssetTelemetry();
    return entry.url;
  }

  const current = previewImageAssetCache.get(path);
  if (current && current.version >= entry.version && current.maxDimension === entry.maxDimension) {
    releasePreviewAssetEntry(entry);
    current.lastUsedAt = Date.now();
    recordPreviewAssetCacheHit();
    syncImageAssetTelemetry();
    return current.url;
  }

  if (shouldRetainPreview(path, priority)) {
    retainPreviewAssetEntry(entry);
  }
  setPreviewAssetEntry(path, entry);
  if (entry.version > 0) {
    latestMutationVersions.set(path, entry.version);
  }
  if (pendingInvalidations.get(path) === entry.version) {
    pendingInvalidations.delete(path);
  }

  const protectedPaths = new Set(latestProtectedPreviewPaths);
  protectedPaths.add(path);
  enforcePreviewBudget(protectedPaths);
  const retainedPreferred =
    priority === IMAGE_WORK_PRIORITY.currentPreview && latestRetainedPreviewPaths.size > 0
      ? selectRetainedPreviewPaths([path, ...latestRetainedPreviewPaths])
      : latestRetainedPreviewPaths;
  enforceRetainedPreviewCap(retainedPreferred);
  syncImageAssetTelemetry();
  return entry.url;
}

function enforcePreviewBudget(keepPaths: Set<string>): void {
  if (previewImageAssetCacheEstimatedBytes <= previewCacheBudgetBytes) {
    return;
  }

  for (const [path] of getLeastRecentlyUsedEntries(previewImageAssetCache, keepPaths)) {
    if (previewImageAssetCacheEstimatedBytes <= previewCacheBudgetBytes) {
      break;
    }

    deletePreviewAssetEntry(path);
  }
}

export function configureImageAssetCache(options: {
  previewCacheBudgetBytes?: number;
  fullAssetCacheBudgetBytes?: number;
  maxFullAssetEntries?: number;
  maxRetainedPreviewImages?: number;
}): void {
  const previousBudgetBytes = previewCacheBudgetBytes;
  previewCacheBudgetBytes = normalizeBudgetBytes(
    options.previewCacheBudgetBytes ?? previewCacheBudgetBytes,
    previewCacheBudgetBytes
  );
  fullAssetCacheBudgetBytes = normalizeBudgetBytes(
    options.fullAssetCacheBudgetBytes ?? fullAssetCacheBudgetBytes,
    fullAssetCacheBudgetBytes
  );
  maxFullAssetEntries = normalizePositiveCount(options.maxFullAssetEntries, maxFullAssetEntries);
  maxRetainedPreviewImages = normalizePositiveCount(
    options.maxRetainedPreviewImages,
    maxRetainedPreviewImages
  );

  const protectedPaths =
    previewCacheBudgetBytes < previousBudgetBytes
      ? new Set(latestPrimaryProtectedPreviewPath ? [latestPrimaryProtectedPreviewPath] : [])
      : latestProtectedPreviewPaths;
  latestProtectedPreviewPaths = new Set(protectedPaths);
  latestRetainedPreviewPaths = selectRetainedPreviewPaths(protectedPaths);
  enforcePreviewBudget(protectedPaths);
  enforceRetainedPreviewCap(latestRetainedPreviewPaths);
  trimFullAssetCacheEntries(protectedPaths, maxFullAssetEntries);
  syncImageAssetTelemetry();
}

async function loadFullAssetWithPriority(
  path: string,
  priority: ImageWorkPriority,
  options?: CacheReadOptions
): Promise<string> {
  const version = currentVersion(path);
  const sessionIdentity = imageMetadataIdentity(path);
  const cached = fullImageAssetCache.get(path);
  if (cached && cached.version === version && cached.sessionIdentity === sessionIdentity) {
    cached.lastUsedAt = Date.now();
    recordFullAssetCacheHit();
    syncImageAssetTelemetry();
    return cached.url;
  }

  retainMutationVersion(path, version);
  return imageWorkScheduler
    .schedule({
      key: scopedFullAssetWorkKey(path, version, sessionIdentity, priority),
      priority,
      sourcePath: path,
      generationToken: version,
      signal: options?.signal,
      run: ({ signal }) => {
        if (signal.aborted) {
          throw createAbortError('Full asset work aborted before execution.');
        }

        recordFullAssetCacheMiss();
        const entry = buildFullAssetEntry(path, sessionIdentity, options);

        if (signal.aborted) {
          throw createAbortError('Full asset work aborted after execution.');
        }

        return storeFullAsset(path, entry, options);
      },
    })
    .promise.finally(() => {
      releaseMutationVersion(path, version);
      pruneMutationVersionHistory();
    });
}

async function loadPreviewAssetWithPriority(
  path: string,
  maxDimension: number,
  priority: ImageWorkPriority,
  options?: CacheReadOptions
): Promise<string> {
  const version = currentVersion(path);
  const existing = previewImageAssetCache.get(path);
  if (existing && existing.version === version && existing.maxDimension === maxDimension) {
    existing.lastUsedAt = Date.now();
    recordPreviewAssetCacheHit();
    syncImageAssetTelemetry();
    return existing.url;
  }

  retainMutationVersion(path, version);
  return imageWorkScheduler
    .schedule({
      key: scopedPreviewAssetWorkKey(path, maxDimension, version, priority),
      priority,
      sourcePath: path,
      generationToken: version,
      signal: options?.signal,
      run: async (context) => {
        const { signal } = context;
        if (signal.aborted) {
          throw createAbortError('Preview work aborted before execution.');
        }

        recordPreviewAssetCacheMiss();
        const initialVersion = currentVersion(path);
        const initialBust = initialVersion > 0 ? initialVersion : undefined;
        let entry = createPreviewAssetEntry(
          await measurePerformanceSpan('previewGeneration', () =>
            getPreviewImage(path, maxDimension, initialBust, context)
          ),
          initialVersion,
          maxDimension
        );

        const resolvedVersion = Math.max(initialVersion, currentVersion(path));
        if (resolvedVersion !== entry.version) {
          releasePreviewAssetEntry(entry);
          const resolvedBust = resolvedVersion > 0 ? resolvedVersion : undefined;
          entry = createPreviewAssetEntry(
            await measurePerformanceSpan('previewGeneration', () =>
              getPreviewImage(path, maxDimension, resolvedBust, {
                ...context,
                generationToken: resolvedVersion,
              })
            ),
            resolvedVersion,
            maxDimension
          );
        }

        if (signal.aborted) {
          releasePreviewAssetEntry(entry);
          throw createAbortError('Preview work aborted after execution.');
        }

        return storePreviewAsset(path, entry, priority, options);
      },
    })
    .promise.finally(() => {
      releaseMutationVersion(path, version);
      pruneMutationVersionHistory();
    });
}

export function requestFullAsset(path: string, options?: CacheReadOptions): Promise<string> {
  return loadFullAssetWithPriority(path, IMAGE_WORK_PRIORITY.currentFull, options);
}

export async function getPreviewAsset(
  path: string,
  maxDimension = DEFAULT_PREVIEW_MAX_DIMENSION,
  options?: CacheReadOptions
): Promise<string> {
  return loadPreviewAssetWithPriority(
    path,
    maxDimension,
    IMAGE_WORK_PRIORITY.currentPreview,
    options
  );
}

// Direct loader is retained for cancellation and cache regression coverage.
export async function preloadFullAsset(
  path: string,
  options?: ScheduledCacheReadOptions
): Promise<void> {
  if (!shouldStore(options)) {
    return;
  }

  const url = await loadFullAssetWithPriority(
    path,
    options?.priority ?? IMAGE_WORK_PRIORITY.backgroundPreload,
    options
  );
  if (!shouldStore(options)) {
    return;
  }

  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.src = url;
}

export async function preloadPreviewAsset(
  path: string,
  maxDimension = DEFAULT_PREVIEW_MAX_DIMENSION,
  options?: ScheduledCacheReadOptions
): Promise<void> {
  if (!shouldStore(options)) {
    return;
  }

  await loadPreviewAssetWithPriority(
    path,
    maxDimension,
    options?.priority ?? IMAGE_WORK_PRIORITY.backgroundPreload,
    options
  );
}

export function invalidateImageAsset(path: string): void {
  invalidateImageMetadata();
  const version = nextMutationVersion();
  pendingInvalidations.set(path, version);
  latestMutationVersions.set(path, version);

  imageWorkScheduler.cancelQueued((job) => job.sourcePath === path);
  deleteFullAssetEntry(path);
  deletePreviewAssetEntry(path);
  syncImageAssetTelemetry();
  pruneMutationVersionHistory();
}

export function setPreviewRetentionWindow(keepPaths: Set<string>): void {
  latestProtectedPreviewPaths = new Set(keepPaths);
  latestRetainedPreviewPaths = selectRetainedPreviewPaths(keepPaths);
  latestPrimaryProtectedPreviewPath = firstSetValue(keepPaths);
  enforceRetainedPreviewCap(latestRetainedPreviewPaths);
  syncImageAssetTelemetry();
}

export function releaseRetainedPreviewHandle(path: string): void {
  const entry = previewImageAssetCache.get(path);
  if (!entry || !entry.retainedImage) {
    return;
  }

  releasePreviewAssetEntry(entry);
  syncImageAssetTelemetry();
}

export function clearPreviewRetentionWindow(): void {
  latestProtectedPreviewPaths = new Set();
  latestRetainedPreviewPaths = new Set();
  latestPrimaryProtectedPreviewPath = null;
  enforceRetainedPreviewCap(latestRetainedPreviewPaths, true);
  syncImageAssetTelemetry();
}

export function trimFullImageAssetCache(
  keepPaths: Set<string>,
  maxEntries = maxFullAssetEntries
): void {
  trimFullAssetCacheEntries(keepPaths, maxEntries);
  syncImageAssetTelemetry();
}

export function trimImageAssetCache(
  keepPaths: Set<string>,
  maxEntries: number,
  options?: CacheTrimOptions
): void {
  if (options?.pruneMissing) {
    const prunePaths = options.pruneMissingPaths ?? keepPaths;
    maybePruneFullAssetEntries(prunePaths);
    prunePreviewAssetEntries(prunePaths);
  }

  if (Number.isFinite(maxEntries)) {
    latestProtectedPreviewPaths = new Set(keepPaths);
    latestRetainedPreviewPaths = selectRetainedPreviewPaths(keepPaths);
    latestPrimaryProtectedPreviewPath = firstSetValue(keepPaths);
  }

  trimFullAssetCacheEntries(keepPaths, maxEntries);
  enforcePreviewBudget(latestProtectedPreviewPaths);
  enforceRetainedPreviewCap(latestRetainedPreviewPaths);
  const cancelKeepPaths = options?.cancelOutsidePaths ?? keepPaths;
  imageWorkScheduler.cancelQueued(
    (task) =>
      (task.priority === IMAGE_WORK_PRIORITY.backgroundPreload ||
        task.priority === IMAGE_WORK_PRIORITY.adjacentDirectional) &&
      !cancelKeepPaths.has(task.sourcePath) &&
      (task.key.startsWith('preview::') || task.key.startsWith('full::'))
  );
  syncImageAssetTelemetry();
  pruneMutationVersionHistory();
}

export function trimIdleImageAssetCache(keepCurrentPath: string | null): void {
  for (const path of Array.from(fullImageAssetCache.keys())) {
    if (path !== keepCurrentPath) {
      deleteFullAssetEntry(path);
    }
  }
  for (const path of Array.from(previewImageAssetCache.keys())) {
    if (path !== keepCurrentPath) {
      deletePreviewAssetEntry(path);
    }
  }
  latestProtectedPreviewPaths = new Set(keepCurrentPath ? [keepCurrentPath] : []);
  latestRetainedPreviewPaths = new Set(keepCurrentPath ? [keepCurrentPath] : []);
  latestPrimaryProtectedPreviewPath = keepCurrentPath;
  syncImageAssetTelemetry();
  pruneMutationVersionHistory();
}
