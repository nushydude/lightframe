import packageJson from '../../package.json';
import { useCurationStore } from '../state/curationStore';
import { useEditQueueStore } from '../state/editQueueStore';
import { useSettingsStore } from '../state/settingsStore';
import type { ImageMetadata } from '../types/image';
import type { AppSettings } from '../types/settings';
import { sanitizeLogText, type ClientLogEntry } from './clientLogger';
import type { CurationFilter } from './curationFilter';
import type { NativeMediaStats } from './nativeMedia';
import type { PerformanceTelemetrySnapshot } from './performanceTelemetry';
import type {
  AiStatus,
  CodecHealthReport,
  DiagnosticsLogsPayload,
  LastPanicSummary,
} from './tauriCommands';

export interface ViewerDiagnosticsState {
  currentImagePath: string | null;
  folderPath: string | null;
  currentIndex: number;
  visibleImageCount: number;
  folderImageCount: number;
  viewMode: 'viewer' | 'grid' | 'compare';
  zoomMode: 'fit' | 'fill' | 'actual' | 'custom';
  zoomLevel: number;
  isFullscreen: boolean;
  isSlideshowActive: boolean;
  isFolderScanning: boolean;
  curationFilter: CurationFilter;
  showPerformanceTelemetry: boolean;
}

export interface DiagnosticsStoresState {
  settings: {
    loadStatus: 'idle' | 'loading' | 'loaded' | 'error';
    loadError: string | null;
    saveStatus: 'idle' | 'saving' | 'error';
    saveError: string | null;
  };
  curation: {
    loadStatus: 'idle' | 'loading' | 'loaded' | 'error';
    loadError: string | null;
    mutationStatus: 'idle' | 'saving' | 'error';
    mutationError: string | null;
    failedOperationKind: string | null;
  };
  editQueue: {
    isRunning: boolean;
    queuedCount: number;
    runningCount: number;
    completedCount: number;
    failedCount: number;
    canceledCount: number;
    failedErrors: string[];
  };
}

export interface DiagnosticsLogsSection {
  frontendEntries: ClientLogEntry[];
  backendTail: string[];
  lastPanic: LastPanicSummary | null;
  settingsQuarantineNotice: string | null;
}

export interface DiagnosticsSnapshot {
  nativeMedia: NativeMediaStats | null;
  schemaVersion: 1;
  collectedAt: string;
  app: {
    name: 'LightFrame';
    version: string;
    mode: string;
    platform: string;
    userAgent: string;
    language: string;
    devicePixelRatio: number;
    windowLabel: string;
  };
  viewer: ViewerDiagnosticsState;
  settings: {
    theme: AppSettings['theme'];
    performanceMode: AppSettings['performanceMode'];
    defaultFitMode: AppSettings['defaultFitMode'];
    mouseWheelBehavior: AppSettings['mouseWheelBehavior'];
    sortOrder: AppSettings['sortOrder'];
    showThumbnails: boolean;
    autoRefreshFolder: boolean;
    rememberWindowBounds: boolean;
    promptProjectorGridOnOpen: boolean;
    openProjectorInGridView: boolean;
    slideshowIntervalSeconds: number;
    slideshowDirection: AppSettings['slideshowDirection'];
    loopSlideshow: boolean;
    shuffleSlideshow: boolean;
    autoFullscreenOnSlideshow: boolean;
    savedViewPresets: AppSettings['savedViewPresets'];
    recentFoldersCount: number;
    quickDestinationsCount: number;
    externalEditorConfigured: boolean;
    windowBoundsByDisplayCount: number;
    persistedMarkedFoldersCount: number;
    persistedMarkedPathsTotal: number;
  };
  stores: DiagnosticsStoresState;
  aiStatus: AiStatus | null;
  logs: DiagnosticsLogsSection;
  currentImageMetadata: ImageMetadata | null;
  codecHealth: CodecHealthReport | null;
  probeErrors: {
    codecHealth?: string;
    currentImageMetadata?: string;
    diagnosticsLogs?: string;
    aiStatus?: string;
  };
  telemetry: PerformanceTelemetrySnapshot;
}

