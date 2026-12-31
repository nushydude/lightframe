import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  RollingLatencySummary,
  beginFolderOpenTelemetry,
  beginNavigationKeydownTelemetry,
  clearPendingFolderOpenTelemetry,
  getPerformanceTelemetrySnapshot,
  markPerformanceTelemetryAppStart,
  measurePerformanceSpan,
  recordFullAssetCacheHit,
  recordFullAssetCacheMiss,
  recordFullResolutionReadyTelemetry,
  recordFolderOpenBackgroundRefreshTelemetry,
  recordFolderOpenIndexReadTelemetry,
  recordFolderOpenReconcileTelemetry,
  recordFolderOpenSourceTelemetry,
  recordImageCodecTelemetry,
  recordImageSelectedTelemetry,
  recordPreviewAssetCacheHit,
  recordPreviewAssetCacheMiss,
  recordPreviewVisibleTelemetry,
  recordStartupCliResolveTelemetry,
  recordStartupFirstImageKnownTelemetry,
  recordStartupInitialImageOpenTelemetry,
  recordStartupSettingsAndCurationLoadTelemetry,
  recordThumbnailCacheHit,
  recordThumbnailCacheMiss,
  recordVisibleImageSourceUpdatedTelemetry,
  resetPerformanceTelemetry,
  resetPerformanceTelemetryForTests,
  setFullAssetCacheEntryCountTelemetry,
  setImageWorkActiveBackgroundTelemetry,
  setImageWorkActiveCountTelemetry,
  setImageWorkActiveInteractiveTelemetry,
  setImageWorkActiveVisibleTelemetry,
  setImageWorkDroppedQueuedTelemetry,
  setImageWorkQueueDepthTelemetry,
  setNextImageSelectionKind,
  setPerformanceTelemetryEnabled,
  setPreviewAssetCacheBudgetBytesTelemetry,
  setPreviewAssetCacheEstimatedBytesTelemetry,
  setPreviewAssetCacheEntryCountTelemetry,
  setThumbnailCacheBudgetBytesTelemetry,
  setThumbnailCacheEstimatedBytesTelemetry,
  setThumbnailCacheEntryCountTelemetry,
  setThumbnailInFlightTelemetry,
  setThumbnailQueueDepthTelemetry,
  startPerformanceSpan,
} from './performanceTelemetry';

