import {
  convertFileSrc as tauriConvertFileSrc,
  invoke as tauriInvoke,
  type InvokeArgs,
} from '@tauri-apps/api/core';
import { emit, listen, type UnlistenFn } from '@tauri-apps/api/event';
import { WebviewWindow } from '@tauri-apps/api/webviewWindow';
import {
  availableMonitors,
  currentMonitor,
  PhysicalPosition,
  PhysicalSize,
  type Monitor,
} from '@tauri-apps/api/window';
import { openUrl } from '@tauri-apps/plugin-opener';
import {
  imageReference,
  folderReference,
  refreshFolderSession,
  getFolderSession,
  reportSessionError,
  grantDestination,
  grantExternalEditor,
} from './folderSession';
import type { ImageReference, ResourceGrant } from './folderSession';
import type { ImageFile, ImageMetadata } from '../types/image';
import type { ImageCuration } from '../types/curation';
import type { AppSettings, PersistedMarkedFolder } from '../types/settings';
import { persistedMarkedFoldersToRust, settingsFromRust, settingsToRust } from '../types/settings';
import { projectorWindowTitle } from './windowTitle';
import { invokeNativeMedia, type MediaWorkContext } from './nativeMedia';

async function invoke<T>(command: string, args?: InvokeArgs): Promise<T> {
  try {
    return await (args === undefined ? tauriInvoke<T>(command) : tauriInvoke<T>(command, args));
  } catch (error) {
    if (args && typeof args === 'object' && 'sessionId' in args)
      reportSessionError(args.sessionId, error);
    throw error;
  }
}

export interface ExifData {
  make?: string;
  model?: string;
  software?: string;
  date_time?: string;
  f_number?: number;
  exposure_time?: string;
  iso?: number;
  focal_length?: string;
  raw: Record<string, string>;
}

export interface ImageCaption {
  text: string;
  sidecar_path: string;
  extension: 'txt' | 'caption' | (string & {});
}

export interface EmbeddedComfyMetadata {
  prompt_json: string | null;
  workflow_json: string | null;
  source: string;
}

export interface CropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface GeneratedImageAsset {
  file_path: string;
  cache_key: string;
  media_path?: string | null;
  width?: number | null;
  height?: number | null;
  file_size_bytes?: number | null;
}

export interface ThumbnailMetricsResult {
  path: string;
  sharpnessScore: number;
  dhash: string;
}

export interface AnimationInfo {
  isAnimated: boolean;
  frameCount: number;
  durationsMs: number[];
}

interface GeneratedCacheBucket {
  scope: string;
  path: string;
  fileCount: number;
  sizeBytes: number;
}

interface GeneratedCacheSummary {
  buckets: GeneratedCacheBucket[];
  totalFileCount: number;
  totalSizeBytes: number;
  rawNativeFailureCount: number;
}

interface GeneratedAssetRuntimeStats {
  nativePreviewTiming: GeneratedAssetRuntimeTiming;
  rustPreviewTiming: GeneratedAssetRuntimeTiming;
  placeholderPreviewTiming: GeneratedAssetRuntimeTiming;
  nativeTileTiming: GeneratedAssetRuntimeTiming;
  rustTileTiming: GeneratedAssetRuntimeTiming;
  thumbnailCacheHits: number;
  previewCacheHits: number;
  tileCacheHits: number;
  nativeThumbnailGenerations: number;
  nativePreviewGenerations: number;
  rustThumbnailGenerations: number;
  rustPreviewGenerations: number;
  jpegReducedThumbnailDecodes: number;
  jpegReducedPreviewDecodes: number;
  jpegFullDecodes: number;
  jpegFallbackDecodes: number;
  jpegReducedMaxOutputWidth: number;
  jpegReducedMaxOutputHeight: number;
  jpegFullMaxOutputWidth: number;
  jpegFullMaxOutputHeight: number;
  placeholderThumbnailGenerations: number;
  placeholderPreviewGenerations: number;
  tileGenerations: number;
  resourcePolicyRejections: number;
}

interface GeneratedAssetRuntimeTiming {
  sampleCount: number;
  totalMs: number;
  maxMs: number;
}

interface CodecHealthEntry {
  label: string;
  extensions: string[];
  metadataBackend: string;
  thumbnailBackend: string;
  detailBackend: string;
  nativeDecoderAvailable: boolean | null;
  nativeDecoderNames: string[];
  nativeSupportedExtensions: string[];
  nativeMissingExtensions: string[];
  nativeError?: string | null;
  status: string;
  note: string;
}