export interface BuildDiagnosticsSnapshotOptions {
  nativeMedia?: NativeMediaStats | null;
  settings: AppSettings;
  viewer: ViewerDiagnosticsState;
  codecHealth: CodecHealthReport | null;
  telemetry: PerformanceTelemetrySnapshot;
  currentImageMetadata: ImageMetadata | null;
  stores?: DiagnosticsStoresState;
  aiStatus?: AiStatus | Partial<AiStatus> | Record<string, unknown> | null;
  logs?: {
    frontendEntries?: ClientLogEntry[];
    backendLogs?:
      DiagnosticsLogsPayload | Partial<DiagnosticsLogsPayload> | Record<string, unknown> | null;
  };
  probeErrors?: DiagnosticsSnapshot['probeErrors'];
  windowLabel: string;
  collectedAt?: Date;
}

export interface BuildCrashReportOptions {
  error?: unknown;
  componentStack?: string | null;
  clientLogs?: ClientLogEntry[];
  backendLogs?:
    DiagnosticsLogsPayload | Partial<DiagnosticsLogsPayload> | Record<string, unknown> | null;
  telemetry?: PerformanceTelemetrySnapshot | null;
  stores?: DiagnosticsStoresState | null;
  aiStatus?: AiStatus | Partial<AiStatus> | Record<string, unknown> | null;
  windowLabel?: string;
  collectedAt?: Date;
}

function runtimePlatform(): string {
  const nav = navigator as Navigator & {
    userAgentData?: {
      platform?: string;
    };
  };

  return nav.userAgentData?.platform ?? navigator.platform ?? 'unknown';
}

function sanitizeOptionalText(value: string | null | undefined): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed ? sanitizeLogText(trimmed) : null;
}

function createDefaultStoresState(): DiagnosticsStoresState {
  return {
    settings: {
      loadStatus: 'idle',
      loadError: null,
      saveStatus: 'idle',
      saveError: null,
    },
    curation: {
      loadStatus: 'idle',
      loadError: null,
      mutationStatus: 'idle',
      mutationError: null,
      failedOperationKind: null,
    },
    editQueue: {
      isRunning: false,
      queuedCount: 0,
      runningCount: 0,
      completedCount: 0,
      failedCount: 0,
      canceledCount: 0,
      failedErrors: [],
    },
  };
}

function sanitizeStoresState(stores: DiagnosticsStoresState): DiagnosticsStoresState {
  return {
    settings: {
      ...stores.settings,
      loadError: sanitizeOptionalText(stores.settings.loadError),
      saveError: sanitizeOptionalText(stores.settings.saveError),
    },
    curation: {
      ...stores.curation,
      loadError: sanitizeOptionalText(stores.curation.loadError),
      mutationError: sanitizeOptionalText(stores.curation.mutationError),
    },
    editQueue: {
      ...stores.editQueue,
      failedErrors: (stores.editQueue.failedErrors ?? [])
        .map((err) => sanitizeOptionalText(err))
        .filter((err): err is string => err !== null),
    },
  };
}

function summarizeSettingsStoreState(): DiagnosticsStoresState['settings'] {
  const settings = useSettingsStore.getState();
  return {
    loadStatus: settings.loadStatus ?? 'idle',
    loadError: settings.loadError ?? null,
    saveStatus: settings.saveStatus ?? 'idle',
    saveError: settings.saveError ?? null,
  };
}

function summarizeCurationStoreState(): DiagnosticsStoresState['curation'] {
  const curation = useCurationStore.getState();
  return {
    loadStatus: curation.loadStatus ?? 'idle',
    loadError: curation.loadError ?? null,
    mutationStatus: curation.mutationStatus ?? 'idle',
    mutationError: curation.mutationError ?? null,
    failedOperationKind: curation.failedOperation?.intent.kind ?? null,
  };
}