describe('performanceTelemetry', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    resetPerformanceTelemetryForTests();
  });

  it('tracks spans, counters, gauges, and current-image timings when enabled', async () => {
    let currentTime = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => currentTime);

    markPerformanceTelemetryAppStart();
    setPerformanceTelemetryEnabled(true);

    currentTime = 25;
    recordStartupSettingsAndCurationLoadTelemetry(18);
    recordStartupCliResolveTelemetry(6);
    recordStartupInitialImageOpenTelemetry(22);
    recordStartupFirstImageKnownTelemetry();

    currentTime = 30;
    setNextImageSelectionKind('open-image');
    recordImageSelectedTelemetry('C:/images/a.jpg');

    currentTime = 55;
    recordPreviewVisibleTelemetry('C:/images/a.jpg');

    currentTime = 65;
    recordFullResolutionReadyTelemetry('C:/images/a.jpg');

    currentTime = 90;
    beginNavigationKeydownTelemetry('next');

    currentTime = 105;
    recordImageSelectedTelemetry('C:/images/b.jpg');

    currentTime = 120;
    recordVisibleImageSourceUpdatedTelemetry('C:/images/b.jpg');

    currentTime = 140;
    beginFolderOpenTelemetry();
    recordFolderOpenSourceTelemetry('cache');
    recordFolderOpenIndexReadTelemetry(8);
    setNextImageSelectionKind('folder-open');

    currentTime = 170;
    recordImageSelectedTelemetry('C:/images/c.jpg');
    recordImageCodecTelemetry('C:/images/c.jpg', 'windows_native', true);
    recordFolderOpenReconcileTelemetry(11);

    currentTime = 185;
    recordPreviewVisibleTelemetry('C:/images/c.jpg');
    recordFolderOpenBackgroundRefreshTelemetry(52);

    currentTime = 200;
    await measurePerformanceSpan('folderScan', async () => {
      currentTime = 215;
      return 'done';
    });

    recordThumbnailCacheHit();
    recordThumbnailCacheMiss();
    recordPreviewAssetCacheHit();
    recordPreviewAssetCacheMiss();
    recordFullAssetCacheHit();
    recordFullAssetCacheMiss();
    setThumbnailQueueDepthTelemetry(4);
    setThumbnailInFlightTelemetry(2);
    setThumbnailCacheEntryCountTelemetry(8);
    setThumbnailCacheEstimatedBytesTelemetry(32 * 1024 * 1024);
    setThumbnailCacheBudgetBytesTelemetry(64 * 1024 * 1024);
    setPreviewAssetCacheEntryCountTelemetry(3);
    setPreviewAssetCacheEstimatedBytesTelemetry(96 * 1024 * 1024);
    setPreviewAssetCacheBudgetBytesTelemetry(192 * 1024 * 1024);
    setFullAssetCacheEntryCountTelemetry(5);
    setImageWorkQueueDepthTelemetry(6);
    setImageWorkActiveCountTelemetry(4);
    setImageWorkActiveInteractiveTelemetry(2);
    setImageWorkActiveVisibleTelemetry(1);
    setImageWorkActiveBackgroundTelemetry(1);
    setImageWorkDroppedQueuedTelemetry(3);

    const snapshot = getPerformanceTelemetrySnapshot();

    expect(snapshot.enabled).toBe(true);
    expect(snapshot.currentImage.path).toBe('C:/images/c.jpg');
    expect(snapshot.currentImage.selectionKind).toBe('folder-open');
    expect(snapshot.currentImage.codecBackend).toBe('windows_native');
    expect(snapshot.currentImage.nativeDecodeSupported).toBe(true);
    expect(snapshot.currentImage.previewVisibleMs).toBe(15);
    expect(snapshot.currentImage.fullResolutionReadyMs).toBeNull();
    expect(snapshot.currentImage.visibleSourceUpdatedMs).toBeNull();
    expect(snapshot.startupPhases.settingsAndCurationLoadMs).toBe(18);
    expect(snapshot.startupPhases.cliResolveMs).toBe(6);
    expect(snapshot.startupPhases.initialImageOpenMs).toBe(22);
    expect(snapshot.startupPhases.firstImageKnownMs).toBe(25);
    expect(snapshot.folderOpenPhases.source).toBe('cache');
    expect(snapshot.folderOpenPhases.indexReadMs).toBe(8);
    expect(snapshot.folderOpenPhases.reconcileMs).toBe(11);
    expect(snapshot.folderOpenPhases.firstImageVisibleMs).toBe(45);
    expect(snapshot.folderOpenPhases.backgroundRefreshMs).toBe(52);
    expect(snapshot.sessionSummary.startup).toMatch(/Startup looked healthy/);
    expect(snapshot.sessionSummary.folderOpen).toMatch(/background refresh finished in 52 ms/);
    expect(snapshot.latencies.startupToFirstImageKnown.currentMs).toBe(25);
    expect(snapshot.latencies.imageSelectToPreviewVisible.currentMs).toBe(15);
    expect(snapshot.latencies.imageSelectToFullReady.currentMs).toBe(35);
    expect(snapshot.latencies.navigationKeydownToVisibleSourceUpdate.currentMs).toBe(30);
    expect(snapshot.latencies.folderOpenToFirstImageVisible.currentMs).toBe(45);
    expect(snapshot.latencies.folderIndexRead.sampleCount).toBe(0);
    expect(snapshot.latencies.folderScan.currentMs).toBe(15);
    expect(snapshot.latencies.tileGeneration.sampleCount).toBe(0);
    expect(snapshot.caches.thumbnail.hitRate).toBe(0.5);
    expect(snapshot.caches.previewAssets.hitRate).toBe(0.5);
    expect(snapshot.caches.fullAssets.hitRate).toBe(0.5);
    expect(snapshot.caches.thumbnail.entries).toBe(8);
    expect(snapshot.caches.thumbnail.estimatedBytes).toBe(32 * 1024 * 1024);
    expect(snapshot.caches.thumbnail.budgetBytes).toBe(64 * 1024 * 1024);
    expect(snapshot.caches.previewAssets.entries).toBe(3);
    expect(snapshot.caches.previewAssets.estimatedBytes).toBe(96 * 1024 * 1024);
    expect(snapshot.caches.previewAssets.budgetBytes).toBe(192 * 1024 * 1024);
    expect(snapshot.caches.fullAssets.entries).toBe(5);
    expect(snapshot.queues.thumbnailQueueDepth).toBe(4);
    expect(snapshot.queues.thumbnailInFlight).toBe(2);
    expect(snapshot.queues.imageWorkQueueDepth).toBe(6);
    expect(snapshot.queues.imageWorkActiveCount).toBe(4);
    expect(snapshot.queues.imageWorkActiveInteractive).toBe(2);
    expect(snapshot.queues.imageWorkActiveVisible).toBe(1);
    expect(snapshot.queues.imageWorkActiveBackground).toBe(1);
    expect(snapshot.queues.imageWorkDroppedQueued).toBe(3);
  });

  it('keeps rolling latency summaries bounded and resets metrics cleanly', () => {
    const summary = new RollingLatencySummary(4);
    summary.record(10);
    summary.record(20);
    summary.record(30);
    summary.record(40);
    summary.record(50);

    expect(summary.snapshot()).toEqual({
      currentMs: 50,
      p50Ms: 30,
      p95Ms: 40,
      sampleCount: 4,
    });

    setPerformanceTelemetryEnabled(true);
    setThumbnailQueueDepthTelemetry(9);
    recordThumbnailCacheHit();
    recordThumbnailCacheMiss();
    resetPerformanceTelemetry();

    const snapshot = getPerformanceTelemetrySnapshot();
    expect(snapshot.currentImage.path).toBeNull();
    expect(snapshot.startupPhases.firstImageKnownMs).toBeNull();
    expect(snapshot.folderOpenPhases.source).toBeNull();
    expect(snapshot.latencies.folderIndexRead.sampleCount).toBe(0);
    expect(snapshot.latencies.folderScan.sampleCount).toBe(0);
    expect(snapshot.latencies.tileGeneration.sampleCount).toBe(0);
    expect(snapshot.caches.thumbnail.hits).toBe(0);
    expect(snapshot.caches.thumbnail.misses).toBe(0);
    expect(snapshot.caches.thumbnail.hitRate).toBeNull();
    expect(snapshot.queues.thumbnailQueueDepth).toBe(0);
  });

  it('records telemetry by default on startup without toggling the overlay', () => {
    let currentTime = 10;
    vi.spyOn(performance, 'now').mockImplementation(() => currentTime);

    expect(getPerformanceTelemetrySnapshot().enabled).toBe(true);
    const span = startPerformanceSpan('previewGeneration');
    currentTime = 24;
    expect(span.end()).toBe(14);
    recordThumbnailCacheHit();

    const snapshot = getPerformanceTelemetrySnapshot();
    expect(snapshot.enabled).toBe(true);
    expect(snapshot.latencies.previewGeneration.currentMs).toBe(14);
    expect(snapshot.caches.thumbnail.hits).toBe(1);
  });

  it('stays no-op when explicitly disabled via setPerformanceTelemetryEnabled(false)', () => {
    const nowSpy = vi.spyOn(performance, 'now');
    nowSpy.mockReturnValue(100);

    setPerformanceTelemetryEnabled(false);
    const span = startPerformanceSpan('previewGeneration');
    recordThumbnailCacheHit();
    setThumbnailQueueDepthTelemetry(5);

    expect(span.end()).toBeNull();

    const snapshot = getPerformanceTelemetrySnapshot();
    expect(snapshot.enabled).toBe(false);
    expect(snapshot.sessionSummary.startup).toBeNull();
    expect(snapshot.latencies.previewGeneration.sampleCount).toBe(0);
    expect(snapshot.caches.thumbnail.hits).toBe(0);
    expect(snapshot.queues.thumbnailQueueDepth).toBe(0);
  });

  it('tracks folder index reads and tile generation spans separately', async () => {
    let currentTime = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => currentTime);
    setPerformanceTelemetryEnabled(true);

    await measurePerformanceSpan('folderIndexRead', async () => {
      currentTime = 12;
      return [];
    });

    currentTime = 20;
    await measurePerformanceSpan('tileGeneration', async () => {
      currentTime = 29;
      return 'tile';
    });

    const snapshot = getPerformanceTelemetrySnapshot();
    expect(snapshot.latencies.folderIndexRead.currentMs).toBe(12);
    expect(snapshot.latencies.tileGeneration.currentMs).toBe(9);
  });

  it('completes folder-open timing on full-resolution visibility and clears stale folder tokens', () => {
    let currentTime = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => currentTime);

    setPerformanceTelemetryEnabled(true);

    currentTime = 10;
    beginFolderOpenTelemetry(1);
    recordFolderOpenSourceTelemetry('scan');
    clearPendingFolderOpenTelemetry(2);

    currentTime = 30;
    setNextImageSelectionKind('folder-open');
    recordImageSelectedTelemetry('C:/images/full-only.jpg');

    currentTime = 55;
    recordFullResolutionReadyTelemetry('C:/images/full-only.jpg');

    const snapshot = getPerformanceTelemetrySnapshot();
    expect(snapshot.latencies.folderOpenToFirstImageVisible.currentMs).toBe(45);
    expect(snapshot.folderOpenPhases.firstImageVisibleMs).toBe(45);
    expect(snapshot.latencies.imageSelectToPreviewVisible.currentMs).toBe(25);
    expect(snapshot.latencies.imageSelectToFullReady.currentMs).toBe(25);

    clearPendingFolderOpenTelemetry(1);
    expect(
      getPerformanceTelemetrySnapshot().latencies.folderOpenToFirstImageVisible.currentMs
    ).toBe(45);
  });

  it('does not let an older current image consume a newer folder-open timing token', () => {
    let currentTime = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => currentTime);

    setPerformanceTelemetryEnabled(true);

    currentTime = 10;
    setNextImageSelectionKind('open-image');
    recordImageSelectedTelemetry('C:/images/older.jpg');

    currentTime = 20;
    beginFolderOpenTelemetry(7);

    currentTime = 30;
    recordPreviewVisibleTelemetry('C:/images/older.jpg');

    currentTime = 40;
    setNextImageSelectionKind('folder-open');
    recordImageSelectedTelemetry('C:/images/new-folder.jpg');

    currentTime = 70;
    recordFullResolutionReadyTelemetry('C:/images/new-folder.jpg');

    const snapshot = getPerformanceTelemetrySnapshot();
    expect(snapshot.latencies.folderOpenToFirstImageVisible.currentMs).toBe(50);
    expect(snapshot.latencies.folderOpenToFirstImageVisible.sampleCount).toBe(1);
  });

  it('retargets same-path folder-open selections so later unrelated loads cannot consume the token', () => {
    let currentTime = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => currentTime);

    setPerformanceTelemetryEnabled(true);

    currentTime = 10;
    setNextImageSelectionKind('open-image');
    recordImageSelectedTelemetry('C:/images/same-path.jpg');

    currentTime = 20;
    beginFolderOpenTelemetry(9);

    currentTime = 30;
    setNextImageSelectionKind('folder-open');
    recordImageSelectedTelemetry('C:/images/same-path.jpg');

    currentTime = 40;
    setNextImageSelectionKind('open-image');
    recordImageSelectedTelemetry('C:/images/other.jpg');

    currentTime = 60;
    recordPreviewVisibleTelemetry('C:/images/other.jpg');

    const snapshot = getPerformanceTelemetrySnapshot();
    expect(snapshot.currentImage.path).toBe('C:/images/other.jpg');
    expect(snapshot.currentImage.selectionKind).toBe('open-image');
    expect(snapshot.latencies.folderOpenToFirstImageVisible.sampleCount).toBe(0);
  });
});