export interface CodecHealthReport {
  platform: string;
  entries: CodecHealthEntry[];
  generatedCache: GeneratedCacheSummary;
  runtimeStats: GeneratedAssetRuntimeStats;
}

export type GeneratedCacheCommandScope =
  'all' | 'thumbnails' | 'previews' | 'tiles' | 'animationFrames';

export interface ImageCurationUpdate {
  filePath: string;
  favorite: boolean;
  rating: number;
}

interface ImageTransferSuccess {
  sourcePath: string;
  targetPath: string;
}

interface ImageTransferFailure {
  sourcePath: string;
  error: string;
}

interface ImageTransferResult {
  successes: ImageTransferSuccess[];
  failures: ImageTransferFailure[];
}

export type FolderWatcherChangeKind = 'added' | 'removed' | 'modified' | 'renamed';

export interface FolderWatcherChange {
  kind: FolderWatcherChangeKind;
  path: string;
  oldPath?: string | null;
  image?: ImageFile | null;
}

export interface FolderWatcherPayload {
  folderPath: string;
  changes: FolderWatcherChange[];
  requiresFullRefresh: boolean;
}

const FOLDER_WATCHER_EVENT = 'folder-watcher-changed';

/** Prevent the display from sleeping while a slideshow is running. */
export async function acquireSlideshowDisplayInhibition(): Promise<void> {
  return invoke('acquire_slideshow_display_inhibition');
}

/** Release the slideshow display-sleep inhibition. */
export async function releaseSlideshowDisplayInhibition(): Promise<void> {
  return invoke('release_slideshow_display_inhibition');
}

/** Refresh the Windows taskbar Jump List with recent folders. */
export async function updateRecentFoldersJumpList(
  recentFolders: Array<{ path: string; label: string; openedAt: number }>
): Promise<string[]> {
  return invoke<string[]>('update_recent_folders_jump_list', {
    recentFolders: recentFolders.map((folder) => ({
      path: folder.path,
      label: folder.label,
      opened_at: folder.openedAt,
    })),
  });
}

/** Watch a folder and emit debounced change payloads */
export async function watchFolder(folderPath: string, watchId: string): Promise<void> {
  return invoke('watch_folder', { sessionId: folderReference(folderPath), watchId });
}

/** Stop watching the active folder */
export async function unwatchFolder(watchId?: string): Promise<void> {
  return invoke('unwatch_folder', { watchId });
}

/** Listen for debounced active-folder watcher updates */
export async function listenToFolderWatcherChanges(
  onChange: (payload: FolderWatcherPayload) => void
): Promise<UnlistenFn> {
  return listen<FolderWatcherPayload>(FOLDER_WATCHER_EVENT, (event) => onChange(event.payload));
}

/** Compatibility adapter: refresh an already authorized folder session. */
export async function scanFolder(folderPath: string): Promise<ImageFile[]> {
  return refreshFolderIndex(folderPath);
}

/** Compatibility adapter: read the already authorized session snapshot. */
export async function readFolderIndex(folderPath: string): Promise<ImageFile[]> {
  return (await getFolderSession(folderReference(folderPath))).images;
}

/** Refresh a folder from disk and update the persistent folder index */
export async function refreshFolderIndex(folderPath: string): Promise<ImageFile[]> {
  const sessionId = folderReference(folderPath);
  const snapshot = await refreshFolderSession(sessionId);
  return snapshot.images;
}

/** Get metadata (dimensions, format, file size) for an image */
export async function getImageMetadata(
  filePath: string,
  context?: MediaWorkContext
): Promise<ImageMetadata> {
  return invokeNativeMedia<ImageMetadata>(
    'get_image_metadata',
    { ...imageReference(filePath) },
    { priority: 'current-metadata', ...context }
  );
}

/** Read a same-basename LoRA caption sidecar (`.txt`, then `.caption`) when present. */
export async function getImageCaption(
  filePath: string,
  context?: MediaWorkContext
): Promise<ImageCaption | null> {
  return invokeNativeMedia<ImageCaption | null>(
    'get_image_caption',
    { ...imageReference(filePath) },
    { priority: 'current-metadata', ...context }
  );
}

/** Read bounded ComfyUI Prompt/workflow text from PNG metadata without decoding image pixels. */
export async function getEmbeddedComfyMetadata(
  filePath: string,
  context?: MediaWorkContext
): Promise<EmbeddedComfyMetadata> {
  return invokeNativeMedia<EmbeddedComfyMetadata>(
    'get_embedded_comfy_metadata',
    { ...imageReference(filePath) },
    { priority: 'current-metadata', ...context }
  );
}

