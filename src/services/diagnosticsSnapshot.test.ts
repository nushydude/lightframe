import { describe, expect, it, vi } from 'vitest';
import packageJson from '../../package.json';
import type { CodecHealthReport } from './tauriCommands';
import type { PerformanceTelemetrySnapshot } from './performanceTelemetry';
import { DEFAULT_SETTINGS } from '../types/settings';
import {
  buildCrashReportText,
  buildDiagnosticsFileName,
  buildDiagnosticsSnapshot,
  serializeDiagnosticsSnapshot,
} from './diagnosticsSnapshot';

const codecHealth: CodecHealthReport = {
  platform: 'windows',
  entries: [
    {
      label: 'HEIF',
      extensions: ['heic', 'heif'],
      metadataBackend: 'windows_native',
      thumbnailBackend: 'windows_native',
      detailBackend: 'windows_native',
      nativeDecoderAvailable: true,
      nativeDecoderNames: ['HEIF Decoder'],
      nativeSupportedExtensions: ['heic', 'heif'],
      nativeMissingExtensions: [],
      nativeError: null,
      status: 'native-ready',
      note: 'Codec installed',
    },
  ],
  generatedCache: {
    buckets: [],
    totalFileCount: 0,
    totalSizeBytes: 0,
    rawNativeFailureCount: 0,
  },
  runtimeStats: {
    nativePreviewTiming: { sampleCount: 5, totalMs: 225, maxMs: 63 },
    rustPreviewTiming: { sampleCount: 7, totalMs: 154, maxMs: 31 },
    placeholderPreviewTiming: { sampleCount: 9, totalMs: 18, maxMs: 4 },
    nativeTileTiming: { sampleCount: 3, totalMs: 66, maxMs: 28 },
    rustTileTiming: { sampleCount: 7, totalMs: 49, maxMs: 11 },
    thumbnailCacheHits: 1,
    previewCacheHits: 2,
    tileCacheHits: 3,
    nativeThumbnailGenerations: 4,
    nativePreviewGenerations: 5,
    rustThumbnailGenerations: 6,
    rustPreviewGenerations: 7,
    jpegReducedThumbnailDecodes: 0,
    jpegReducedPreviewDecodes: 0,
    jpegFullDecodes: 0,
    jpegFallbackDecodes: 0,
    jpegReducedMaxOutputWidth: 0,
    jpegReducedMaxOutputHeight: 0,
    jpegFullMaxOutputWidth: 0,
    jpegFullMaxOutputHeight: 0,
    placeholderThumbnailGenerations: 8,
    placeholderPreviewGenerations: 9,
    tileGenerations: 10,
    resourcePolicyRejections: 0,
  },
};

const telemetry: PerformanceTelemetrySnapshot = {
  enabled: true,
  currentImage: {
    path: 'C:/images/current.jpg',
    selectionKind: 'open-image',
    codecBackend: 'rust_image',
    nativeDecodeSupported: false,
    previewVisibleMs: 12,
    fullResolutionReadyMs: 24,
    visibleSourceUpdatedMs: 10,
  },
  startupPhases: {
    settingsAndCurationLoadMs: 10,
    cliResolveMs: 11,
    initialImageOpenMs: 12,
    firstImageKnownMs: 1,
  },
  folderOpenPhases: {
    source: 'scan',
    indexReadMs: 6,
    reconcileMs: 13,
    firstImageVisibleMs: 5,
    backgroundRefreshMs: null,
  },
  sessionSummary: {
    startup: 'Startup looked healthy; first image was ready in 1 ms.',
    folderOpen: 'live scan looked healthy; first image was visible in 5 ms.',
  },
  latencies: {
    startupToFirstImageKnown: { currentMs: 1, p50Ms: 1, p95Ms: 1, sampleCount: 1 },
    imageSelectToPreviewVisible: { currentMs: 2, p50Ms: 2, p95Ms: 2, sampleCount: 1 },
    imageSelectToFullReady: { currentMs: 3, p50Ms: 3, p95Ms: 3, sampleCount: 1 },
    navigationKeydownToVisibleSourceUpdate: {
      currentMs: 4,
      p50Ms: 4,
      p95Ms: 4,
      sampleCount: 1,
    },
    folderOpenToFirstImageVisible: { currentMs: 5, p50Ms: 5, p95Ms: 5, sampleCount: 1 },
    folderIndexRead: { currentMs: 6, p50Ms: 6, p95Ms: 6, sampleCount: 1 },
    folderScan: { currentMs: 7, p50Ms: 7, p95Ms: 7, sampleCount: 1 },
    previewGeneration: { currentMs: 8, p50Ms: 8, p95Ms: 8, sampleCount: 1 },
    tileGeneration: { currentMs: 9, p50Ms: 9, p95Ms: 9, sampleCount: 1 },
  },
  caches: {
    thumbnail: { hits: 1, misses: 2, hitRate: 0.33, entries: 3, estimatedBytes: 4, budgetBytes: 5 },
    previewAssets: {
      hits: 6,
      misses: 7,
      hitRate: 0.46,
      entries: 8,
      estimatedBytes: 9,
      budgetBytes: 10,
    },
    fullAssets: { hits: 11, misses: 12, hitRate: 0.48, entries: 13 },
  },
  queues: {
    thumbnailQueueDepth: 1,
    thumbnailInFlight: 2,
    imageWorkQueueDepth: 3,
    imageWorkActiveCount: 4,
    imageWorkActiveInteractive: 5,
    imageWorkActiveVisible: 6,
    imageWorkActiveBackground: 7,
    imageWorkDroppedQueued: 8,
  },
};