function summarizeEditQueueStoreState(): DiagnosticsStoresState['editQueue'] {
  const editQueue = useEditQueueStore.getState();
  const summary = editQueue.summary;
  const failedErrors = (editQueue.jobs ?? [])
    .filter((job) => job.status === 'failed' && typeof job.error === 'string' && job.error.trim())
    .map((job) => job.error as string);

  return {
    isRunning: Boolean(editQueue.isRunning),
    queuedCount: summary?.queuedCount ?? 0,
    runningCount: summary?.runningCount ?? 0,
    completedCount: summary?.completedCount ?? 0,
    failedCount: summary?.failedCount ?? 0,
    canceledCount: summary?.canceledCount ?? 0,
    failedErrors,
  };
}

export function collectDiagnosticsStoresState(): DiagnosticsStoresState {
  return sanitizeStoresState({
    settings: summarizeSettingsStoreState(),
    curation: summarizeCurationStoreState(),
    editQueue: summarizeEditQueueStoreState(),
  });
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function normalizeDiagnosticsAiStatus(raw: unknown): AiStatus | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }

  const record = raw as Record<string, unknown>;
  const hasKnownShape =
    typeof record.ready === 'boolean' ||
    typeof record.modelId === 'string' ||
    typeof record.modelPath === 'string' ||
    typeof record.runtimePath === 'string';
  if (!hasKnownShape) {
    return null;
  }

  return {
    ready: Boolean(record.ready),
    semanticSearchReady: Boolean(record.semanticSearchReady),
    faceDetectionReady: Boolean(record.faceDetectionReady),
    cutoutReady: Boolean(record.cutoutReady),
    modelInstalled: Boolean(record.modelInstalled),
    textModelInstalled: Boolean(record.textModelInstalled),
    tokenizerInstalled: Boolean(record.tokenizerInstalled),
    faceModelInstalled: Boolean(record.faceModelInstalled),
    cutoutModelInstalled: Boolean(record.cutoutModelInstalled),
    runtimeInstalled: Boolean(record.runtimeInstalled),
    modelId: asString(record.modelId),
    modelName: asString(record.modelName),
    modelPath: sanitizeOptionalText(typeof record.modelPath === 'string' ? record.modelPath : null),
    runtimePath: sanitizeOptionalText(
      typeof record.runtimePath === 'string' ? record.runtimePath : null
    ),
    modelSizeBytes: asNumber(record.modelSizeBytes),
    runtimeSizeBytes: asNumber(record.runtimeSizeBytes),
    expectedDownloadBytes: asNumber(record.expectedDownloadBytes),
    embeddingCacheSizeBytes: asNumber(record.embeddingCacheSizeBytes),
    embeddingCacheEntries: asNumber(record.embeddingCacheEntries),
    totalDiskUsageBytes: asNumber(record.totalDiskUsageBytes),
    executionProvider: asString(record.executionProvider),
    platformSupported: Boolean(record.platformSupported),
  };
}

function normalizeLastPanicSummary(raw: unknown): LastPanicSummary | null {
  if (!raw || typeof raw !== 'object') {
    return null;
  }

  const record = raw as Record<string, unknown>;
  const message = sanitizeOptionalText(asString(record.message)) ?? '';
  const timestamp = asString(record.timestamp);
  const location = sanitizeOptionalText(asString(record.location)) ?? '';
  if (!message && !timestamp && !location) {
    return null;
  }

  return {
    timestamp,
    version: asString(record.version),
    thread: asString(record.thread),
    location,
    message,
    backtracePreview: sanitizeOptionalText(asString(record.backtracePreview)) ?? '',
  };
}