/** Read codec and generated-cache diagnostics */
export async function getCodecHealth(): Promise<CodecHealthReport> {
  return invoke<CodecHealthReport>('get_codec_health');
}

/** Clear generated preview/thumbnail/tile cache files */
export async function clearGeneratedImageCache(
  scope: GeneratedCacheCommandScope
): Promise<GeneratedCacheSummary> {
  return invokeNativeMedia<GeneratedCacheSummary>(
    'clear_generated_image_cache',
    { scope },
    { priority: 'background-preload' }
  );
}

/** Clear native decode negative cache so codecs are retried */
export async function retryNativeCodecs(): Promise<number> {
  return invoke<number>('retry_native_codecs');
}

export type WebviewMemoryTarget = 'normal' | 'low';

/** Trim idle in-memory native media caches when the window is backgrounded. */
export async function trimIdleMediaCaches(): Promise<void> {
  return invoke('trim_idle_media_caches');
}

/** Hint WebView2 to release or restore working-set memory usage level. */
export async function setWebviewMemoryUsageTarget(target: WebviewMemoryTarget): Promise<void> {
  return invoke('set_webview_memory_usage_target', { target });
}

/** Generate a downscaled preview image and return a cached file-backed asset */
export async function getPreviewImage(
  filePath: string,
  maxDimension: number,
  invalidationBust?: number,
  context?: MediaWorkContext
): Promise<GeneratedImageAsset> {
  return invokeNativeMedia<GeneratedImageAsset>(
    'get_preview_image',
    {
      ...imageReference(filePath),
      maxDimension,
      invalidationBust,
    },
    context
  );
}

/** Generate a cached native-resolution viewport tile for a large image */
export async function getImageTile(
  filePath: string,
  sourceWidth: number,
  sourceHeight: number,
  tileSize: number,
  tileX: number,
  tileY: number,
  context?: MediaWorkContext
): Promise<GeneratedImageAsset> {
  return invokeNativeMedia<GeneratedImageAsset>(
    'get_image_tile',
    {
      ...imageReference(filePath),
      sourceWidth,
      sourceHeight,
      tileSize,
      tileX,
      tileY,
    },
    { priority: 'current-full', ...context }
  );
}

/** Read persisted application settings */
export async function readSettings(): Promise<AppSettings> {
  const raw = await invoke<Record<string, unknown>>('read_settings');
  return settingsFromRust(raw);
}

/** Write application settings to disk (marked selections live in marked-selections.json) */
export async function writeSettings(settings: AppSettings): Promise<void> {
  return invoke('write_settings', {
    settings: { ...settingsToRust(settings), persisted_marked_folders: [] },
  });
}

/** Write persisted marked folder selections to dedicated storage */
export async function writeMarkedSelections(folders: PersistedMarkedFolder[]): Promise<void> {
  return invoke('write_marked_selections', {
    folders: persistedMarkedFoldersToRust(folders),
  });
}

/** Save a diagnostics snapshot JSON file */
export async function saveDiagnosticsSnapshot(content: string): Promise<boolean> {
  return invoke('save_diagnostics_snapshot', { content });
}

export type ClientLogLevel = 'error' | 'warn' | 'info';

export interface LogClientEventPayload {
  level: ClientLogLevel;
  source: string;
  message: string;
  context?: string | null;
}

export interface LastPanicSummary {
  timestamp: string;
  version: string;
  thread: string;
  location: string;
  message: string;
  backtracePreview: string;
}

export interface DiagnosticsLogsPayload {
  logDir?: string | null;
  recentLines: string[];
  lastPanic: LastPanicSummary | null;
  settingsQuarantineNotice?: string | null;
}

/** Forward a sanitized frontend log event to the Rust rotating log file */
export async function logClientEvent(payload: LogClientEventPayload): Promise<void> {
  return invoke<void>('log_client_event', {
    level: payload.level,
    source: payload.source,
    message: payload.message,
    context: payload.context ?? null,
  });
}

/** Read bounded recent Rust log lines and last panic summary for Diagnostics */
export async function getDiagnosticsLogs(maxLines?: number): Promise<DiagnosticsLogsPayload> {
  return invoke<DiagnosticsLogsPayload>('get_diagnostics_logs', {
    maxLines: maxLines ?? null,
  });
}

/** Open the application logs folder in the OS file manager */
export async function openLogsFolder(): Promise<void> {
  return invoke<void>('open_logs_folder');
}