describe('diagnosticsSnapshot', () => {
  it('builds a structured diagnostics snapshot with app, viewer, settings, and telemetry state', () => {
    vi.spyOn(window.navigator, 'platform', 'get').mockReturnValue('Win32');
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('TestAgent/1.0');
    vi.spyOn(window.navigator, 'language', 'get').mockReturnValue('en-AU');
    vi.spyOn(window, 'devicePixelRatio', 'get').mockReturnValue(1.5);

    const snapshot = buildDiagnosticsSnapshot({
      settings: {
        ...DEFAULT_SETTINGS,
        performanceMode: 'fast',
        slideshowDirection: 'reverse',
        recentFolders: [{ path: 'C:/photos', label: 'photos', openedAt: 123 }],
      },
      viewer: {
        currentImagePath: 'C:/images/current.jpg',
        folderPath: 'C:/images',
        currentIndex: 4,
        visibleImageCount: 12,
        folderImageCount: 18,
        viewMode: 'viewer',
        zoomMode: 'fit',
        zoomLevel: 1,
        isFullscreen: false,
        isSlideshowActive: false,
        isFolderScanning: false,
        curationFilter: 'favorites',
        showPerformanceTelemetry: true,
      },
      codecHealth,
      telemetry,
      currentImageMetadata: {
        width: 4000,
        height: 3000,
        file_size_bytes: 1024,
        format: 'JPEG',
        rust_decode_supported: true,
      },
      windowLabel: 'main',
      collectedAt: new Date('2026-05-24T03:00:00.000Z'),
    });

    expect(snapshot.schemaVersion).toBe(1);
    expect(snapshot.app.version).toBe(packageJson.version);
    expect(snapshot.app.windowLabel).toBe('main');
    expect(snapshot.viewer.visibleImageCount).toBe(12);
    expect(snapshot.settings.performanceMode).toBe('fast');
    expect(snapshot.settings.slideshowDirection).toBe('reverse');
    expect(snapshot.settings.recentFoldersCount).toBe(1);
    expect(snapshot.settings.persistedMarkedFoldersCount).toBe(0);
    expect(snapshot.settings.persistedMarkedPathsTotal).toBe(0);
    expect(snapshot.currentImageMetadata?.format).toBe('JPEG');
    expect(snapshot.codecHealth?.entries[0]?.label).toBe('HEIF');
    expect(snapshot.probeErrors).toEqual({});
    expect(snapshot.telemetry.latencies.tileGeneration.currentMs).toBe(9);
    expect(snapshot.aiStatus).toBeNull();
    expect(snapshot.logs).toEqual({
      frontendEntries: [],
      backendTail: [],
      lastPanic: null,
      settingsQuarantineNotice: null,
    });
  });

  it('populates persistedMarkedFolders counts, sanitized store errors, redacted aiStatus paths, logs, and tolerates {} mocks', () => {
    const snapshot = buildDiagnosticsSnapshot({
      settings: {
        ...DEFAULT_SETTINGS,
        persistedMarkedFolders: [
          {
            folderPath: 'C:/Photos/A',
            markedPaths: ['C:/Photos/A/1.jpg', 'C:/Photos/A/2.jpg'],
            updatedAt: 10,
          },
          {
            folderPath: 'C:/Photos/B',
            markedPaths: ['C:/Photos/B/3.jpg'],
            updatedAt: 20,
          },
        ],
      },
      viewer: {
        currentImagePath: null,
        folderPath: null,
        currentIndex: -1,
        visibleImageCount: 0,
        folderImageCount: 0,
        viewMode: 'viewer',
        zoomMode: 'fit',
        zoomLevel: 1,
        isFullscreen: false,
        isSlideshowActive: false,
        isFolderScanning: false,
        curationFilter: 'all',
        showPerformanceTelemetry: false,
      },
      codecHealth: null,
      telemetry,
      currentImageMetadata: null,
      stores: {
        settings: {
          loadStatus: 'error',
          loadError: 'Failed reading C:\\Users\\Alice\\settings.json',
          saveStatus: 'idle',
          saveError: null,
        },
        curation: {
          loadStatus: 'loaded',
          loadError: null,
          mutationStatus: 'error',
          mutationError: 'Failed writing /Users/alice/curation/00.json',
          failedOperationKind: 'toggleFavorite',
        },
        editQueue: {
          isRunning: false,
          queuedCount: 0,
          runningCount: 0,
          completedCount: 1,
          failedCount: 1,
          canceledCount: 0,
          failedErrors: ['Export failed for D:\\Pics\\out.jpg'],
        },
      },
      aiStatus: {
        ready: true,
        semanticSearchReady: true,
        faceDetectionReady: false,
        cutoutReady: false,
        modelInstalled: true,
        textModelInstalled: true,
        tokenizerInstalled: true,
        faceModelInstalled: false,
        cutoutModelInstalled: false,
        runtimeInstalled: true,
        modelId: 'clip',
        modelName: 'CLIP',
        modelPath: 'C:\\Users\\Alice Smith\\AppData\\Local\\com.lightframe.app\\ai\\clip.onnx',
        runtimePath: 'C:\\Users\\Alice Smith\\AppData\\Local\\com.lightframe.app\\onnxruntime.dll',
        modelSizeBytes: 100,
        runtimeSizeBytes: 200,
        expectedDownloadBytes: 0,
        embeddingCacheSizeBytes: 0,
        embeddingCacheEntries: 0,
        totalDiskUsageBytes: 300,
        executionProvider: 'CPU',
        platformSupported: true,
      },
      logs: {
        frontendEntries: [
          {
            id: 1,
            timestamp: '2026-06-01T00:00:00.000Z',
            level: 'error',
            source: 'ErrorBoundary',
            message: 'Boom',
          },
        ],
        backendLogs: {
          recentLines: ['[WARN] failed C:\\Users\\Alice\\img.jpg'],
          lastPanic: {
            timestamp: '2026-06-01T00:00:00Z',
            version: '9.7.0',
            thread: 'main',
            location: 'src-tauri/src/lib.rs:10:1',
            message: 'panic at C:\\Users\\Alice\\secret.jpg',
            backtracePreview: 'frame 0',
          },
          settingsQuarantineNotice: 'Quarantined C:\\Users\\Alice\\settings.json',
        },
      },
      probeErrors: {
        diagnosticsLogs: 'ipc timeout',
        aiStatus: 'ai unavailable',
      },
      windowLabel: 'main',
      collectedAt: new Date('2026-06-01T00:00:00.000Z'),
    });

    expect(snapshot.settings.persistedMarkedFoldersCount).toBe(2);
    expect(snapshot.settings.persistedMarkedPathsTotal).toBe(3);
    expect(snapshot.stores.settings.loadError).toBe('Failed reading [redacted-path]');
    expect(snapshot.stores.curation.mutationError).toBe('Failed writing [redacted-path]');
    expect(snapshot.stores.curation.failedOperationKind).toBe('toggleFavorite');
    expect(snapshot.stores.editQueue.failedErrors).toEqual(['Export failed for [redacted-path]']);
    expect(snapshot.aiStatus?.modelPath).toBe('[redacted-path]');
    expect(snapshot.aiStatus?.runtimePath).toBe('[redacted-path]');
    expect(snapshot.logs.frontendEntries).toHaveLength(1);
    expect(snapshot.logs.backendTail).toEqual(['[WARN] failed [redacted-path]']);
    expect(snapshot.logs.lastPanic?.message).toBe('panic at [redacted-path]');
    expect(snapshot.logs.settingsQuarantineNotice).toBe('Quarantined [redacted-path]');
    expect(snapshot.probeErrors).toEqual({
      diagnosticsLogs: 'ipc timeout',
      aiStatus: 'ai unavailable',
    });

    // Empty {} IPC mock responses normalize cleanly to null/empty defaults
    const emptyMockSnapshot = buildDiagnosticsSnapshot({
      settings: DEFAULT_SETTINGS,
      viewer: snapshot.viewer,
      codecHealth: null,
      telemetry,
      currentImageMetadata: null,
      aiStatus: {},
      logs: { backendLogs: {} },
      windowLabel: 'main',
    });
    expect(emptyMockSnapshot.aiStatus).toBeNull();
    expect(emptyMockSnapshot.logs.backendTail).toEqual([]);
    expect(emptyMockSnapshot.logs.lastPanic).toBeNull();
    expect(emptyMockSnapshot.logs.settingsQuarantineNotice).toBeNull();
  });

  it('formats a sanitized crash report shared by ErrorBoundary and SettingsPanel', () => {
    const report = buildCrashReportText({
      error: new Error('Crash reading C:\\Users\\Alice\\photo.jpg'),
      componentStack: 'at ImageCanvas (C:\\Users\\Alice\\src\\ImageCanvas.tsx:10)',
      clientLogs: [
        {
          id: 1,
          timestamp: '2026-06-01T00:00:00.000Z',
          level: 'error',
          source: 'ErrorBoundary',
          message: 'Crash reading [redacted-path]',
        },
      ],
      backendLogs: {
        recentLines: ['[ERROR] [panic] panicked at C:\\Users\\Alice\\main.rs:1'],
        lastPanic: {
          timestamp: '2026-06-01T00:00:00Z',
          version: '9.7.0',
          thread: 'worker',
          location: 'src/lib.rs:42:5',
          message: 'unwrap failed',
          backtracePreview: '0: foo',
        },
      },
      telemetry,
      windowLabel: 'main',
      collectedAt: new Date('2026-06-01T00:00:00.000Z'),
    });

    expect(report).toContain('LightFrame Crash Report');
    expect(report).toContain('Crash reading [redacted-path]');
    expect(report).toContain('Component Stack:');
    expect(report).toContain('Last Rust Panic');
    expect(report).toContain('unwrap failed');
    expect(report).toContain('[ERROR] [panic] panicked at [redacted-path]');
    expect(report).not.toContain('C:\\Users\\Alice');
  });

  it('serializes snapshots as pretty JSON with a trailing newline', () => {
    const text = serializeDiagnosticsSnapshot(
      buildDiagnosticsSnapshot({
        settings: DEFAULT_SETTINGS,
        viewer: {
          currentImagePath: null,
          folderPath: null,
          currentIndex: -1,
          visibleImageCount: 0,
          folderImageCount: 0,
          viewMode: 'viewer',
          zoomMode: 'fit',
          zoomLevel: 1,
          isFullscreen: false,
          isSlideshowActive: false,
          isFolderScanning: false,
          curationFilter: 'all',
          showPerformanceTelemetry: false,
        },
        codecHealth,
        telemetry,
        currentImageMetadata: null,
        probeErrors: { currentImageMetadata: 'missing file' },
        windowLabel: 'secondary',
        collectedAt: new Date('2026-05-24T03:00:00.000Z'),
      })
    );

    expect(text.endsWith('\n')).toBe(true);
    expect(JSON.parse(text)).toMatchObject({
      app: { name: 'LightFrame' },
      viewer: { currentImagePath: null, viewMode: 'viewer' },
      currentImageMetadata: null,
      probeErrors: { currentImageMetadata: 'missing file' },
    });
  });

  it('builds a stable diagnostics file name', () => {
    expect(buildDiagnosticsFileName(new Date('2026-05-24T03:00:00.123Z'))).toBe(
      'lightframe-diagnostics-2026-05-24T03-00-00Z.json'
    );
  });
});