export function normalizeDiagnosticsLogsPayload(raw: unknown): {
  backendTail: string[];
  lastPanic: LastPanicSummary | null;
  settingsQuarantineNotice: string | null;
} {
  if (!raw || typeof raw !== 'object') {
    return { backendTail: [], lastPanic: null, settingsQuarantineNotice: null };
  }

  const record = raw as Record<string, unknown>;
  const backendTail = Array.isArray(record.recentLines)
    ? record.recentLines
        .filter((line): line is string => typeof line === 'string')
        .map((line) => sanitizeLogText(line))
    : [];

  return {
    backendTail,
    lastPanic: normalizeLastPanicSummary(record.lastPanic),
    settingsQuarantineNotice: sanitizeOptionalText(
      typeof record.settingsQuarantineNotice === 'string' ? record.settingsQuarantineNotice : null
    ),
  };
}

export function buildDiagnosticsSnapshot(
  options: BuildDiagnosticsSnapshotOptions
): DiagnosticsSnapshot {
  const collectedAt = options.collectedAt ?? new Date();
  const persistedMarkedFolders = options.settings.persistedMarkedFolders ?? [];
  const persistedMarkedPathsTotal = persistedMarkedFolders.reduce(
    (sum, folder) => sum + (Array.isArray(folder.markedPaths) ? folder.markedPaths.length : 0),
    0
  );
  const normalizedBackendLogs = normalizeDiagnosticsLogsPayload(options.logs?.backendLogs);

  return {
    nativeMedia: options.nativeMedia ?? null,
    schemaVersion: 1,
    collectedAt: collectedAt.toISOString(),
    app: {
      name: 'LightFrame',
      version: packageJson.version,
      mode: import.meta.env.MODE,
      platform: runtimePlatform(),
      userAgent: navigator.userAgent,
      language: navigator.language,
      devicePixelRatio: window.devicePixelRatio,
      windowLabel: options.windowLabel,
    },
    viewer: options.viewer,
    settings: {
      theme: options.settings.theme,
      performanceMode: options.settings.performanceMode,
      defaultFitMode: options.settings.defaultFitMode,
      mouseWheelBehavior: options.settings.mouseWheelBehavior,
      sortOrder: options.settings.sortOrder,
      showThumbnails: options.settings.showThumbnails,
      autoRefreshFolder: options.settings.autoRefreshFolder,
      rememberWindowBounds: options.settings.rememberWindowBounds,
      promptProjectorGridOnOpen: options.settings.promptProjectorGridOnOpen,
      openProjectorInGridView: options.settings.openProjectorInGridView,
      slideshowIntervalSeconds: options.settings.slideshowIntervalSeconds,
      slideshowDirection: options.settings.slideshowDirection,
      loopSlideshow: options.settings.loopSlideshow,
      shuffleSlideshow: options.settings.shuffleSlideshow,
      autoFullscreenOnSlideshow: options.settings.autoFullscreenOnSlideshow,
      savedViewPresets: options.settings.savedViewPresets,
      recentFoldersCount: options.settings.recentFolders.length,
      quickDestinationsCount: options.settings.quickDestinations.length,
      externalEditorConfigured: Boolean(options.settings.externalEditorPath),
      windowBoundsByDisplayCount: Object.keys(options.settings.windowBoundsByDisplay).length,
      persistedMarkedFoldersCount: persistedMarkedFolders.length,
      persistedMarkedPathsTotal,
    },
    stores: options.stores ? sanitizeStoresState(options.stores) : createDefaultStoresState(),
    aiStatus: normalizeDiagnosticsAiStatus(options.aiStatus),
    logs: {
      frontendEntries: options.logs?.frontendEntries ?? [],
      backendTail: normalizedBackendLogs.backendTail,
      lastPanic: normalizedBackendLogs.lastPanic,
      settingsQuarantineNotice: normalizedBackendLogs.settingsQuarantineNotice,
    },
    currentImageMetadata: options.currentImageMetadata,
    codecHealth: options.codecHealth,
    probeErrors: options.probeErrors ?? {},
    telemetry: options.telemetry,
  };
}