/** Read curation metadata only for the supplied active-folder or startup paths. */
export async function readCurationMetadataForPaths(
  filePaths: string[]
): Promise<Record<string, ImageCuration>> {
  if (!filePaths.length) return {};
  const refs = filePaths.map(imageReference);
  const sessionId = refs[0].sessionId;
  if (refs.some((ref) => ref.sessionId !== sessionId))
    throw new Error('Images must share a session');
  return invoke<Record<string, ImageCuration>>('read_curation_metadata_for_paths', {
    sessionId,
    imageIds: refs.map((ref) => ref.imageId),
  });
}

/** Write favorite/rating metadata for a single image path */
export async function writeImageCuration(
  filePath: string,
  favorite: boolean,
  rating: number
): Promise<void> {
  return invoke('write_image_curation', { ...imageReference(filePath), favorite, rating });
}

/** Write favorite/rating metadata for multiple image paths in one backend pass */
export async function writeImageCurationBatch(updates: ImageCurationUpdate[]): Promise<void> {
  if (updates.length === 0) {
    return;
  }

  const refs = updates.map((update) => ({
    ...imageReference(update.filePath),
    favorite: update.favorite,
    rating: update.rating,
  }));
  const sessionId = refs[0].sessionId;
  if (refs.some((ref) => ref.sessionId !== sessionId))
    throw new Error('Images must share a session');
  return invoke('write_image_curation_batch', {
    sessionId,
    updates: refs.map(({ imageId, favorite, rating }) => ({ imageId, favorite, rating })),
  });
}

/** Remove curation metadata for a single image path */
export async function clearImageCuration(filePath: string): Promise<void> {
  return invoke('clear_image_curation', { ...imageReference(filePath) });
}

/** Move a file to the OS trash / recycle bin */
export async function moveToTrash(filePath: string): Promise<void> {
  return invoke('move_to_trash', { ...imageReference(filePath) });
}

/** Copy or move multiple image files into a destination folder in one backend task */
export async function transferImagesToFolder(
  filePaths: string[],
  destinationFolder: string,
  mode: 'copy' | 'move',
  destinationGrant?: ResourceGrant
): Promise<ImageTransferResult> {
  const refs = filePaths.map(imageReference);
  if (!refs.length) return { successes: [], failures: [] };
  if (refs.some((ref) => ref.sessionId !== refs[0].sessionId))
    throw new Error('Images must share a session');
  const grant = destinationGrant ?? (await grantDestination(destinationFolder));
  if (!grant) throw new Error('Destination selection canceled');
  return invoke<ImageTransferResult>('transfer_images_to_folder', {
    sessionId: refs[0].sessionId,
    imageIds: refs.map((ref) => ref.imageId),
    destinationGrantId: grant.grantId,
    mode,
  });
}

/** Copy an image file to the OS clipboard */
export async function copyImageToClipboard(filePath: string): Promise<void> {
  return invokeNativeMedia(
    'copy_image_to_clipboard',
    { ...imageReference(filePath) },
    { priority: 'explicit-edit' }
  );
}

/** Extract EXIF metadata from an image file */
export async function getExifMetadata(
  filePath: string,
  context?: MediaWorkContext
): Promise<ExifData> {
  return invokeNativeMedia<ExifData>(
    'get_exif_metadata',
    { ...imageReference(filePath) },
    { priority: 'current-metadata', ...context }
  );
}

/** Rotate an image file on disk and save it */
export async function saveRotatedImage(filePath: string, rotationDegrees: number): Promise<void> {
  return invokeNativeMedia(
    'save_rotated_image',
    { ...imageReference(filePath), rotationDegrees },
    { priority: 'explicit-edit' }
  );
}

/** Save a cropped copy of an image without overwriting the original */
export async function saveCroppedCopy(
  filePath: string | ImageReference,
  cropRect: CropRect,
  outputPath: ResourceGrant,
  rotationDegrees?: number
): Promise<void> {
  return invokeNativeMedia(
    'save_cropped_copy',
    {
      ...(typeof filePath === 'string' ? imageReference(filePath) : filePath),
      cropRect,
      destinationGrantId: outputPath.grantId,
      fileName: getFileName(outputPath.path),
      rotationDegrees,
    },
    { priority: 'explicit-edit' }
  );
}

/** Save a high-quality scaled copy of an image without overwriting the original */
export async function saveScaledCopy(
  filePath: string | ImageReference,
  outputPath: ResourceGrant,
  width: number,
  height: number,
  smoothing: number,
  sharpening: number
): Promise<void> {
  return invokeNativeMedia(
    'save_scaled_copy',
    {
      ...(typeof filePath === 'string' ? imageReference(filePath) : filePath),
      destinationGrantId: outputPath.grantId,
      fileName: getFileName(outputPath.path),
      width,
      height,
      smoothing,
      sharpening,
    },
    { priority: 'explicit-edit' }
  );
}

/** Overwrite an image with a cropped version after explicit confirmation */
export async function overwriteWithCrop(
  filePath: string,
  cropRect: CropRect,
  rotationDegrees?: number
): Promise<void> {
  return invokeNativeMedia(
    'overwrite_with_crop',
    { ...imageReference(filePath), cropRect, rotationDegrees },
    { priority: 'explicit-edit' }
  );
}

/** Get a small cached thumbnail asset for an image */
export async function getThumbnail(
  filePath: string,
  sizeBytes?: number,
  modifiedAt?: string,
  context?: MediaWorkContext
): Promise<GeneratedImageAsset> {
  void sizeBytes;
  void modifiedAt;
  return invokeNativeMedia<GeneratedImageAsset>(
    'get_thumbnail',
    { ...imageReference(filePath) },
    { priority: 'visible-thumbnail', ...context }
  );
}

/** Compute sharpness and perceptual dHash metrics for a batch of session images */
export async function getThumbnailMetricsBatch(
  filePaths: string[]
): Promise<ThumbnailMetricsResult[]> {
  if (!filePaths.length) return [];
  const refs = filePaths.map(imageReference);
  const sessionId = refs[0].sessionId;
  if (refs.some((ref) => ref.sessionId !== sessionId)) {
    throw new Error('Images must share a session');
  }
  return invoke<ThumbnailMetricsResult[]>('get_thumbnail_metrics_batch', {
    sessionId,
    imageIds: refs.map((ref) => ref.imageId),
  });
}

/** Inspect whether an image is animated (GIF/WebP) and return frame count and durations */
export async function getAnimationInfo(filePath: string): Promise<AnimationInfo> {
  return invoke<AnimationInfo>('get_animation_info', { ...imageReference(filePath) });
}

/** Decode a single composited animation frame into the generated file cache */
export async function getAnimationFrame(filePath: string, frameIndex: number): Promise<string> {
  const asset = await invoke<GeneratedImageAsset>('get_animation_frame', {
    ...imageReference(filePath),
    frameIndex,
  });
  return generatedImageAssetToUrl(asset);
}

/** Search bounded .txt sidecar captions alongside images in the active session */
export async function searchFolderCaptions(sessionId: string, query: string): Promise<string[]> {
  return invoke<string[]>('search_folder_captions', { sessionId, query });
}

/** Reveal a file in the file manager (LightCommander when installed on Windows, with OS file manager fallback) */
export async function revealInExplorer(filePath: string): Promise<void> {
  return invoke('reveal_image', { ...imageReference(filePath) });
}

/** Open a folder in the file manager (LightCommander when installed on Windows, with OS file manager fallback) */
export async function revealFolderInFileManager(folderPath: string): Promise<void> {
  return invoke('reveal_folder', { sessionId: folderReference(folderPath) });
}

/** Open a file path in a specific external application */
export async function openInExternalApplication(
  filePath: string,
  applicationPath: string
): Promise<void> {
  const grant = await grantExternalEditor(applicationPath);
  if (!grant) return;
  return invoke('open_in_external_application', {
    ...imageReference(filePath),
    externalEditorGrantId: grant.grantId,
  });
}

function isSameMonitor(a: Monitor | null, b: Monitor): boolean {
  return (
    a?.name === b.name &&
    a.position.x === b.position.x &&
    a.position.y === b.position.y &&
    a.size.width === b.size.width &&
    a.size.height === b.size.height
  );
}

async function getProjectorMonitor(): Promise<Monitor | null> {
  const monitors = await availableMonitors();
  if (monitors.length === 0) {
    return null;
  }

  if (monitors.length === 1) {
    return monitors[0] ?? null;
  }

  const activeMonitor = await currentMonitor();
  return monitors.find((monitor) => !isSameMonitor(activeMonitor, monitor)) ?? monitors[0] ?? null;
}

async function positionProjectorWindow(webview: WebviewWindow): Promise<void> {
  const monitor = await getProjectorMonitor();
  if (monitor) {
    await webview.setPosition(new PhysicalPosition(monitor.position.x, monitor.position.y));
    await webview.setSize(new PhysicalSize(monitor.size.width, monitor.size.height));
  }

  await webview.show();
  await webview.setFocus();
  await webview.setFullscreen(true);
}

function waitForProjectorCreation(webview: WebviewWindow): Promise<void> {
  return new Promise((resolve, reject) => {
    void webview.once('tauri://created', () => resolve());
    void webview.once('tauri://error', (event) => {
      reject(event.payload instanceof Error ? event.payload : new Error(String(event.payload)));
    });
  });
}