export function serializeDiagnosticsSnapshot(snapshot: DiagnosticsSnapshot): string {
  return `${JSON.stringify(snapshot, null, 2)}\n`;
}

function formatCrashErrorSection(error: unknown, componentStack?: string | null): string[] {
  if (error === undefined && !componentStack) {
    return [];
  }

  const lines: string[] = ['', '== Uncaught Frontend Error =='];
  if (error instanceof Error) {
    lines.push(`Message: ${sanitizeLogText(error.message || error.name)}`);
    if (error.stack) {
      lines.push('Stack:');
      lines.push(sanitizeLogText(error.stack));
    }
  } else if (error !== undefined) {
    lines.push(`Message: ${sanitizeLogText(String(error))}`);
  }

  const sanitizedComponentStack = sanitizeOptionalText(componentStack);
  if (sanitizedComponentStack) {
    lines.push('Component Stack:');
    lines.push(sanitizedComponentStack);
  }
  return lines;
}

function formatCrashPanicSection(lastPanic: LastPanicSummary | null): string[] {
  if (!lastPanic) {
    return ['', '== Last Rust Panic ==', 'None recorded'];
  }

  const lines = [
    '',
    '== Last Rust Panic ==',
    `Timestamp: ${lastPanic.timestamp || 'unknown'}`,
    `Version: ${lastPanic.version || 'unknown'}`,
    `Thread: ${lastPanic.thread || 'unknown'}`,
    `Location: ${lastPanic.location || 'unknown'}`,
    `Message: ${lastPanic.message || 'unknown'}`,
  ];
  if (lastPanic.backtracePreview) {
    lines.push('Backtrace Preview:');
    lines.push(lastPanic.backtracePreview);
  }
  return lines;
}

function formatCrashStoresSection(stores: DiagnosticsStoresState): string[] {
  const lines = [
    '',
    '== Store States ==',
    `Settings: load=${stores.settings.loadStatus}${stores.settings.loadError ? ` (${stores.settings.loadError})` : ''}, save=${stores.settings.saveStatus}${stores.settings.saveError ? ` (${stores.settings.saveError})` : ''}`,
    `Curation: load=${stores.curation.loadStatus}${stores.curation.loadError ? ` (${stores.curation.loadError})` : ''}, mutation=${stores.curation.mutationStatus}${stores.curation.mutationError ? ` (${stores.curation.mutationError})` : ''}${stores.curation.failedOperationKind ? ` [${stores.curation.failedOperationKind}]` : ''}`,
    `EditQueue: running=${stores.editQueue.isRunning}, queued=${stores.editQueue.queuedCount}, active=${stores.editQueue.runningCount}, completed=${stores.editQueue.completedCount}, failed=${stores.editQueue.failedCount}, canceled=${stores.editQueue.canceledCount}`,
  ];
  if (stores.editQueue.failedErrors.length > 0) {
    lines.push(`EditQueue Errors: ${stores.editQueue.failedErrors.join(' | ')}`);
  }
  return lines;
}

function formatCrashAiSection(aiStatus: AiStatus | null): string[] {
  if (!aiStatus) {
    return ['', '== AI Status ==', 'Unavailable'];
  }

  return [
    '',
    '== AI Status ==',
    `Ready: ${aiStatus.ready} (provider=${aiStatus.executionProvider || 'unknown'}, modelInstalled=${aiStatus.modelInstalled}, runtimeInstalled=${aiStatus.runtimeInstalled})`,
    `Model Path: ${aiStatus.modelPath ?? 'none'}`,
    `Runtime Path: ${aiStatus.runtimePath ?? 'none'}`,
  ];
}