/** Open a secondary window for Projector Mode */
export async function openSecondaryWindow(): Promise<void> {
  const label = 'secondary';
  try {
    const existingWebview = await WebviewWindow.getByLabel(label);
    if (existingWebview) {
      await positionProjectorWindow(existingWebview);
      return;
    }

    const webview = new WebviewWindow(label, {
      title: projectorWindowTitle(),
      width: 800,
      height: 600,
      visible: false,
      focus: true,
    });

    await waitForProjectorCreation(webview);
    await positionProjectorWindow(webview);
  } catch (err) {
    console.error('Secondary window error:', err);
    throw err;
  }
}

export async function isSecondaryWindowOpen(): Promise<boolean> {
  return (await WebviewWindow.getByLabel('secondary')) !== null;
}

export async function closeSecondaryWindow(): Promise<void> {
  const webview = await WebviewWindow.getByLabel('secondary');
  if (!webview) {
    return;
  }

  try {
    await webview.setFullscreen(false);
  } catch (err) {
    console.warn('Failed to exit fullscreen before closing projector window:', err);
  }

  await webview.close();
}

export type StateSyncSource = 'main' | 'secondary';

/** Emit a sync event to update another window */
export async function emitStateSync(
  imagePath: string | null,
  source: StateSyncSource
): Promise<void> {
  return emit('state-sync', {
    ...(imagePath ? imageReference(imagePath) : { sessionId: null, imageId: null }),
    source,
  });
}

/** Notify another window that an authorized image's on-disk contents were invalidated */
export async function emitMediaInvalidated(
  imagePath: string,
  cacheBuster: number,
  source: StateSyncSource
): Promise<void> {
  return emit('media-invalidated', {
    ...imageReference(imagePath),
    cacheBuster,
    source,
  });
}

/** Ask the main window to send its current state */
export async function requestStateSync(): Promise<void> {
  return emit('state-sync-request');
}

/** Open Windows Default Apps settings */
export async function openSettings(): Promise<void> {
  // On Windows, ms-settings:defaultapps is the most reliable way to let users change defaults
  return openUrl('ms-settings:defaultapps');
}

/** Open a URL in the system's default browser */
export async function openUrlExternal(url: string): Promise<void> {
  return openUrl(url);
}

const MEDIA_PROTOCOL = 'lightframe-media';
const GENERATED_MEDIA_BUCKETS = new Set([
  'thumbnails',
  'previews',
  'tiles',
  'animation-frames',
  'temp-fallback',
]);

function mediaProtocolOrigin(): string {
  return tauriConvertFileSrc('', MEDIA_PROTOCOL).replace(/\/+$/, '');
}

function buildMediaProtocolUrl(segments: readonly string[]): string {
  const encodedPath = segments.map((segment) => encodeURIComponent(segment)).join('/');
  return `${mediaProtocolOrigin()}/${encodedPath}`;
}

function parseGeneratedMediaSegments(asset: GeneratedImageAsset): [string, string] {
  if (asset.media_path) {
    const parts = asset.media_path.replace(/^\/+/, '').split('/');
    if (
      parts.length === 3 &&
      parts[0] === 'generated' &&
      GENERATED_MEDIA_BUCKETS.has(parts[1]) &&
      parts[2]
    ) {
      return [parts[1], parts[2]];
    }
  }

  const normalized = asset.file_path.replace(/\\/g, '/');
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length >= 2) {
    const fileName = parts[parts.length - 1];
    const parent = parts[parts.length - 2];
    if (GENERATED_MEDIA_BUCKETS.has(parent)) {
      return [parent, fileName];
    }
    if (
      parent === 'lightframe-generated-assets' ||
      parent.startsWith('lightframe-generated-assets-test-')
    ) {
      return ['temp-fallback', fileName];
    }
  }

  throw new Error('Generated asset path is outside allowed media cache buckets');
}

/** Convert an authorized session image path to a session-scoped lightframe-media protocol URL */
export function convertFileSrc(path: string): string {
  const { sessionId, imageId } = imageReference(path);
  return buildMediaProtocolUrl(['session', sessionId, 'image', imageId]);
}

/** Convert a generated cached image asset into a lightframe-media URL with a stable cache-busting token */
export function generatedImageAssetToUrl(asset: GeneratedImageAsset): string {
  const [bucket, fileName] = parseGeneratedMediaSegments(asset);
  const url = new URL(buildMediaProtocolUrl(['generated', bucket, fileName]));
  url.searchParams.set('v', asset.cache_key);
  return url.toString();
}

/** Extract the parent directory from a file path */
export function getParentFolder(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const uncRootMatch = normalized.match(/^\/\/[^/]+\/[^/]+(?=\/|$)/);
  if (uncRootMatch) {
    if (normalized === uncRootMatch[0]) {
      return filePath;
    }

    const remainder = normalized.slice(uncRootMatch[0].length);
    const remainderSlash = remainder.lastIndexOf('/');
    if (remainderSlash <= 0) {
      return filePath.slice(0, uncRootMatch[0].length);
    }

    return filePath.slice(0, uncRootMatch[0].length + remainderSlash);
  }

  if (/^[A-Za-z]:\/$/.test(normalized) || normalized === '/') {
    return filePath;
  }

  const lastSlash = normalized.lastIndexOf('/');
  if (lastSlash === -1) return '.';
  if (lastSlash === 0) return filePath.slice(0, 1);
  if (lastSlash === 2 && normalized[1] === ':') {
    return filePath.slice(0, 3);
  }
  return filePath.slice(0, lastSlash);
}

/** Get just the filename from a full path */
export function getFileName(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  const lastSlash = normalized.lastIndexOf('/');
  return lastSlash === -1 ? filePath : filePath.substring(lastSlash + 1);
}

export type AiJobKind =
  | 'downloadModel'
  | 'findSimilar'
  | 'semanticSearch'
  | 'extractText'
  | 'findDuplicates'
  | 'autoTag'
  | 'rankBestShots'
  | 'detectFaces'
  | 'suggestSmartCrops'
  | 'removeBackground';
export type AiJobStatus = 'queued' | 'running' | 'completed' | 'cancelled' | 'failed';

export interface SimilarityMatch {
  path: string;
  score: number;
}

export interface DuplicateClusterMember {
  path: string;
  sharpnessScore: number;
  similarityToBest: number;
  isBest: boolean;
}

export interface DuplicateCluster {
  clusterId: number;
  bestPath: string;
  members: DuplicateClusterMember[];
}

export interface AutoTagScore {
  label: string;
  score: number;
}

export interface ImageAutoTags {
  path: string;
  tags: AutoTagScore[];
}

export interface BestShotScore {
  path: string;
  overallScore: number;
  aestheticScore: number;
  sharpnessScore: number;
  rank: number;
}

export interface DetectedFace {
  x: number;
  y: number;
  width: number;
  height: number;
  confidence: number;
  sharpnessScore: number;
}

export interface ImageFaceAnalysis {
  path: string;
  faceCount: number;
  faces: DetectedFace[];
  bestFaceSharpness: number;
  overallSharpness: number;
}

export interface SmartCropSuggestion {
  preset: 'free' | '1:1' | '4:3' | '3:2' | '16:9';
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  strategy: 'face' | 'saliency';
}

export interface AiJobSnapshot {
  jobId: string;
  kind: AiJobKind;
  status: AiJobStatus;
  phase: string;
  completed: number;
  total: number;
  sessionId?: string | null;
  revision?: number;
  message?: string | null;
  error?: string | null;
  targetPath?: string | null;
  query?: string | null;
  results?: SimilarityMatch[] | null;
  extractedText?: string | null;
  duplicateClusters?: DuplicateCluster[] | null;
  autoTags?: ImageAutoTags[] | null;
  bestShotScores?: BestShotScore[] | null;
  faceAnalyses?: ImageFaceAnalysis[] | null;
  smartCropSuggestions?: SmartCropSuggestion[] | null;
  cutoutPath?: string | null;
}

export interface AiJobStartResponse {
  jobId: string;
}

export interface AiStatus {
  ready: boolean;
  semanticSearchReady: boolean;
  faceDetectionReady: boolean;
  cutoutReady: boolean;
  modelInstalled: boolean;
  textModelInstalled: boolean;
  tokenizerInstalled: boolean;
  faceModelInstalled: boolean;
  cutoutModelInstalled: boolean;
  runtimeInstalled: boolean;
  modelId: string;
  modelName: string;
  modelPath?: string | null;
  runtimePath?: string | null;
  modelSizeBytes: number;
  runtimeSizeBytes: number;
  expectedDownloadBytes: number;
  embeddingCacheSizeBytes: number;
  embeddingCacheEntries: number;
  totalDiskUsageBytes: number;
  executionProvider: string;
  platformSupported: boolean;
}

const AI_JOB_UPDATE_EVENT = 'ai-job-update';

export async function getAiStatus(): Promise<AiStatus> {
  return invoke<AiStatus>('get_ai_status');
}