function formatCrashTelemetrySection(
  telemetry: PerformanceTelemetrySnapshot | null | undefined
): string[] {
  if (!telemetry) {
    return ['', '== Telemetry ==', 'Unavailable'];
  }

  return [
    '',
    '== Telemetry ==',
    `Enabled: ${telemetry.enabled}`,
    `Startup: ${telemetry.sessionSummary.startup ?? 'pending'}`,
    `Folder Open: ${telemetry.sessionSummary.folderOpen ?? 'none'}`,
    `Caches: thumb hits=${telemetry.caches.thumbnail.hits}/${telemetry.caches.thumbnail.misses}, preview hits=${telemetry.caches.previewAssets.hits}/${telemetry.caches.previewAssets.misses}, full hits=${telemetry.caches.fullAssets.hits}/${telemetry.caches.fullAssets.misses}`,
    `Queues: thumbDepth=${telemetry.queues.thumbnailQueueDepth}, imageWorkDepth=${telemetry.queues.imageWorkQueueDepth}, dropped=${telemetry.queues.imageWorkDroppedQueued}`,
  ];
}

function formatCrashLogsSection(clientLogs: ClientLogEntry[], backendTail: string[]): string[] {
  const lines: string[] = ['', `== Recent Frontend Logs (${clientLogs.length}) ==`];
  const recentFrontend = clientLogs.slice(-50);
  if (recentFrontend.length === 0) {
    lines.push('None');
  } else {
    for (const entry of recentFrontend) {
      lines.push(
        `[${entry.timestamp}] [${entry.level.toUpperCase()}] [${entry.source}] ${entry.message}`
      );
      if (entry.stack) {
        lines.push(entry.stack);
      }
    }
  }

  lines.push('', `== Recent Backend Logs (${backendTail.length}) ==`);
  if (backendTail.length === 0) {
    lines.push('None');
  } else {
    lines.push(...backendTail.slice(-100));
  }
  return lines;
}

export function buildCrashReportText(options: BuildCrashReportOptions): string {
  const collectedAt = options.collectedAt ?? new Date();
  const normalizedLogs = normalizeDiagnosticsLogsPayload(options.backendLogs);
  const normalizedAi = normalizeDiagnosticsAiStatus(options.aiStatus);
  const stores = options.stores ? sanitizeStoresState(options.stores) : createDefaultStoresState();
  const clientLogs = options.clientLogs ?? [];

  const header = [
    'LightFrame Crash Report',
    `Collected: ${collectedAt.toISOString()}`,
    `App: LightFrame ${packageJson.version} (${import.meta.env.MODE})`,
    `Window: ${options.windowLabel ?? 'unknown'}`,
    `Platform: ${runtimePlatform()}`,
  ];

  const quarantineLines = normalizedLogs.settingsQuarantineNotice
    ? ['', '== Settings Quarantine Notice ==', normalizedLogs.settingsQuarantineNotice]
    : [];

  return `${[
    ...header,
    ...formatCrashErrorSection(options.error, options.componentStack),
    ...formatCrashPanicSection(normalizedLogs.lastPanic),
    ...quarantineLines,
    ...formatCrashStoresSection(stores),
    ...formatCrashAiSection(normalizedAi),
    ...formatCrashTelemetrySection(options.telemetry),
    ...formatCrashLogsSection(clientLogs, normalizedLogs.backendTail),
  ].join('\n')}\n`;
}

export function buildDiagnosticsFileName(collectedAt = new Date()): string {
  const isoStamp = collectedAt
    .toISOString()
    .replace(/[:]/g, '-')
    .replace(/\.\d{3}Z$/, 'Z');
  return `lightframe-diagnostics-${isoStamp}.json`;
}

export async function copyDiagnosticsText(text: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(text);
    return;
  }

  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.setAttribute('readonly', 'true');
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  textarea.setSelectionRange(0, textarea.value.length);

  try {
    document.execCommand('copy');
  } finally {
    document.body.removeChild(textarea);
  }
}