export async function getAiJobs(): Promise<AiJobSnapshot[]> {
  return invoke<AiJobSnapshot[]>('get_ai_jobs');
}

export async function cancelAiJob(jobId: string): Promise<boolean> {
  return invoke<boolean>('cancel_ai_job', { jobId });
}

export async function downloadAiModel(): Promise<AiJobStartResponse> {
  return invoke<AiJobStartResponse>('download_ai_model');
}

export async function deleteAiModel(): Promise<AiStatus> {
  return invoke<AiStatus>('delete_ai_model');
}

export async function clearAiEmbeddingCache(): Promise<AiStatus> {
  return invoke<AiStatus>('clear_ai_embedding_cache');
}

function resolveSessionCandidateImageIds(
  sessionId: string,
  candidatePaths?: string[]
): string[] | undefined {
  if (!candidatePaths || candidatePaths.length === 0) {
    return undefined;
  }
  return candidatePaths
    .map((path) => {
      try {
        const ref = imageReference(path);
        return ref.sessionId === sessionId ? ref.imageId : null;
      } catch {
        return null;
      }
    })
    .filter((id): id is string => id !== null);
}

export async function findSimilarImages(
  targetPath: string,
  candidatePaths?: string[]
): Promise<AiJobStartResponse> {
  const targetRef = imageReference(targetPath);
  const candidateImageIds = resolveSessionCandidateImageIds(targetRef.sessionId, candidatePaths);

  return invoke<AiJobStartResponse>('find_similar_images', {
    sessionId: targetRef.sessionId,
    targetImageId: targetRef.imageId,
    candidateImageIds,
  });
}

export async function searchImagesByText(
  sessionId: string,
  query: string,
  candidatePaths?: string[]
): Promise<AiJobStartResponse> {
  const candidateImageIds = resolveSessionCandidateImageIds(sessionId, candidatePaths);

  return invoke<AiJobStartResponse>('search_images_by_text', {
    sessionId,
    query,
    candidateImageIds,
  });
}

export async function extractTextFromImage(targetPath: string): Promise<AiJobStartResponse> {
  const targetRef = imageReference(targetPath);
  return invoke<AiJobStartResponse>('extract_text_from_image', {
    sessionId: targetRef.sessionId,
    targetImageId: targetRef.imageId,
  });
}

export async function findDuplicateClusters(
  sessionId: string,
  minSimilarity?: number,
  candidatePaths?: string[]
): Promise<AiJobStartResponse> {
  const candidateImageIds = resolveSessionCandidateImageIds(sessionId, candidatePaths);

  return invoke<AiJobStartResponse>('find_duplicate_clusters', {
    sessionId,
    candidateImageIds,
    minSimilarity,
  });
}

export async function autoTagImages(
  sessionId: string,
  candidatePaths?: string[]
): Promise<AiJobStartResponse> {
  const candidateImageIds = resolveSessionCandidateImageIds(sessionId, candidatePaths);

  return invoke<AiJobStartResponse>('auto_tag_images', {
    sessionId,
    candidateImageIds,
  });
}

export async function rankBestShots(
  sessionId: string,
  candidatePaths?: string[]
): Promise<AiJobStartResponse> {
  const candidateImageIds = resolveSessionCandidateImageIds(sessionId, candidatePaths);

  return invoke<AiJobStartResponse>('rank_best_shots', {
    sessionId,
    candidateImageIds,
  });
}

export async function detectFaces(
  sessionId: string,
  candidatePaths?: string[]
): Promise<AiJobStartResponse> {
  const candidateImageIds = resolveSessionCandidateImageIds(sessionId, candidatePaths);

  return invoke<AiJobStartResponse>('detect_faces', {
    sessionId,
    candidateImageIds,
  });
}

export async function suggestSmartCrops(imagePath: string): Promise<AiJobStartResponse> {
  const targetRef = imageReference(imagePath);
  return invoke<AiJobStartResponse>('suggest_smart_crops', {
    sessionId: targetRef.sessionId,
    targetImageId: targetRef.imageId,
  });
}

export async function removeImageBackground(imagePath: string): Promise<AiJobStartResponse> {
  const targetRef = imageReference(imagePath);
  return invoke<AiJobStartResponse>('remove_image_background', {
    sessionId: targetRef.sessionId,
    targetImageId: targetRef.imageId,
  });
}

export async function listenToAiJobUpdates(
  onUpdate: (snapshot: AiJobSnapshot) => void
): Promise<UnlistenFn> {
  return listen<AiJobSnapshot>(AI_JOB_UPDATE_EVENT, (event) => onUpdate(event.payload));
}
