use crate::generated_cache_maintenance::{
    ensure_cache_root, invalidate_cache_accounting, record_cache_write, RetainedCache,
    MAX_CACHE_BYTES, MAX_CACHE_ENTRIES,
};
use crate::image_resource_policy::{self, OperationClass};
use crate::native_codecs;
use crate::path_normalization::normalize_path_for_key;
use image::metadata::Orientation;
use image::{DynamicImage, GenericImageView, ImageDecoder, ImageEncoder, ImageReader};
use libjpeg_turbo_rs::{CropRegion, Subsampling};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
#[cfg(test)]
use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex, OnceLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

const THUMBNAIL_SIZE: u32 = 160;
const THUMBNAIL_CACHE_VERSION: &str = "thumb-v4";
const PREVIEW_CACHE_VERSION: &str = "preview-v2";
const TILE_CACHE_VERSION: &str = "tile-v2";
const MIN_TILE_SIZE: u32 = 128;
const MAX_TILE_SIZE: u32 = 2_048;
const TILE_SOURCE_CACHE_VERSION: &str = "tile-source-v1";
const LOW_MEMORY_TILE_SOURCE_CACHE_BYTES: u64 = 64 * 1024 * 1024;
const DEFAULT_MAX_TILE_SOURCE_CACHE_BYTES: u64 = 128 * 1024 * 1024;
const ORPHAN_TEMP_FILE_MAX_AGE: Duration = Duration::from_secs(10 * 60);
const CACHE_HIT_TOUCH_INTERVAL: Duration = Duration::from_secs(5 * 60);
static CUSTOM_MAX_TILE_SOURCE_CACHE_BYTES: AtomicU64 =
    AtomicU64::new(DEFAULT_MAX_TILE_SOURCE_CACHE_BYTES);
const MAX_RAW_NATIVE_DECODE_FAILURES: usize = 4_096;
static CACHE_TMP_FILE_COUNTER: AtomicUsize = AtomicUsize::new(0);
static THUMBNAIL_CACHE_HIT_COUNT: AtomicUsize = AtomicUsize::new(0);
static PREVIEW_CACHE_HIT_COUNT: AtomicUsize = AtomicUsize::new(0);
static TILE_CACHE_HIT_COUNT: AtomicUsize = AtomicUsize::new(0);
static NATIVE_THUMBNAIL_COUNT: AtomicUsize = AtomicUsize::new(0);
static NATIVE_PREVIEW_COUNT: AtomicUsize = AtomicUsize::new(0);
static RUST_THUMBNAIL_COUNT: AtomicUsize = AtomicUsize::new(0);
static RUST_PREVIEW_COUNT: AtomicUsize = AtomicUsize::new(0);
static JPEG_REDUCED_THUMBNAIL_COUNT: AtomicUsize = AtomicUsize::new(0);
static JPEG_REDUCED_PREVIEW_COUNT: AtomicUsize = AtomicUsize::new(0);
static JPEG_FULL_DECODE_COUNT: AtomicUsize = AtomicUsize::new(0);
static JPEG_FALLBACK_COUNT: AtomicUsize = AtomicUsize::new(0);
static JPEG_REDUCED_MAX_WIDTH: AtomicUsize = AtomicUsize::new(0);
static JPEG_REDUCED_MAX_HEIGHT: AtomicUsize = AtomicUsize::new(0);
static JPEG_FULL_MAX_WIDTH: AtomicUsize = AtomicUsize::new(0);
static JPEG_FULL_MAX_HEIGHT: AtomicUsize = AtomicUsize::new(0);
static PLACEHOLDER_THUMBNAIL_COUNT: AtomicUsize = AtomicUsize::new(0);
static PLACEHOLDER_PREVIEW_COUNT: AtomicUsize = AtomicUsize::new(0);
static TILE_GENERATED_COUNT: AtomicUsize = AtomicUsize::new(0);
static NATIVE_PREVIEW_TOTAL_MS: AtomicU64 = AtomicU64::new(0);
static NATIVE_PREVIEW_MAX_MS: AtomicU64 = AtomicU64::new(0);
static RUST_PREVIEW_TOTAL_MS: AtomicU64 = AtomicU64::new(0);
static RUST_PREVIEW_MAX_MS: AtomicU64 = AtomicU64::new(0);
static PLACEHOLDER_PREVIEW_TOTAL_MS: AtomicU64 = AtomicU64::new(0);
static PLACEHOLDER_PREVIEW_MAX_MS: AtomicU64 = AtomicU64::new(0);
static NATIVE_TILE_COUNT: AtomicUsize = AtomicUsize::new(0);
static NATIVE_TILE_TOTAL_MS: AtomicU64 = AtomicU64::new(0);
static NATIVE_TILE_MAX_MS: AtomicU64 = AtomicU64::new(0);
static RUST_TILE_COUNT: AtomicUsize = AtomicUsize::new(0);
static RUST_TILE_TOTAL_MS: AtomicU64 = AtomicU64::new(0);
static RUST_TILE_MAX_MS: AtomicU64 = AtomicU64::new(0);
static JPEG_TILE_SOURCE_CACHE: OnceLock<Mutex<JpegSourceCache>> = OnceLock::new();
static CACHE_GENERATIONS: OnceLock<Mutex<HashMap<String, Arc<Mutex<CacheRootState>>>>> =
    OnceLock::new();

#[derive(Default)]
struct CacheRootState {
    epoch: u64,
    retiring: bool,
}

pub(crate) struct CacheGeneration {
    root_key: String,
    state: Arc<Mutex<CacheRootState>>,
    epoch: u64,
    source: Option<(PathBuf, SourceMetadata)>,
}

fn cache_root_key(root: &Path) -> String {
    // Canonical Windows paths gain //?/ only after creation. Normalize that prefix
    // before registry lookup so the first producer and a later clear share an epoch.
    // Filesystem canonicalization is deliberately outside the registry mutex.
    let normalized = normalize_path_for_key(root);
    normalized.strip_prefix("//?/").unwrap_or(&normalized).to_owned()
}

fn cache_root_state(root: &Path) -> (String, Arc<Mutex<CacheRootState>>) {
    let key = cache_root_key(root);
    let mut roots = CACHE_GENERATIONS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|error| error.into_inner());
    let state = Arc::clone(roots.entry(key.clone()).or_default());
    (key, state)
}

/// Namespace identity is included in queued read-only work keys, so post-clear
/// consumers cannot attach to a retiring producer from the previous namespace.
impl CacheGeneration {
    pub(crate) fn capture(root: &Path) -> Result<Self, String> {
        crate::media_executor::checkpoint()?;
        let (root_key, state) = cache_root_state(root);
        let epoch = {
            let guard = state.lock().unwrap_or_else(|error| error.into_inner());
            if guard.retiring {
                return Err("Generated cache is being cleared".into());
            }
            guard.epoch
        };
        Ok(Self { root_key, state, epoch, source: None })
    }

    #[cfg(test)]
    fn for_source(root: &Path, path: &Path, metadata: &SourceMetadata) -> Result<Self, String> {
        Self::capture(root)?.with_source(path, metadata)
    }

    fn with_source(mut self, path: &Path, metadata: &SourceMetadata) -> Result<Self, String> {
        self.checkpoint()?;
        self.source = Some((path.to_path_buf(), metadata.clone()));
        Ok(self)
    }

    pub(crate) fn epoch(&self) -> u64 {
        self.epoch
    }

    fn validate_source(&self) -> Result<(), String> {
        if let Some((path, expected)) = &self.source {
            let actual = resolve_source_metadata(path, None, None)?;
            if actual.size_bytes != expected.size_bytes
                || actual.modified_epoch_nanos != expected.modified_epoch_nanos
            {
                return Err("Generated image source changed during processing".into());
            }
        }
        Ok(())
    }

    fn validate(&self, state: &CacheRootState) -> Result<(), String> {
        crate::media_executor::checkpoint()?;
        if state.retiring || state.epoch != self.epoch {
            return Err("Generated cache generation is stale".into());
        }
        Ok(())
    }

    pub(crate) fn ensure_current(&self) -> Result<(), String> {
        self.checkpoint()
    }

    fn checkpoint(&self) -> Result<(), String> {
        self.validate(&self.state.lock().unwrap_or_else(|error| error.into_inner()))
    }
}
static RAW_NATIVE_DECODE_FAILURE_CACHE: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
#[derive(Debug, Clone)]
struct CachedJpegSource {
    key: String,
    root_key: Option<String>,
    bytes: Arc<Vec<u8>>,
}

#[derive(Clone)]
enum InFlightTileOutcome {
    Ready(Arc<Vec<u8>>),
    LeaderCanceled,
    Failed(String),
}

type InFlightTileSlot = Arc<(Mutex<Option<InFlightTileOutcome>>, Condvar)>;
type InFlightTileKey = (u64, String, u64, String);

#[derive(Default)]
struct JpegSourceCache {
    epoch: u64,
    root_epochs: HashMap<String, u64>,
    entry: Option<CachedJpegSource>,
    in_flight: HashMap<InFlightTileKey, InFlightTileSlot>,
}

impl JpegSourceCache {
    fn invalidate(&mut self) {
        self.epoch = self.epoch.wrapping_add(1);
        self.entry = None;
    }

    fn invalidate_root(&mut self, root_key: &str) {
        let root_epoch = self.root_epochs.entry(root_key.to_owned()).or_default();
        *root_epoch = root_epoch.wrapping_add(1);
        let should_clear = self
            .entry
            .as_ref()
            .is_some_and(|entry| entry.root_key.as_deref().is_none_or(|key| key == root_key));
        if should_clear {
            self.entry = None;
        }
    }

    fn root_epoch(&self, root_key: &str) -> u64 {
        self.root_epochs.get(root_key).copied().unwrap_or(0)
    }

    #[cfg(test)]
    fn publish(
        &mut self,
        epoch: u64,
        key: String,
        bytes: &Arc<Vec<u8>>,
        limit: u64,
    ) -> Result<(), String> {
        self.publish_for_root(epoch, None, 0, key, bytes, limit)
    }

    fn publish_for_root(
        &mut self,
        epoch: u64,
        root_key: Option<&str>,
        root_epoch: u64,
        key: String,
        bytes: &Arc<Vec<u8>>,
        limit: u64,
    ) -> Result<(), String> {
        crate::media_executor::checkpoint()?;
        if self.epoch != epoch || root_key.is_some_and(|rk| self.root_epoch(rk) != root_epoch) {
            return Err("JPEG tile source generation is stale".into());
        }
        self.entry = if bytes.len() as u64 <= limit {
            Some(CachedJpegSource {
                key,
                root_key: root_key.map(ToOwned::to_owned),
                bytes: Arc::clone(bytes),
            })
        } else {
            None
        };
        Ok(())
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FormatSupport {
    pub browser_renderable: bool,
    pub rust_decode_supported: bool,
    pub metadata_supported: bool,
    pub thumbnail_supported: bool,
    pub support_note: Option<&'static str>,
}

#[derive(Debug, Clone)]
pub struct SourceMetadata {
    pub size_bytes: u64,
    pub modified_epoch_nanos: u128,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TileRequest {
    pub source_width: u32,
    pub source_height: u32,
    pub tile_size: u32,
    pub tile_x: u32,
    pub tile_y: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TileBounds {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct GeneratedImageAsset {
    pub file_path: String,
    pub cache_key: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file_size_bytes: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedCacheBucket {
    pub scope: String,
    pub path: String,
    pub file_count: usize,
    pub size_bytes: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedCacheSummary {
    pub buckets: Vec<GeneratedCacheBucket>,
    pub total_file_count: usize,
    pub total_size_bytes: u64,
    pub raw_native_failure_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedAssetRuntimeTiming {
    pub sample_count: usize,
    pub total_ms: u64,
    pub max_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GeneratedAssetRuntimeStats {
    pub thumbnail_cache_hits: usize,
    pub preview_cache_hits: usize,
    pub tile_cache_hits: usize,
    pub native_thumbnail_generations: usize,
    pub native_preview_generations: usize,
    pub rust_thumbnail_generations: usize,
    pub rust_preview_generations: usize,
    pub jpeg_reduced_thumbnail_decodes: usize,
    pub jpeg_reduced_preview_decodes: usize,
    pub jpeg_full_decodes: usize,
    pub jpeg_fallback_decodes: usize,
    pub jpeg_reduced_max_output_width: usize,
    pub jpeg_reduced_max_output_height: usize,
    pub jpeg_full_max_output_width: usize,
    pub jpeg_full_max_output_height: usize,
    pub placeholder_thumbnail_generations: usize,
    pub placeholder_preview_generations: usize,
    pub tile_generations: usize,
    pub resource_policy_rejections: usize,
    pub native_preview_timing: GeneratedAssetRuntimeTiming,
    pub rust_preview_timing: GeneratedAssetRuntimeTiming,
    pub placeholder_preview_timing: GeneratedAssetRuntimeTiming,
    pub native_tile_timing: GeneratedAssetRuntimeTiming,
    pub rust_tile_timing: GeneratedAssetRuntimeTiming,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GeneratedCacheClearScope {
    All,
    Thumbnails,
    Previews,
    Tiles,
    AnimationFrames,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum GeneratedImageFormat {
    Jpeg,
    Png,
    Svg,
}

impl GeneratedImageFormat {
    fn extension(self) -> &'static str {
        match self {
            Self::Jpeg => "jpg",
            Self::Png => "png",
            Self::Svg => "svg",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ThumbnailGenerationBackend {
    Native,
    Rust,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TileGenerationBackend {
    Native,
    RustJpeg,
}

fn elapsed_millis(started_at: Instant) -> u64 {
    let elapsed = started_at.elapsed().as_millis();
    elapsed.min(u128::from(u64::MAX)) as u64
}

fn record_runtime_duration(total_ms: &AtomicU64, max_ms: &AtomicU64, duration_ms: u64) {
    total_ms.fetch_add(duration_ms, Ordering::Relaxed);

    let mut observed = max_ms.load(Ordering::Relaxed);
    while duration_ms > observed {
        match max_ms.compare_exchange(observed, duration_ms, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => break,
            Err(current) => observed = current,
        }
    }
}

fn timing_snapshot(
    sample_count: usize,
    total_ms: &AtomicU64,
    max_ms: &AtomicU64,
) -> GeneratedAssetRuntimeTiming {
    GeneratedAssetRuntimeTiming {
        sample_count,
        total_ms: total_ms.load(Ordering::Relaxed),
        max_ms: max_ms.load(Ordering::Relaxed),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum JpegDecodeScale {
    Full,
    Reduced(u32),
}

#[cfg(test)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum JpegTelemetryEvent {
    Reduced { operation: OperationClass, width: u32, height: u32 },
    Fallback,
    Full { width: u32, height: u32 },
}

#[cfg(test)]
thread_local! {
    static JPEG_TEST_TELEMETRY: RefCell<Option<Vec<JpegTelemetryEvent>>> = const { RefCell::new(None) };
}

#[cfg(test)]
struct ScopedJpegTelemetryRecorder;

#[cfg(test)]
impl ScopedJpegTelemetryRecorder {
    fn capture<R>(operation: impl FnOnce() -> R) -> (R, Vec<JpegTelemetryEvent>) {
        JPEG_TEST_TELEMETRY.with(|events| {
            assert!(events.borrow().is_none(), "nested JPEG telemetry recorder");
            *events.borrow_mut() = Some(Vec::new());
        });
        let result = operation();
        let events = JPEG_TEST_TELEMETRY.with(|slot| {
            slot.borrow_mut().take().expect("JPEG telemetry recorder was not initialized")
        });
        (result, events)
    }
}

#[cfg(test)]
fn record_test_jpeg_event(event: JpegTelemetryEvent) {
    JPEG_TEST_TELEMETRY.with(|slot| {
        if let Some(events) = slot.borrow_mut().as_mut() {
            events.push(event);
        }
    });
}

/// Pick the largest native JPEG reduction that still leaves at least one requested bound of
/// source detail. JPEG's decoder-supported factors are powers of two; the post-decode resize
/// retains the existing aspect-ratio and thumbnail filtering semantics.
fn select_jpeg_decode_scale(
    source_width: u32,
    source_height: u32,
    requested_max_dimension: u32,
) -> JpegDecodeScale {
    let source_max = u64::from(source_width.max(source_height));
    let requested = u64::from(requested_max_dimension.max(1));
    for factor in [8_u64, 4, 2] {
        let scaled_max = source_max.div_ceil(factor);
        if scaled_max >= requested {
            return JpegDecodeScale::Reduced(factor as u32);
        }
    }
    JpegDecodeScale::Full
}

fn update_max_dimension(counter: &AtomicUsize, value: usize) {
    let mut observed = counter.load(Ordering::Relaxed);
    while value > observed {
        match counter.compare_exchange(observed, value, Ordering::Relaxed, Ordering::Relaxed) {
            Ok(_) => break,
            Err(current) => observed = current,
        }
    }
}

fn record_jpeg_reduced_output(width: u32, height: u32) {
    update_max_dimension(&JPEG_REDUCED_MAX_WIDTH, width as usize);
    update_max_dimension(&JPEG_REDUCED_MAX_HEIGHT, height as usize);
}

fn record_jpeg_full_output(width: u32, height: u32) {
    update_max_dimension(&JPEG_FULL_MAX_WIDTH, width as usize);
    update_max_dimension(&JPEG_FULL_MAX_HEIGHT, height as usize);
}

fn record_jpeg_reduced_decode(operation: OperationClass, width: u32, height: u32) {
    match operation {
        OperationClass::Thumbnail => {
            JPEG_REDUCED_THUMBNAIL_COUNT.fetch_add(1, Ordering::Relaxed);
        }
        OperationClass::Preview => {
            JPEG_REDUCED_PREVIEW_COUNT.fetch_add(1, Ordering::Relaxed);
        }
        _ => {}
    }
    record_jpeg_reduced_output(width, height);
    #[cfg(test)]
    record_test_jpeg_event(JpegTelemetryEvent::Reduced { operation, width, height });
}

fn record_jpeg_fallback() {
    JPEG_FALLBACK_COUNT.fetch_add(1, Ordering::Relaxed);
    #[cfg(test)]
    record_test_jpeg_event(JpegTelemetryEvent::Fallback);
}

fn record_jpeg_full_decode(width: u32, height: u32) {
    JPEG_FULL_DECODE_COUNT.fetch_add(1, Ordering::Relaxed);
    record_jpeg_full_output(width, height);
    #[cfg(test)]
    record_test_jpeg_event(JpegTelemetryEvent::Full { width, height });
}

pub fn resolve_source_metadata(
    file_path: &Path,
    size_bytes: Option<u64>,
    modified_at: Option<&str>,
) -> Result<SourceMetadata, String> {
    if let Ok(metadata) = fs::metadata(file_path) {
        let computed_size = metadata.len();
        let computed_modified = metadata
            .modified()
            .ok()
            .and_then(|m| m.duration_since(UNIX_EPOCH).ok())
            .map(|d| d.as_nanos())
            .unwrap_or(0);

        return Ok(SourceMetadata {
            size_bytes: computed_size,
            modified_epoch_nanos: computed_modified,
        });
    }

    let parsed_modified = modified_at.and_then(parse_modified_epoch_nanos);

    if let (Some(size_bytes), Some(modified_epoch_nanos)) = (size_bytes, parsed_modified) {
        return Ok(SourceMetadata { size_bytes, modified_epoch_nanos });
    }

    Err("Failed to read source metadata and no usable metadata was provided".to_string())
}

pub fn build_cache_key(file_path: &Path, metadata: &SourceMetadata) -> String {
    build_versioned_cache_key(THUMBNAIL_CACHE_VERSION, file_path, metadata, None, None)
}

pub fn build_preview_cache_key(
    file_path: &Path,
    metadata: &SourceMetadata,
    max_dimension: u32,
    invalidation_bust: Option<u64>,
) -> String {
    build_versioned_cache_key(
        PREVIEW_CACHE_VERSION,
        file_path,
        metadata,
        Some(max_dimension),
        invalidation_bust.filter(|value| *value > 0),
    )
}

pub fn build_tile_cache_key(
    file_path: &Path,
    metadata: &SourceMetadata,
    request: TileRequest,
) -> Result<String, String> {
    validate_tile_request(request)?;

    let normalized = normalize_path_for_key(file_path);
    Ok([
        TILE_CACHE_VERSION.to_string(),
        normalized,
        metadata.modified_epoch_nanos.to_string(),
        metadata.size_bytes.to_string(),
        request.source_width.to_string(),
        request.source_height.to_string(),
        request.tile_size.to_string(),
        request.tile_x.to_string(),
        request.tile_y.to_string(),
    ]
    .join("|"))
}

pub fn hash_cache_key(cache_key: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(cache_key.as_bytes());
    let digest = hasher.finalize();
    let mut output = String::with_capacity(digest.len() * 2);
    for byte in digest {
        let _ = write!(&mut output, "{:02x}", byte);
    }
    output
}

pub fn format_support_for_path(file_path: &Path) -> FormatSupport {
    match normalized_extension(file_path).as_deref() {
        Some("raf" | "nef" | "cr2" | "cr3" | "arw" | "dng" | "orf" | "rw2") => FormatSupport {
            browser_renderable: false,
            rust_decode_supported: true,
            metadata_supported: true,
            thumbnail_supported: true,
            support_note: Some("Bounded RAW (RAF, NEF, CR2, CR3, ARW, DNG, ORF, RW2) dimensions, thumbnails, and previews use bounded embedded JPEGs without a Windows RAW codec. Resolution is the embedded preview, not the sensor. No demosaic or ICC colour conversion is performed."),
        },
        Some("heic") => FormatSupport {
            browser_renderable: true,
            rust_decode_supported: false,
            metadata_supported: true,
            thumbnail_supported: true,
            support_note: Some(
                "HEIC metadata, previews, thumbnails, and deep-zoom detail use Windows native codecs when available.",
            ),
        },
        Some("heif") => FormatSupport {
            browser_renderable: true,
            rust_decode_supported: false,
            metadata_supported: true,
            thumbnail_supported: true,
            support_note: Some(
                "HEIF metadata, previews, thumbnails, and deep-zoom detail use Windows native codecs when available.",
            ),
        },
        Some("svg") => FormatSupport {
            browser_renderable: true,
            rust_decode_supported: false,
            metadata_supported: true,
            thumbnail_supported: true,
            support_note: Some(
                "SVG files use a labeled placeholder thumbnail because LightFrame does not rasterize SVG thumbnails in Rust yet.",
            ),
        },
        Some("jxl") => FormatSupport {
            browser_renderable: true,
            rust_decode_supported: false,
            metadata_supported: true,
            thumbnail_supported: true,
            support_note: Some(
                "JPEG XL uses Windows native codecs or browser decoding when available.",
            ),
        },
        Some("avif") => FormatSupport {
            browser_renderable: true,
            rust_decode_supported: true,
            metadata_supported: true,
            thumbnail_supported: true,
            support_note: Some(
                "AVIF thumbnails fall back to a labeled placeholder when decoding fails.",
            ),
        },
        Some(extension) if is_raw_extension(extension) => FormatSupport {
            browser_renderable: false,
            rust_decode_supported: false,
            metadata_supported: true,
            thumbnail_supported: true,
            support_note: Some(
                "On Windows, RAW thumbnails and previews use native codecs when available, then fall back to XMP sidecar metadata and placeholders.",
            ),
        },
        _ => FormatSupport {
            browser_renderable: true,
            rust_decode_supported: true,
            metadata_supported: true,
            thumbnail_supported: true,
            support_note: None,
        },
    }
}

fn policy_error(
    operation: OperationClass,
    error: image_resource_policy::ResourcePolicyError,
) -> String {
    image_resource_policy::record_rejection(operation);
    error.to_string()
}

fn validate_source_size_for_cache_hit(
    path: &Path,
    metadata: &SourceMetadata,
    operation: OperationClass,
) -> Result<(), String> {
    let limits = image_resource_policy::PolicyLimits::for_active_operation(operation);
    let size_bytes = match fs::metadata(path) {
        Ok(file_meta) => file_meta.len(),
        Err(_) => metadata.size_bytes,
    };
    image_resource_policy::validate_input_bytes(size_bytes, &limits)
        .map_err(|error| policy_error(operation, error))?;
    Ok(())
}

fn source_lease_if_present(
    path: &Path,
    operation: OperationClass,
) -> Result<Option<image_resource_policy::ImageSource>, String> {
    if !path.exists() {
        return Ok(None);
    }
    image_resource_policy::ImageSource::open(path, operation)
        .map(Some)
        .map_err(|error| policy_error(operation, error))
}

#[cfg(test)]
pub fn get_or_create_thumbnail(
    file_path: &Path,
    metadata: &SourceMetadata,
    cache_root: &Path,
) -> Result<GeneratedImageAsset, String> {
    let generation = CacheGeneration::capture(cache_root)?;
    get_or_create_thumbnail_with_generation(file_path, metadata, cache_root, generation)
}

pub(crate) fn get_or_create_thumbnail_with_generation(
    file_path: &Path,
    metadata: &SourceMetadata,
    cache_root: &Path,
    generation: CacheGeneration,
) -> Result<GeneratedImageAsset, String> {
    let generation = generation.with_source(file_path, metadata)?;
    let cache_key = build_cache_key(file_path, metadata);
    let cache_hash = hash_cache_key(&cache_key);
    let cache_available = ensure_cache_root(cache_root, cleanup_cache_best_effort);

    if cache_available {
        if let Some(asset) = cached_asset_from_disk(
            cache_root,
            &cache_hash,
            cached_thumbnail_formats(file_path, &cache_hash),
            Some((THUMBNAIL_SIZE, THUMBNAIL_SIZE)),
        ) {
            validate_source_size_for_cache_hit(file_path, metadata, OperationClass::Thumbnail)?;
            generation.checkpoint()?;
            THUMBNAIL_CACHE_HIT_COUNT.fetch_add(1, Ordering::Relaxed);
            return Ok(asset);
        }
    }

    let source_lease = source_lease_if_present(file_path, OperationClass::Thumbnail)?;
    generation.checkpoint()?;
    match generate_best_thumbnail_jpeg(file_path, source_lease.as_ref()) {
        Ok(generated) => {
            match generated.backend {
                ThumbnailGenerationBackend::Native => {
                    NATIVE_THUMBNAIL_COUNT.fetch_add(1, Ordering::Relaxed);
                }
                ThumbnailGenerationBackend::Rust => {
                    RUST_THUMBNAIL_COUNT.fetch_add(1, Ordering::Relaxed);
                }
            }
            cache_asset_bytes(
                &generation,
                cache_root,
                cache_available,
                &cache_hash,
                GeneratedImageFormat::Jpeg,
                &generated.bytes,
                generated.dimensions,
            )
        }
        Err(error) => {
            if let Some(placeholder_svg) = known_fallback_thumbnail_svg(file_path, &error) {
                remember_raw_native_decode_failure(file_path, &cache_hash);
                PLACEHOLDER_THUMBNAIL_COUNT.fetch_add(1, Ordering::Relaxed);
                return cache_asset_text(
                    &generation,
                    cache_root,
                    cache_available,
                    &cache_hash,
                    GeneratedImageFormat::Svg,
                    &placeholder_svg,
                    Some((THUMBNAIL_SIZE, THUMBNAIL_SIZE)),
                );
            }

            Err(format!("Failed to generate thumbnail: {}", error))
        }
    }
    .map(|mut asset| {
        asset.cache_key = cache_hash;
        asset
    })
}

#[cfg(test)]
pub fn get_or_create_preview(
    file_path: &Path,
    metadata: &SourceMetadata,
    cache_root: &Path,
    max_dimension: u32,
    invalidation_bust: Option<u64>,
) -> Result<GeneratedImageAsset, String> {
    let generation = CacheGeneration::capture(cache_root)?;
    get_or_create_preview_with_generation(
        file_path,
        metadata,
        cache_root,
        max_dimension,
        invalidation_bust,
        generation,
    )
}

pub(crate) fn get_or_create_preview_with_generation(
    file_path: &Path,
    metadata: &SourceMetadata,
    cache_root: &Path,
    max_dimension: u32,
    invalidation_bust: Option<u64>,
    generation: CacheGeneration,
) -> Result<GeneratedImageAsset, String> {
    let generation = generation.with_source(file_path, metadata)?;
    image_resource_policy::validate_requested_dimension(max_dimension, OperationClass::Preview)
        .map_err(|error| policy_error(OperationClass::Preview, error))?;

    let cache_key = build_preview_cache_key(file_path, metadata, max_dimension, invalidation_bust);
    let cache_hash = hash_cache_key(&cache_key);
    let cache_available = ensure_cache_root(cache_root, cleanup_cache_best_effort);

    if cache_available {
        if let Some(asset) = cached_asset_from_disk(
            cache_root,
            &cache_hash,
            cached_preview_formats(file_path, &cache_hash),
            Some((PREVIEW_PLACEHOLDER_SIZE, PREVIEW_PLACEHOLDER_SIZE)),
        ) {
            validate_source_size_for_cache_hit(file_path, metadata, OperationClass::Preview)?;
            generation.checkpoint()?;
            PREVIEW_CACHE_HIT_COUNT.fetch_add(1, Ordering::Relaxed);
            return Ok(asset);
        }
    }

    let source_lease = source_lease_if_present(file_path, OperationClass::Preview)?;
    generation.checkpoint()?;
    let preview_started_at = Instant::now();
    if native_codecs::should_prefer_native_preview(file_path) {
        match native_codecs::generate_preview_jpeg(file_path, max_dimension) {
            Ok(jpeg_bytes) => {
                NATIVE_PREVIEW_COUNT.fetch_add(1, Ordering::Relaxed);
                record_runtime_duration(
                    &NATIVE_PREVIEW_TOTAL_MS,
                    &NATIVE_PREVIEW_MAX_MS,
                    elapsed_millis(preview_started_at),
                );
                return cache_asset_bytes(
                    &generation,
                    cache_root,
                    cache_available,
                    &cache_hash,
                    GeneratedImageFormat::Jpeg,
                    &jpeg_bytes,
                    None,
                )
                .map(|mut asset| {
                    asset.cache_key = cache_hash;
                    asset
                });
            }
            Err(native_codecs::NativeError::Policy(error)) => return Err(error.to_string()),
            Err(error) => {
                crate::logging::warn!(
                    "thumbnails",
                    "Windows native preview decode failed for '{}': {}. Falling back to Rust preview path.",
                    crate::logging::redact_path(file_path),
                    error
                );
            }
        }
    }

    generation.checkpoint()?;
    let decoded = if crate::raw_preview::is_bounded_raw(file_path) {
        load_embedded_raw_image(
            file_path,
            source_lease.as_ref(),
            OperationClass::Preview,
            Some(max_dimension),
        )
    } else {
        decode_image_with_orientation_for_preview(file_path, source_lease.as_ref(), max_dimension)
            .map(|image| (image, None))
    };
    let (img, icc_profile) = match decoded {
        Ok(decoded) => decoded,
        Err(error) => {
            if let Some(placeholder_svg) = known_fallback_preview_svg(file_path, &error) {
                remember_raw_native_decode_failure(file_path, &cache_hash);
                PLACEHOLDER_PREVIEW_COUNT.fetch_add(1, Ordering::Relaxed);
                record_runtime_duration(
                    &PLACEHOLDER_PREVIEW_TOTAL_MS,
                    &PLACEHOLDER_PREVIEW_MAX_MS,
                    elapsed_millis(preview_started_at),
                );
                return cache_asset_text(
                    &generation,
                    cache_root,
                    cache_available,
                    &cache_hash,
                    GeneratedImageFormat::Svg,
                    &placeholder_svg,
                    Some((PREVIEW_PLACEHOLDER_SIZE, PREVIEW_PLACEHOLDER_SIZE)),
                )
                .map(|mut asset| {
                    asset.cache_key = cache_hash;
                    asset
                });
            }

            return Err(format!("Failed to open image for preview: {}", error));
        }
    };
    generation.checkpoint()?;
    let (width, height) = img.dimensions();
    let preview = if width > max_dimension || height > max_dimension {
        let (output_width, output_height) =
            image_resource_policy::preview_resize_dimensions(width, height, max_dimension);
        image_resource_policy::validate_preview_resize_memory(
            (width, height),
            (output_width, output_height),
            u64::from(img.color().bytes_per_pixel()),
            0,
            0,
        )
        .map_err(|error| policy_error(OperationClass::Preview, error))?;
        img.resize(max_dimension, max_dimension, image::imageops::FilterType::Triangle)
    } else {
        img
    };
    generation.checkpoint()?;
    let preview_dimensions = preview.dimensions();
    image_resource_policy::validate_output_dimensions(
        preview_dimensions.0,
        preview_dimensions.1,
        &image_resource_policy::PolicyLimits::for_operation(OperationClass::Preview),
    )
    .map_err(|error| policy_error(OperationClass::Preview, error))?;
    let has_alpha = preview.color().has_alpha();

    let mut buffer = std::io::Cursor::new(Vec::new());
    let format = if has_alpha {
        preview
            .write_to(&mut buffer, image::ImageFormat::Png)
            .map_err(|e| format!("Failed to encode preview image: {}", e))?;
        GeneratedImageFormat::Png
    } else {
        (if crate::raw_preview::is_bounded_raw(file_path) {
            encode_generated_jpeg(preview, &mut buffer, icc_profile)
        } else {
            image::DynamicImage::ImageRgb8(preview.into_rgb8())
                .write_to(&mut buffer, image::ImageFormat::Jpeg)
        })
        .map_err(|e| format!("Failed to encode preview image: {}", e))?;
        GeneratedImageFormat::Jpeg
    };

    RUST_PREVIEW_COUNT.fetch_add(1, Ordering::Relaxed);
    record_runtime_duration(
        &RUST_PREVIEW_TOTAL_MS,
        &RUST_PREVIEW_MAX_MS,
        elapsed_millis(preview_started_at),
    );
    cache_asset_bytes(
        &generation,
        cache_root,
        cache_available,
        &cache_hash,
        format,
        &buffer.into_inner(),
        Some(preview_dimensions),
    )
    .map(|mut asset| {
        asset.cache_key = cache_hash;
        asset
    })
}

pub fn tile_decode_supported_for_path(file_path: &Path) -> bool {
    matches!(normalized_extension(file_path).as_deref(), Some("jpg" | "jpeg"))
        || native_codecs::should_prefer_native_detail(file_path)
}

pub fn validate_tile_request(request: TileRequest) -> Result<TileBounds, String> {
    if request.source_width == 0 || request.source_height == 0 {
        return Err("source dimensions must be greater than zero".to_string());
    }

    if !(MIN_TILE_SIZE..=MAX_TILE_SIZE).contains(&request.tile_size) {
        return Err(format!("tile_size must be between {} and {}", MIN_TILE_SIZE, MAX_TILE_SIZE));
    }

    let x = u64::from(request.tile_x)
        .checked_mul(u64::from(request.tile_size))
        .ok_or_else(|| "tile x coordinate overflowed".to_string())?;
    let y = u64::from(request.tile_y)
        .checked_mul(u64::from(request.tile_size))
        .ok_or_else(|| "tile y coordinate overflowed".to_string())?;

    if x >= u64::from(request.source_width) || y >= u64::from(request.source_height) {
        return Err("tile is outside the source image bounds".to_string());
    }

    let width = u64::from(request.tile_size).min(u64::from(request.source_width) - x);
    let height = u64::from(request.tile_size).min(u64::from(request.source_height) - y);

    Ok(TileBounds { x: x as u32, y: y as u32, width: width as u32, height: height as u32 })
}

#[cfg(test)]
pub fn get_or_create_tile(
    file_path: &Path,
    metadata: &SourceMetadata,
    cache_root: &Path,
    request: TileRequest,
) -> Result<GeneratedImageAsset, String> {
    let generation = CacheGeneration::capture(cache_root)?;
    get_or_create_tile_with_generation(file_path, metadata, cache_root, request, generation)
}

pub(crate) fn get_or_create_tile_with_generation(
    file_path: &Path,
    metadata: &SourceMetadata,
    cache_root: &Path,
    request: TileRequest,
    generation: CacheGeneration,
) -> Result<GeneratedImageAsset, String> {
    let generation = generation.with_source(file_path, metadata)?;
    if !tile_decode_supported_for_path(file_path) {
        return Err("Tiled rendering currently supports JPEG images only".to_string());
    }

    let bounds = validate_tile_request(request)?;
    image_resource_policy::validate_file_size(file_path, OperationClass::Tile)
        .map_err(|error| policy_error(OperationClass::Tile, error))?;
    let limits = image_resource_policy::PolicyLimits::for_active_operation(OperationClass::Tile);
    image_resource_policy::validate_dimensions(
        request.source_width,
        request.source_height,
        &limits,
    )
    .map_err(|error| policy_error(OperationClass::Tile, error))?;
    image_resource_policy::validate_output_dimensions(bounds.width, bounds.height, &limits)
        .map_err(|error| policy_error(OperationClass::Tile, error))?;
    image_resource_policy::validate_working_memory(bounds.width, bounds.height, 3, 2, &limits)
        .map_err(|error| policy_error(OperationClass::Tile, error))?;
    let cache_key = build_tile_cache_key(file_path, metadata, request)?;
    let cache_hash = hash_cache_key(&cache_key);
    let cache_available = ensure_cache_root(cache_root, cleanup_cache_best_effort);

    if cache_available {
        if let Some(asset) =
            cached_asset_from_disk(cache_root, &cache_hash, &[GeneratedImageFormat::Jpeg], None)
        {
            generation.checkpoint()?;
            TILE_CACHE_HIT_COUNT.fetch_add(1, Ordering::Relaxed);
            return Ok(asset);
        }
    }

    generation.checkpoint()?;
    let tile_started_at = Instant::now();
    let (jpeg_bytes, backend) = if native_codecs::should_prefer_native_detail(file_path) {
        let jpeg_bytes = native_codecs::generate_region_jpeg(
            file_path,
            native_codecs::NativeImageRegion {
                x: bounds.x,
                y: bounds.y,
                width: bounds.width,
                height: bounds.height,
            },
        )
        .map_err(|error| error.to_string())?;
        (jpeg_bytes, TileGenerationBackend::Native)
    } else {
        let source = get_cached_jpeg_tile_source(&generation, file_path, metadata)?;
        generation.checkpoint()?;
        let jpeg_bytes = generate_jpeg_tile(source.as_ref().as_slice(), bounds)?;
        (jpeg_bytes, TileGenerationBackend::RustJpeg)
    };

    TILE_GENERATED_COUNT.fetch_add(1, Ordering::Relaxed);
    let tile_duration_ms = elapsed_millis(tile_started_at);
    match backend {
        TileGenerationBackend::Native => {
            NATIVE_TILE_COUNT.fetch_add(1, Ordering::Relaxed);
            record_runtime_duration(&NATIVE_TILE_TOTAL_MS, &NATIVE_TILE_MAX_MS, tile_duration_ms);
        }
        TileGenerationBackend::RustJpeg => {
            RUST_TILE_COUNT.fetch_add(1, Ordering::Relaxed);
            record_runtime_duration(&RUST_TILE_TOTAL_MS, &RUST_TILE_MAX_MS, tile_duration_ms);
        }
    }
    cache_asset_bytes(
        &generation,
        cache_root,
        cache_available,
        &cache_hash,
        GeneratedImageFormat::Jpeg,
        &jpeg_bytes,
        Some((bounds.width, bounds.height)),
    )
    .map(|mut asset| {
        asset.cache_key = cache_hash;
        asset
    })
}

fn build_versioned_cache_key(
    version: &str,
    file_path: &Path,
    metadata: &SourceMetadata,
    max_dimension: Option<u32>,
    invalidation_bust: Option<u64>,
) -> String {
    let normalized = normalize_path_for_key(file_path);
    let mut parts = vec![
        version.to_string(),
        normalized,
        metadata.modified_epoch_nanos.to_string(),
        metadata.size_bytes.to_string(),
    ];

    if crate::raw_preview::is_raf(file_path) {
        parts.push("raf-embedded-v1".into());
    } else if crate::raw_preview::is_bounded_raw(file_path) {
        parts.push("nef-tiff-embedded-v1".into());
    }

    if let Some(max_dimension) = max_dimension {
        parts.push(max_dimension.to_string());
    }

    if let Some(invalidation_bust) = invalidation_bust {
        parts.push(invalidation_bust.to_string());
    }

    parts.join("|")
}

fn generate_thumbnail_jpeg(
    file_path: &Path,
    source_lease: Option<&image_resource_policy::ImageSource>,
) -> Result<(Vec<u8>, (u32, u32)), image::ImageError> {
    let (img, icc_profile) = if crate::raw_preview::is_bounded_raw(file_path) {
        load_embedded_raw_image(
            file_path,
            source_lease,
            OperationClass::Thumbnail,
            Some(THUMBNAIL_SIZE),
        )?
    } else {
        (
            decode_image_with_orientation_with_preview_limit_from_source(
                file_path,
                source_lease,
                OperationClass::Thumbnail,
                Some(THUMBNAIL_SIZE),
            )?,
            None,
        )
    };
    image_checkpoint()?;
    let (img_width, img_height) = img.dimensions();
    if img_width > THUMBNAIL_SIZE || img_height > THUMBNAIL_SIZE {
        let output_dimensions =
            image_resource_policy::preview_resize_dimensions(img_width, img_height, THUMBNAIL_SIZE);
        image_resource_policy::validate_resize_memory(
            (img_width, img_height),
            output_dimensions,
            u64::from(img.color().bytes_per_pixel()),
            0,
            0,
            OperationClass::Thumbnail,
        )
        .map_err(|error| reduced_jpeg_policy_error(OperationClass::Thumbnail, error))?;
    }
    let thumb = img.thumbnail(THUMBNAIL_SIZE, THUMBNAIL_SIZE);
    image_checkpoint()?;
    let dimensions = (thumb.width(), thumb.height());
    image_resource_policy::validate_output_dimensions(
        dimensions.0,
        dimensions.1,
        &image_resource_policy::PolicyLimits::for_operation(OperationClass::Thumbnail),
    )
    .map_err(|error| reduced_jpeg_policy_error(OperationClass::Thumbnail, error))?;

    let mut buffer = std::io::Cursor::new(Vec::new());
    if crate::raw_preview::is_bounded_raw(file_path) {
        encode_generated_jpeg(thumb, &mut buffer, icc_profile)?;
    } else {
        thumb.write_to(&mut buffer, image::ImageFormat::Jpeg)?;
    }
    Ok((buffer.into_inner(), dimensions))
}

#[derive(Debug)]
struct GeneratedThumbnailJpeg {
    bytes: Vec<u8>,
    dimensions: Option<(u32, u32)>,
    backend: ThumbnailGenerationBackend,
}

fn generate_best_thumbnail_jpeg(
    file_path: &Path,
    source_lease: Option<&image_resource_policy::ImageSource>,
) -> Result<GeneratedThumbnailJpeg, image::ImageError> {
    image_checkpoint()?;
    if native_codecs::should_prefer_native_thumbnail(file_path) {
        match native_codecs::generate_thumbnail_jpeg(file_path, THUMBNAIL_SIZE) {
            Ok(bytes) => {
                return Ok(GeneratedThumbnailJpeg {
                    bytes,
                    dimensions: None,
                    backend: ThumbnailGenerationBackend::Native,
                })
            }
            Err(native_codecs::NativeError::Policy(error)) => {
                return Err(image::ImageError::IoError(std::io::Error::other(error)))
            }
            Err(error) => {
                crate::logging::warn!(
                    "thumbnails",
                    "Windows native thumbnail decode failed for '{}': {}. Falling back to Rust thumbnail path.",
                    crate::logging::redact_path(file_path),
                    error
                );
            }
        }
    }

    generate_thumbnail_jpeg(file_path, source_lease).map(|(bytes, dimensions)| {
        GeneratedThumbnailJpeg {
            bytes,
            dimensions: Some(dimensions),
            backend: ThumbnailGenerationBackend::Rust,
        }
    })
}

struct InFlightTileLeaderGuard<'a> {
    cache: &'a Mutex<JpegSourceCache>,
    key: InFlightTileKey,
    slot: InFlightTileSlot,
    completed: bool,
}

impl<'a> InFlightTileLeaderGuard<'a> {
    fn finish(mut self, outcome: InFlightTileOutcome) {
        self.completed = true;
        {
            let mut guard = self.cache.lock().unwrap_or_else(|error| error.into_inner());
            guard.in_flight.remove(&self.key);
        }
        let (lock, cvar) = &*self.slot;
        let mut slot_guard = lock.lock().unwrap_or_else(|error| error.into_inner());
        *slot_guard = Some(outcome);
        cvar.notify_all();
    }
}

impl Drop for InFlightTileLeaderGuard<'_> {
    fn drop(&mut self) {
        if !self.completed {
            let mut guard = self.cache.lock().unwrap_or_else(|error| error.into_inner());
            guard.in_flight.remove(&self.key);
            drop(guard);
            let (lock, cvar) = &*self.slot;
            let mut slot_guard = lock.lock().unwrap_or_else(|error| error.into_inner());
            *slot_guard = Some(InFlightTileOutcome::LeaderCanceled);
            cvar.notify_all();
        }
    }
}

fn get_cached_jpeg_tile_source(
    generation: &CacheGeneration,
    file_path: &Path,
    metadata: &SourceMetadata,
) -> Result<Arc<Vec<u8>>, String> {
    generation.checkpoint()?;
    let source_key = hash_cache_key(&build_versioned_cache_key(
        TILE_SOURCE_CACHE_VERSION,
        file_path,
        metadata,
        None,
        None,
    ));
    let cache = JPEG_TILE_SOURCE_CACHE.get_or_init(|| Mutex::new(JpegSourceCache::default()));

    loop {
        generation.checkpoint()?;
        let (epoch, root_epoch, leader_guard, waiter_slot) = {
            let mut guard =
                cache.lock().map_err(|_| "JPEG tile source cache lock is poisoned".to_string())?;
            let epoch = guard.epoch;
            let root_epoch = guard.root_epoch(&generation.root_key);

            if let Some(entry) = guard.entry.as_ref() {
                if entry.key == source_key {
                    return Ok(Arc::clone(&entry.bytes));
                }
            }

            let in_flight_key =
                (epoch, generation.root_key.clone(), root_epoch, source_key.clone());
            if let Some(existing_slot) = guard.in_flight.get(&in_flight_key) {
                (epoch, root_epoch, None, Some(Arc::clone(existing_slot)))
            } else {
                let slot: InFlightTileSlot = Arc::new((Mutex::new(None), Condvar::new()));
                guard.in_flight.insert(in_flight_key.clone(), Arc::clone(&slot));
                (
                    epoch,
                    root_epoch,
                    Some(InFlightTileLeaderGuard {
                        cache,
                        key: in_flight_key,
                        slot,
                        completed: false,
                    }),
                    None,
                )
            }
        };

        if let Some(slot) = waiter_slot {
            let (lock, cvar) = &*slot;
            let mut slot_guard = lock.lock().unwrap_or_else(|error| error.into_inner());
            loop {
                if let Some(outcome) = slot_guard.clone() {
                    drop(slot_guard);
                    match outcome {
                        InFlightTileOutcome::Ready(bytes) => {
                            generation.checkpoint()?;
                            return Ok(bytes);
                        }
                        InFlightTileOutcome::LeaderCanceled => break,
                        InFlightTileOutcome::Failed(error) => return Err(error),
                    }
                }
                let (next_guard, _) = cvar
                    .wait_timeout(slot_guard, Duration::from_millis(25))
                    .unwrap_or_else(|error| error.into_inner());
                slot_guard = next_guard;
                if slot_guard.is_none() {
                    drop(slot_guard);
                    generation.checkpoint()?;
                    slot_guard = lock.lock().unwrap_or_else(|error| error.into_inner());
                }
            }
            continue;
        }

        let leader_guard = leader_guard.expect("leader guard must be present when not waiting");
        if let Err(error) = crate::media_executor::checkpoint() {
            leader_guard.finish(InFlightTileOutcome::LeaderCanceled);
            return Err(error);
        }

        let load_result = (|| -> Result<Arc<Vec<u8>>, String> {
            let source = image_resource_policy::ImageSource::open(file_path, OperationClass::Tile)
                .map_err(|error| policy_error(OperationClass::Tile, error))?;
            let limits =
                image_resource_policy::PolicyLimits::for_active_operation(OperationClass::Tile);
            let encoded_reserve = source.encoded_len().checked_mul(4).ok_or_else(|| {
                policy_error(
                    OperationClass::Tile,
                    image_resource_policy::ResourcePolicyError::AllocationOverflow,
                )
            })?;
            if encoded_reserve > limits.max_working_bytes {
                return Err(policy_error(
                    OperationClass::Tile,
                    image_resource_policy::ResourcePolicyError::WorkingBytesExceedLimit {
                        bytes: encoded_reserve,
                        max: limits.max_working_bytes,
                    },
                ));
            }
            let source_bytes =
                source.read_bytes().map_err(|error| policy_error(OperationClass::Tile, error))?;
            let bytes = Arc::new(source_bytes);
            crate::media_executor::checkpoint()?;
            generation.validate_source()?;
            let root_state = generation.state.lock().unwrap_or_else(|error| error.into_inner());
            generation.validate(&root_state)?;
            let mut guard =
                cache.lock().map_err(|_| "JPEG tile source cache lock is poisoned".to_string())?;
            if guard.root_epoch(&generation.root_key) != root_epoch {
                return Err("JPEG tile source generation is stale".into());
            }
            let max_cache_bytes = CUSTOM_MAX_TILE_SOURCE_CACHE_BYTES.load(Ordering::Relaxed);
            // If only the global memory-trim epoch advanced (e.g. idle trim or limit change),
            // skip pinning into memory while still returning the valid bytes for this non-cleared root.
            let _ = guard.publish_for_root(
                epoch,
                Some(&generation.root_key),
                root_epoch,
                source_key.clone(),
                &bytes,
                max_cache_bytes,
            );
            Ok(bytes)
        })();

        match load_result {
            Ok(bytes) => {
                leader_guard.finish(InFlightTileOutcome::Ready(Arc::clone(&bytes)));
                return Ok(bytes);
            }
            Err(error) => {
                if crate::media_executor::checkpoint().is_err() {
                    leader_guard.finish(InFlightTileOutcome::LeaderCanceled);
                } else {
                    leader_guard.finish(InFlightTileOutcome::Failed(error.clone()));
                }
                return Err(error);
            }
        }
    }
}

fn invalidate_tile_source_cache() {
    let cache = JPEG_TILE_SOURCE_CACHE.get_or_init(|| Mutex::new(JpegSourceCache::default()));
    let mut guard = cache.lock().unwrap_or_else(|error| error.into_inner());
    guard.invalidate();
}

fn invalidate_tile_source_cache_for_root(cache_root: &Path) {
    let root_key = cache_root_key(cache_root);
    let cache = JPEG_TILE_SOURCE_CACHE.get_or_init(|| Mutex::new(JpegSourceCache::default()));
    let mut guard = cache.lock().unwrap_or_else(|error| error.into_inner());
    guard.invalidate_root(&root_key);
}

pub fn trim_tile_source_cache() {
    invalidate_tile_source_cache();
}

pub fn set_tile_source_cache_limit(limit_bytes: u64) {
    CUSTOM_MAX_TILE_SOURCE_CACHE_BYTES.store(limit_bytes, Ordering::Relaxed);
    image_resource_policy::set_performance_mode(
        if limit_bytes <= LOW_MEMORY_TILE_SOURCE_CACHE_BYTES { "lowMemory" } else { "balanced" },
    );
    if let Some(cache) = JPEG_TILE_SOURCE_CACHE.get() {
        let mut guard = cache.lock().unwrap_or_else(|error| error.into_inner());
        let should_evict = guard
            .entry
            .as_ref()
            .is_some_and(|entry| limit_bytes == 0 || entry.bytes.len() as u64 > limit_bytes);
        if should_evict {
            guard.invalidate();
        }
    }
}

#[cfg(test)]
pub fn get_tile_source_cache_limit() -> u64 {
    CUSTOM_MAX_TILE_SOURCE_CACHE_BYTES.load(Ordering::Relaxed)
}

pub fn calculate_tile_cache_limit_for_performance_mode(performance_mode: &str) -> u64 {
    match performance_mode {
        "fast" => 256 * 1024 * 1024,
        "balanced" => 128 * 1024 * 1024,
        "lowMemory" => LOW_MEMORY_TILE_SOURCE_CACHE_BYTES,
        _ => DEFAULT_MAX_TILE_SOURCE_CACHE_BYTES,
    }
}

pub fn oriented_image_dimensions(file_path: &Path) -> Result<(u32, u32), String> {
    oriented_image_dimensions_for_operation(file_path, OperationClass::MetadataOnly)
}

pub(crate) fn oriented_image_dimensions_for_operation(
    file_path: &Path,
    operation: OperationClass,
) -> Result<(u32, u32), String> {
    oriented_decoder_resource_for_operation(file_path, operation)
        .map(|(width, height, _)| (width, height))
}

fn oriented_decoder_resource_for_operation(
    file_path: &Path,
    operation: OperationClass,
) -> Result<(u32, u32, u64), String> {
    if crate::raw_preview::is_bounded_raw(file_path) {
        let (bytes, container_orientation) =
            crate::raw_preview::embedded_preview(file_path, operation)?;
        let mut decoder =
            embedded_jpeg_decoder(&bytes, operation).map_err(|error| error.to_string())?;
        let (width, height) = decoder.dimensions();
        image_resource_policy::validate_dimensions(
            width,
            height,
            &image_resource_policy::PolicyLimits::for_operation(operation),
        )
        .map_err(|error| policy_error(operation, error))?;
        let orientation = container_orientation
            .unwrap_or(decoder.orientation().map_err(|error| error.to_string())?);
        let (width, height) = oriented_dimensions(width, height, orientation);
        return Ok((width, height, decoder.total_bytes()));
    }
    let source = image_resource_policy::ImageSource::open(file_path, operation)
        .map_err(|error| policy_error(operation, error))?;
    let mut decoder = image_resource_policy::decoder_for_source(&source, operation)
        .map_err(|error| format!("Failed to decode image dimensions: {error}"))?;
    let (width, height) = decoder.dimensions();
    let orientation = decoder
        .orientation()
        .map_err(|error| format!("Failed to read image orientation: {}", error))?;
    let decoder_bytes = decoder.total_bytes();
    // This helper only inspects the codec header and orientation. Constructor/input admission
    // already ran in `decoder_for_source`; apply dimension/pixel ceilings here, while leaving
    // full-frame working-memory admission to paths that actually call `from_decoder`.
    let limits = image_resource_policy::PolicyLimits::for_operation(operation);
    image_resource_policy::validate_dimensions(width, height, &limits)
        .map_err(|error| policy_error(operation, error))?;
    let (width, height) = oriented_dimensions(width, height, orientation);
    Ok((width, height, decoder_bytes))
}

#[cfg(test)]
fn decode_image_with_orientation(file_path: &Path) -> Result<DynamicImage, image::ImageError> {
    decode_image_with_orientation_for_operation(file_path, OperationClass::Preview)
}

#[derive(Debug)]
enum ReducedJpegDecode {
    NotApplicable,
    Reduced(DynamicImage),
    Fallback,
}

fn is_jpeg_path(file_path: &Path) -> bool {
    matches!(normalized_extension(file_path).as_deref(), Some("jpg" | "jpeg"))
}

fn reduced_jpeg_policy_error(
    operation: OperationClass,
    error: image_resource_policy::ResourcePolicyError,
) -> image::ImageError {
    image_resource_policy::record_rejection(operation);
    image::ImageError::IoError(std::io::Error::other(error))
}

/// Decode a JPEG with libjpeg-turbo's native 1/2/4/8 IDCT scale. This intentionally handles
/// sequential 8-bit RGB/YCbCr and grayscale JPEGs; progressive, lossless, non-8-bit, CMYK/YCCK,
/// and codec failures use the existing full decoder so their established colour and error
/// semantics remain intact.
#[cfg(test)]
fn try_decode_reduced_jpeg(
    file_path: &Path,
    operation: OperationClass,
    requested_max_dimension: u32,
) -> Result<ReducedJpegDecode, image::ImageError> {
    if !is_jpeg_path(file_path) {
        return Ok(ReducedJpegDecode::NotApplicable);
    }

    let source = match image_resource_policy::ImageSource::open(file_path, operation) {
        Ok(source) => source,
        Err(_) => return Ok(ReducedJpegDecode::Fallback),
    };
    let source_bytes = match source.read_bytes() {
        Ok(bytes) => bytes,
        Err(_) => return Ok(ReducedJpegDecode::Fallback),
    };
    try_decode_reduced_jpeg_bytes(&source_bytes, operation, requested_max_dimension, None)
}

fn try_decode_reduced_jpeg_bytes(
    source_bytes: &[u8],
    operation: OperationClass,
    requested_max_dimension: u32,
    container_orientation: Option<Orientation>,
) -> Result<ReducedJpegDecode, image::ImageError> {
    try_decode_reduced_jpeg_bytes_with_parsed(
        source_bytes,
        None,
        None,
        operation,
        requested_max_dimension,
        container_orientation,
    )
}

fn try_decode_reduced_jpeg_bytes_with_parsed(
    source_bytes: &[u8],
    parsed_orientation: Option<(u32, u32, Orientation)>,
    parsed_decoder: Option<libjpeg_turbo_rs::Decoder<'_>>,
    operation: OperationClass,
    requested_max_dimension: u32,
    container_orientation: Option<Orientation>,
) -> Result<ReducedJpegDecode, image::ImageError> {
    image_checkpoint()?;
    let encoded_len = source_bytes.len() as u64;
    image_resource_policy::validate_decoder_input_reservation(encoded_len, operation)
        .map_err(|error| reduced_jpeg_policy_error(operation, error))?;
    let (orientation_width, orientation_height, orientation) = match parsed_orientation {
        Some(value) => value,
        None => match jpeg_orientation(source_bytes) {
            Ok(value) => value,
            Err(_) => return Ok(ReducedJpegDecode::Fallback),
        },
    };
    let orientation = container_orientation.unwrap_or(orientation);
    image_resource_policy::validate_dimensions(
        orientation_width,
        orientation_height,
        &image_resource_policy::PolicyLimits::for_active_operation(operation),
    )
    .map_err(|error| reduced_jpeg_policy_error(operation, error))?;
    let mut decoder = match parsed_decoder {
        Some(decoder) => decoder,
        None => match libjpeg_turbo_rs::Decoder::new(source_bytes) {
            Ok(decoder) => decoder,
            Err(_) => return Ok(ReducedJpegDecode::Fallback),
        },
    };
    let header = decoder.header();
    let source_width = u32::from(header.width);
    let source_height = u32::from(header.height);
    if source_width != orientation_width || source_height != orientation_height {
        return Ok(ReducedJpegDecode::Fallback);
    }
    // Progressive JPEG retains one 64-coefficient i16 block per component block until all
    // scans are complete (roughly 3-6 source bytes per pixel depending on subsampling). The
    // reduced path's estimate intentionally covers sequential JPEG only; progressive, lossless,
    // and non-8-bit streams use the existing bounded full decoder/fallback semantics.
    if header.is_progressive || header.is_lossless || header.precision != 8 {
        return Ok(ReducedJpegDecode::Fallback);
    }
    let scale = select_jpeg_decode_scale(source_width, source_height, requested_max_dimension);
    let JpegDecodeScale::Reduced(factor) = scale else {
        return Ok(ReducedJpegDecode::NotApplicable);
    };

    let color_space = decoder.jpeg_color_space();
    let (pixel_format, bytes_per_pixel) = match color_space {
        libjpeg_turbo_rs::ColorSpace::Grayscale => (libjpeg_turbo_rs::PixelFormat::Grayscale, 1),
        libjpeg_turbo_rs::ColorSpace::Rgb | libjpeg_turbo_rs::ColorSpace::YCbCr => {
            (libjpeg_turbo_rs::PixelFormat::Rgb, 3)
        }
        libjpeg_turbo_rs::ColorSpace::Cmyk
        | libjpeg_turbo_rs::ColorSpace::Ycck
        | libjpeg_turbo_rs::ColorSpace::Unknown => return Ok(ReducedJpegDecode::Fallback),
    };
    let decoded_width = source_width.div_ceil(factor);
    let decoded_height = source_height.div_ceil(factor);
    let component_sampling = header
        .components
        .iter()
        .map(|component| image_resource_policy::JpegComponentSampling {
            horizontal: component.horizontal_sampling,
            vertical: component.vertical_sampling,
        })
        .collect::<Vec<_>>();
    image_resource_policy::validate_scaled_decoder_memory(
        (source_width, source_height),
        (decoded_width, decoded_height),
        encoded_len,
        bytes_per_pixel,
        factor,
        &component_sampling,
        operation,
    )
    .map_err(|error| reduced_jpeg_policy_error(operation, error))?;

    let Ok(scale) = libjpeg_turbo_rs::ScalingFactor::try_new(1, factor) else {
        return Ok(ReducedJpegDecode::Fallback);
    };
    decoder.set_scale(scale);
    decoder.set_output_format(pixel_format);
    image_checkpoint()?;
    let decoded = match decoder.decode_image() {
        Ok(decoded) => decoded,
        Err(_) => return Ok(ReducedJpegDecode::Fallback),
    };
    image_checkpoint()?;
    let decoded_width = u32::try_from(decoded.width).map_err(|_| {
        reduced_jpeg_policy_error(
            operation,
            image_resource_policy::ResourcePolicyError::AllocationTooLargeForPlatform,
        )
    })?;
    let decoded_height = u32::try_from(decoded.height).map_err(|_| {
        reduced_jpeg_policy_error(
            operation,
            image_resource_policy::ResourcePolicyError::AllocationTooLargeForPlatform,
        )
    })?;
    let mut image = match decoded.pixel_format {
        libjpeg_turbo_rs::PixelFormat::Grayscale => {
            image::GrayImage::from_raw(decoded_width, decoded_height, decoded.data)
                .map(DynamicImage::ImageLuma8)
        }
        libjpeg_turbo_rs::PixelFormat::Rgb => {
            image::RgbImage::from_raw(decoded_width, decoded_height, decoded.data)
                .map(DynamicImage::ImageRgb8)
        }
        _ => None,
    };
    let Some(mut image) = image.take() else {
        return Ok(ReducedJpegDecode::Fallback);
    };
    image.apply_orientation(orientation);
    Ok(ReducedJpegDecode::Reduced(image))
}

#[cfg(test)]
fn decode_image_with_orientation_for_operation(
    file_path: &Path,
    operation: OperationClass,
) -> Result<DynamicImage, image::ImageError> {
    decode_image_with_orientation_with_preview_limit(file_path, operation, None)
}

fn decode_image_with_orientation_for_preview(
    file_path: &Path,
    source_lease: Option<&image_resource_policy::ImageSource>,
    max_dimension: u32,
) -> Result<DynamicImage, image::ImageError> {
    decode_image_with_orientation_with_preview_limit_from_source(
        file_path,
        source_lease,
        OperationClass::Preview,
        Some(max_dimension),
    )
}

#[cfg(test)]
fn decode_image_with_orientation_with_preview_limit(
    file_path: &Path,
    operation: OperationClass,
    preview_max_dimension: Option<u32>,
) -> Result<DynamicImage, image::ImageError> {
    decode_image_with_orientation_with_preview_limit_from_source(
        file_path,
        None,
        operation,
        preview_max_dimension,
    )
}

fn finish_full_decode<D: ImageDecoder>(
    mut decoder: D,
    encoded_len: u64,
    operation: OperationClass,
    preview_max_dimension: Option<u32>,
    container_orientation: Option<Orientation>,
    record_jpeg_full: bool,
) -> Result<DynamicImage, image::ImageError> {
    let (width, height) = decoder.dimensions();
    let decoder_bytes = decoder.total_bytes();
    image_resource_policy::validate_decoder_memory_with_source(
        width,
        height,
        decoder_bytes,
        encoded_len,
        operation,
    )
    .map_err(|error| {
        image_resource_policy::record_rejection(operation);
        image::ImageError::IoError(std::io::Error::other(error))
    })?;
    let orientation = match container_orientation {
        Some(orientation) => orientation,
        None => decoder.orientation()?,
    };
    if let Some(max_dimension) = preview_max_dimension {
        let (oriented_width, oriented_height) = oriented_dimensions(width, height, orientation);
        if oriented_width > max_dimension || oriented_height > max_dimension {
            let output_dimensions = image_resource_policy::preview_resize_dimensions(
                oriented_width,
                oriented_height,
                max_dimension,
            );
            image_resource_policy::validate_resize_memory(
                (oriented_width, oriented_height),
                output_dimensions,
                u64::from(decoder.color_type().bytes_per_pixel()),
                encoded_len,
                decoder_bytes,
                operation,
            )
            .map_err(|error| {
                image_resource_policy::record_rejection(operation);
                image::ImageError::IoError(std::io::Error::other(error))
            })?;
        }
    }
    image_checkpoint()?;
    let mut image = DynamicImage::from_decoder(decoder)?;
    image_checkpoint()?;
    image.apply_orientation(orientation);
    if record_jpeg_full {
        record_jpeg_full_decode(image.width(), image.height());
    }
    Ok(image)
}

fn decode_image_with_orientation_with_preview_limit_from_source(
    file_path: &Path,
    source_lease: Option<&image_resource_policy::ImageSource>,
    operation: OperationClass,
    preview_max_dimension: Option<u32>,
) -> Result<DynamicImage, image::ImageError> {
    image_checkpoint()?;

    if crate::raw_preview::is_bounded_raw(file_path) {
        let (bytes, container_orientation) = match source_lease {
            Some(source) => {
                crate::raw_preview::embedded_preview_from_source(file_path, source, operation)
            }
            None => crate::raw_preview::embedded_preview(file_path, operation),
        }
        .map_err(|error| image::ImageError::IoError(std::io::Error::other(error)))?;
        return decode_embedded_jpeg(
            &bytes,
            operation,
            preview_max_dimension,
            container_orientation,
        );
    }

    let owned_source;
    let source = match source_lease {
        Some(source) => source,
        None => {
            owned_source = image_resource_policy::ImageSource::open(file_path, operation).map_err(
                |error| {
                    image_resource_policy::record_rejection(operation);
                    image::ImageError::IoError(std::io::Error::other(error))
                },
            )?;
            &owned_source
        }
    };

    if let Some(max_dimension) = preview_max_dimension {
        if is_jpeg_path(file_path) {
            image_resource_policy::validate_decoder_input_reservation(
                source.encoded_len(),
                operation,
            )
            .map_err(|error| reduced_jpeg_policy_error(operation, error))?;
            let source_bytes = source.read_bytes().map_err(|error| {
                image_resource_policy::record_rejection(operation);
                image::ImageError::IoError(std::io::Error::other(error))
            })?;
            match try_decode_reduced_jpeg_bytes(&source_bytes, operation, max_dimension, None)? {
                ReducedJpegDecode::Reduced(image) => {
                    record_jpeg_reduced_decode(operation, image.width(), image.height());
                    return Ok(image);
                }
                ReducedJpegDecode::Fallback => {
                    record_jpeg_fallback();
                }
                ReducedJpegDecode::NotApplicable => {}
            }
            // Reuse the already-read JPEG bytes directly instead of opening and reading the
            // file from disk a second time on non-reduced or fallback JPEG decode paths.
            let decoder = image_resource_policy::decoder_for_bytes(&source_bytes, operation)?;
            return finish_full_decode(
                decoder,
                source.encoded_len(),
                operation,
                preview_max_dimension,
                None,
                true,
            );
        }
    }

    let decoder = image_resource_policy::decoder_for_source(source, operation)?;
    finish_full_decode(
        decoder,
        source.encoded_len(),
        operation,
        preview_max_dimension,
        None,
        is_jpeg_path(file_path),
    )
}

fn embedded_jpeg_decoder(
    bytes: &[u8],
    operation: OperationClass,
) -> Result<impl ImageDecoder + '_, image::ImageError> {
    image_resource_policy::validate_decoder_input_reservation(bytes.len() as u64, operation)
        .map_err(|error| reduced_jpeg_policy_error(operation, error))?;
    let mut reader =
        ImageReader::with_format(std::io::Cursor::new(bytes), image::ImageFormat::Jpeg);
    let policy = image_resource_policy::PolicyLimits::for_active_operation(operation);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(policy.max_dimension);
    limits.max_image_height = Some(policy.max_dimension);
    limits.max_alloc = Some(policy.max_working_bytes);
    reader.limits(limits);
    reader.into_decoder()
}

fn load_embedded_raw_image(
    path: &Path,
    source_lease: Option<&image_resource_policy::ImageSource>,
    operation: OperationClass,
    max_dimension: Option<u32>,
) -> Result<(DynamicImage, Option<Vec<u8>>), image::ImageError> {
    let (bytes, container_orientation) = match source_lease {
        Some(source) => crate::raw_preview::embedded_preview_from_source(path, source, operation),
        None => crate::raw_preview::embedded_preview(path, operation),
    }
    .map_err(|error| image::ImageError::IoError(std::io::Error::other(error)))?;
    let mut decoder = embedded_jpeg_decoder(&bytes, operation)?;
    let (width, height) = decoder.dimensions();
    let exif_orientation = decoder.orientation()?;
    let profile = decoder.icc_profile()?;
    let parsed_turbo = if let Some(profile) = &profile {
        image_resource_policy::validate_metadata_bytes(
            profile.len() as u64,
            &image_resource_policy::PolicyLimits::for_active_operation(operation),
        )
        .map_err(|error| reduced_jpeg_policy_error(operation, error))?;
        let turbo = libjpeg_turbo_rs::Decoder::new(&bytes).map_err(|error| {
            image::ImageError::IoError(std::io::Error::other(error.to_string()))
        })?;
        if matches!(
            turbo.jpeg_color_space(),
            libjpeg_turbo_rs::ColorSpace::Cmyk | libjpeg_turbo_rs::ColorSpace::Ycck
        ) {
            return Err(image::ImageError::IoError(std::io::Error::other(
                "Embedded RAW CMYK/YCCK profile cannot be preserved after RGB decoding",
            )));
        }
        Some(turbo)
    } else {
        None
    };

    if let Some(bound) = max_dimension {
        match try_decode_reduced_jpeg_bytes_with_parsed(
            &bytes,
            Some((width, height, exif_orientation)),
            parsed_turbo,
            operation,
            bound,
            container_orientation,
        )? {
            ReducedJpegDecode::Reduced(image) => {
                drop(decoder);
                record_jpeg_reduced_decode(operation, image.width(), image.height());
                return Ok((image, profile));
            }
            ReducedJpegDecode::Fallback => record_jpeg_fallback(),
            ReducedJpegDecode::NotApplicable => {}
        }
    }

    let effective_orientation = container_orientation.unwrap_or(exif_orientation);
    let image = finish_full_decode(
        decoder,
        bytes.len() as u64,
        operation,
        max_dimension,
        Some(effective_orientation),
        true,
    )?;
    Ok((image, profile))
}

fn encode_generated_jpeg(
    image: DynamicImage,
    output: &mut std::io::Cursor<Vec<u8>>,
    profile: Option<Vec<u8>>,
) -> Result<(), image::ImageError> {
    let mut encoder = image::codecs::jpeg::JpegEncoder::new(output);
    if let Some(profile) = profile {
        encoder.set_icc_profile(profile).map_err(image::ImageError::Unsupported)?;
    }
    if let DynamicImage::ImageLuma8(gray) = image {
        encoder.encode_image(&gray)
    } else {
        encoder.encode_image(&image.into_rgb8())
    }
}

fn decode_embedded_jpeg(
    bytes: &[u8],
    operation: OperationClass,
    max_dimension: Option<u32>,
    container_orientation: Option<Orientation>,
) -> Result<DynamicImage, image::ImageError> {
    if let Some(bound) = max_dimension {
        match try_decode_reduced_jpeg_bytes(bytes, operation, bound, container_orientation)? {
            ReducedJpegDecode::Reduced(image) => {
                record_jpeg_reduced_decode(operation, image.width(), image.height());
                return Ok(image);
            }
            ReducedJpegDecode::Fallback => record_jpeg_fallback(),
            ReducedJpegDecode::NotApplicable => {}
        }
    }
    let decoder = embedded_jpeg_decoder(bytes, operation)?;
    finish_full_decode(
        decoder,
        bytes.len() as u64,
        operation,
        max_dimension,
        container_orientation,
        true,
    )
}

fn image_checkpoint() -> Result<(), image::ImageError> {
    crate::media_executor::checkpoint()
        .map_err(|error| image::ImageError::IoError(std::io::Error::other(error)))
}

fn oriented_dimensions(width: u32, height: u32, orientation: Orientation) -> (u32, u32) {
    match orientation {
        Orientation::Rotate90
        | Orientation::Rotate270
        | Orientation::Rotate90FlipH
        | Orientation::Rotate270FlipH => (height, width),
        _ => (width, height),
    }
}

fn jpeg_orientation(source: &[u8]) -> Result<(u32, u32, Orientation), String> {
    let reader = ImageReader::new(std::io::Cursor::new(source))
        .with_guessed_format()
        .map_err(|error| format!("Failed to read JPEG orientation: {}", error))?;
    let mut decoder = reader
        .into_decoder()
        .map_err(|error| format!("Failed to decode JPEG orientation: {}", error))?;
    let (width, height) = decoder.dimensions();
    let orientation = decoder
        .orientation()
        .map_err(|error| format!("Failed to decode JPEG orientation: {}", error))?;
    Ok((width, height, orientation))
}

fn inverse_oriented_pixel(
    x: u32,
    y: u32,
    raw_width: u32,
    raw_height: u32,
    orientation: Orientation,
) -> (u32, u32) {
    match orientation {
        Orientation::NoTransforms => (x, y),
        Orientation::Rotate90 => (y, raw_height - 1 - x),
        Orientation::Rotate180 => (raw_width - 1 - x, raw_height - 1 - y),
        Orientation::Rotate270 => (raw_width - 1 - y, x),
        Orientation::FlipHorizontal => (raw_width - 1 - x, y),
        Orientation::FlipVertical => (x, raw_height - 1 - y),
        Orientation::Rotate90FlipH => (y, x),
        Orientation::Rotate270FlipH => (raw_width - 1 - y, raw_height - 1 - x),
    }
}

fn raw_tile_bounds(
    displayed_bounds: TileBounds,
    raw_width: u32,
    raw_height: u32,
    orientation: Orientation,
) -> TileBounds {
    let right = displayed_bounds.x + displayed_bounds.width - 1;
    let bottom = displayed_bounds.y + displayed_bounds.height - 1;
    let corners = [
        inverse_oriented_pixel(
            displayed_bounds.x,
            displayed_bounds.y,
            raw_width,
            raw_height,
            orientation,
        ),
        inverse_oriented_pixel(right, displayed_bounds.y, raw_width, raw_height, orientation),
        inverse_oriented_pixel(displayed_bounds.x, bottom, raw_width, raw_height, orientation),
        inverse_oriented_pixel(right, bottom, raw_width, raw_height, orientation),
    ];
    let min_x = corners.iter().map(|(x, _)| *x).min().unwrap();
    let max_x = corners.iter().map(|(x, _)| *x).max().unwrap();
    let min_y = corners.iter().map(|(_, y)| *y).min().unwrap();
    let max_y = corners.iter().map(|(_, y)| *y).max().unwrap();
    TileBounds { x: min_x, y: min_y, width: max_x - min_x + 1, height: max_y - min_y + 1 }
}

fn generate_jpeg_tile(source: &[u8], bounds: TileBounds) -> Result<Vec<u8>, String> {
    crate::media_executor::checkpoint()?;
    let limits = image_resource_policy::PolicyLimits::for_active_operation(OperationClass::Tile);
    image_resource_policy::validate_input_bytes(source.len() as u64, &limits)
        .map_err(|error| policy_error(OperationClass::Tile, error))?;
    let (raw_width, raw_height, orientation) = jpeg_orientation(source)?;
    image_resource_policy::validate_dimensions(raw_width, raw_height, &limits)
        .map_err(|error| policy_error(OperationClass::Tile, error))?;
    let (oriented_width, oriented_height) = oriented_dimensions(raw_width, raw_height, orientation);
    let bounds_in_range = bounds.width > 0
        && bounds.height > 0
        && bounds.x.checked_add(bounds.width).is_some_and(|end_x| end_x <= oriented_width)
        && bounds.y.checked_add(bounds.height).is_some_and(|end_y| end_y <= oriented_height);
    if !bounds_in_range {
        return Err(format!(
            "Requested JPEG tile bounds ({}, {}, {}x{}) exceed oriented image dimensions ({}x{})",
            bounds.x, bounds.y, bounds.width, bounds.height, oriented_width, oriented_height
        ));
    }
    let raw_bounds = raw_tile_bounds(bounds, raw_width, raw_height, orientation);
    validate_jpeg_tile_scratch(source, raw_bounds)?;
    image_resource_policy::validate_output_dimensions(raw_bounds.width, raw_bounds.height, &limits)
        .map_err(|error| policy_error(OperationClass::Tile, error))?;
    image_resource_policy::validate_working_memory(
        raw_bounds.width,
        raw_bounds.height,
        4,
        2,
        &limits,
    )
    .map_err(|error| policy_error(OperationClass::Tile, error))?;
    let tile = libjpeg_turbo_rs::decompress_cropped(
        source,
        CropRegion {
            x: raw_bounds.x as usize,
            y: raw_bounds.y as usize,
            width: raw_bounds.width as usize,
            height: raw_bounds.height as usize,
        },
    )
    .map_err(|error| format!("Failed to decode JPEG tile: {}", error))?;

    crate::media_executor::checkpoint()?;
    if tile.width == 0 || tile.height == 0 {
        return Err("Decoded tile is empty".to_string());
    }

    let decoded_width = u32::try_from(tile.width)
        .map_err(|_| "Decoded JPEG tile width is too large".to_string())?;
    let decoded_height = u32::try_from(tile.height)
        .map_err(|_| "Decoded JPEG tile height is too large".to_string())?;
    if decoded_width < raw_bounds.width || decoded_height < raw_bounds.height {
        return Err("Decoded JPEG tile is smaller than the requested crop".to_string());
    }

    let decoded_tile =
        jpeg_tile_to_dynamic_image(decoded_width, decoded_height, tile.pixel_format, tile.data)?;
    // libjpeg-turbo aligns the crop origin to an MCU boundary. The extra pixels
    // therefore precede the requested rectangle on the left/top edges.
    let extra_left = decoded_width - raw_bounds.width;
    let extra_top = decoded_height - raw_bounds.height;
    let mut oriented_tile =
        decoded_tile.crop_imm(extra_left, extra_top, raw_bounds.width, raw_bounds.height);
    oriented_tile.apply_orientation(orientation);
    let oriented_tile = oriented_tile.into_rgb8();

    crate::media_executor::checkpoint()?;
    libjpeg_turbo_rs::compress(
        oriented_tile.as_raw(),
        oriented_tile.width() as usize,
        oriented_tile.height() as usize,
        libjpeg_turbo_rs::PixelFormat::Rgb,
        92,
        Subsampling::S444,
    )
    .map_err(|error| format!("Failed to encode JPEG tile: {}", error))
}

fn jpeg_tile_to_dynamic_image(
    width: u32,
    height: u32,
    pixel_format: libjpeg_turbo_rs::PixelFormat,
    data: Vec<u8>,
) -> Result<DynamicImage, String> {
    let pixel_count = usize::try_from(width)
        .ok()
        .and_then(|w| usize::try_from(height).ok().and_then(|h| w.checked_mul(h)))
        .ok_or_else(|| "Decoded JPEG tile dimensions overflowed".to_string())?;
    let expected_len = pixel_count
        .checked_mul(pixel_format.bytes_per_pixel())
        .ok_or_else(|| "Decoded JPEG tile buffer size overflowed".to_string())?;
    if data.len() != expected_len {
        return Err(format!(
            "Decoded JPEG tile has invalid pixel data length: expected {expected_len}, got {}",
            data.len()
        ));
    }

    match pixel_format {
        libjpeg_turbo_rs::PixelFormat::Rgb => image::RgbImage::from_raw(width, height, data)
            .map(DynamicImage::ImageRgb8)
            .ok_or_else(|| "Decoded JPEG tile has invalid RGB pixel data".to_string()),
        libjpeg_turbo_rs::PixelFormat::Grayscale => image::GrayImage::from_raw(width, height, data)
            .map(DynamicImage::ImageLuma8)
            .ok_or_else(|| "Decoded JPEG tile has invalid grayscale pixel data".to_string()),
        libjpeg_turbo_rs::PixelFormat::Cmyk => {
            // JPEG CMYK/YCCK decoded by libjpeg-turbo uses complement form
            // (0 = full ink, 255 = no ink): R = C * K / 255, matching libjpeg-turbo & zune-jpeg.
            let rgb_len = pixel_count
                .checked_mul(3)
                .ok_or_else(|| "Decoded JPEG tile RGB buffer size overflowed".to_string())?;
            let mut rgb = Vec::with_capacity(rgb_len);
            for pixel in data.as_chunks::<4>().0 {
                let k = u16::from(pixel[3]);
                rgb.push(((u16::from(pixel[0]) * k + 127) / 255) as u8);
                rgb.push(((u16::from(pixel[1]) * k + 127) / 255) as u8);
                rgb.push(((u16::from(pixel[2]) * k + 127) / 255) as u8);
            }
            image::RgbImage::from_raw(width, height, rgb)
                .map(DynamicImage::ImageRgb8)
                .ok_or_else(|| "Decoded JPEG tile has invalid CMYK pixel data".to_string())
        }
        format => {
            let (Some(r_off), Some(g_off), Some(b_off)) =
                (format.red_offset(), format.green_offset(), format.blue_offset())
            else {
                return Err(format!("Unsupported decoded JPEG tile pixel format: {format:?}"));
            };
            let bpp = format.bytes_per_pixel();
            let rgb_len = pixel_count
                .checked_mul(3)
                .ok_or_else(|| "Decoded JPEG tile RGB buffer size overflowed".to_string())?;
            let mut rgb = Vec::with_capacity(rgb_len);
            for pixel in data.chunks_exact(bpp) {
                rgb.push(pixel[r_off]);
                rgb.push(pixel[g_off]);
                rgb.push(pixel[b_off]);
            }
            image::RgbImage::from_raw(width, height, rgb)
                .map(DynamicImage::ImageRgb8)
                .ok_or_else(|| "Decoded JPEG tile has invalid pixel data".to_string())
        }
    }
}

fn validate_jpeg_tile_scratch(source: &[u8], bounds: TileBounds) -> Result<(), String> {
    // libjpeg-turbo-rs 0.6 allocates full MCU-aligned component planes even for cropped
    // decoding. Progressive/lossless modes also retain coefficients or full output. A small
    // requested tile alone is therefore insufficient admission evidence.
    let decoder = libjpeg_turbo_rs::Decoder::new(source)
        .map_err(|error| format!("Failed to inspect JPEG tile: {error}"))?;
    let header = decoder.header();
    let max_h = header
        .components
        .iter()
        .map(|c| u64::from(c.horizontal_sampling))
        .max()
        .unwrap_or(1)
        .max(1);
    let max_v =
        header.components.iter().map(|c| u64::from(c.vertical_sampling)).max().unwrap_or(1).max(1);
    let mcus_x = u64::from(header.width).div_ceil(max_h * 8);
    let mcus_y = u64::from(header.height).div_ceil(max_v * 8);
    let estimate = || -> Result<u64, image_resource_policy::ResourcePolicyError> {
        use image_resource_policy::ResourcePolicyError;
        let mut planes = 0u64;
        for component in &header.components {
            let bytes = image_resource_policy::checked_allocation_bytes(
                mcus_x * u64::from(component.horizontal_sampling) * 8,
                mcus_y * u64::from(component.vertical_sampling) * 8,
                1,
                1,
            )?;
            planes = planes.checked_add(bytes).ok_or(ResourcePolicyError::AllocationOverflow)?;
        }
        let plane_count =
            if header.is_progressive || header.is_lossless || header.precision > 8 { 8 } else { 3 };
        let output = image_resource_policy::checked_allocation_bytes(
            u64::from(bounds.width) + 32,
            u64::from(header.height),
            8,
            1,
        )?;
        let tile = image_resource_policy::checked_allocation_bytes(
            u64::from(bounds.width) + 32,
            u64::from(bounds.height) + 32,
            16,
            1,
        )?;
        planes
            .checked_mul(plane_count)
            .and_then(|n| n.checked_add((source.len() as u64).checked_mul(4)?))
            .and_then(|n| n.checked_add(output))
            .and_then(|n| n.checked_add(tile))
            .ok_or(ResourcePolicyError::AllocationOverflow)
    };
    let bytes = estimate().map_err(|error| policy_error(OperationClass::Tile, error))?;
    let max = image_resource_policy::PolicyLimits::for_active_operation(OperationClass::Tile)
        .max_working_bytes;
    if bytes > max {
        return Err(policy_error(
            OperationClass::Tile,
            image_resource_policy::ResourcePolicyError::WorkingBytesExceedLimit { bytes, max },
        ));
    }
    Ok(())
}

fn cached_thumbnail_formats(file_path: &Path, cache_hash: &str) -> &'static [GeneratedImageFormat] {
    if should_reuse_raw_native_placeholder(file_path, cache_hash) {
        return &[GeneratedImageFormat::Jpeg, GeneratedImageFormat::Svg];
    }

    if native_codecs::should_prefer_native_thumbnail(file_path) {
        &[GeneratedImageFormat::Jpeg]
    } else {
        &[GeneratedImageFormat::Jpeg, GeneratedImageFormat::Svg]
    }
}

fn cached_preview_formats(file_path: &Path, cache_hash: &str) -> &'static [GeneratedImageFormat] {
    if should_reuse_raw_native_placeholder(file_path, cache_hash) {
        return &[GeneratedImageFormat::Jpeg, GeneratedImageFormat::Png, GeneratedImageFormat::Svg];
    }

    if native_codecs::should_prefer_native_preview(file_path) {
        &[GeneratedImageFormat::Jpeg]
    } else if normalized_extension(file_path).as_deref().is_some_and(is_raw_extension) {
        &[GeneratedImageFormat::Jpeg, GeneratedImageFormat::Png, GeneratedImageFormat::Svg]
    } else {
        &[GeneratedImageFormat::Jpeg, GeneratedImageFormat::Png]
    }
}

fn should_reuse_raw_native_placeholder(file_path: &Path, cache_hash: &str) -> bool {
    is_raw_native_preferred(file_path) && raw_native_decode_failure_is_known(cache_hash)
}

fn remember_raw_native_decode_failure(file_path: &Path, cache_hash: &str) {
    if !is_raw_native_preferred(file_path) {
        return;
    }

    let cache = RAW_NATIVE_DECODE_FAILURE_CACHE.get_or_init(|| Mutex::new(HashSet::new()));
    let Ok(mut guard) = cache.lock() else {
        return;
    };

    if guard.len() >= MAX_RAW_NATIVE_DECODE_FAILURES {
        guard.clear();
    }
    guard.insert(cache_hash.to_string());
}

fn raw_native_decode_failure_is_known(cache_hash: &str) -> bool {
    RAW_NATIVE_DECODE_FAILURE_CACHE
        .get()
        .and_then(|cache| cache.lock().ok().map(|guard| guard.contains(cache_hash)))
        .unwrap_or(false)
}

pub fn raw_native_decode_failure_count() -> usize {
    RAW_NATIVE_DECODE_FAILURE_CACHE
        .get()
        .and_then(|cache| cache.lock().ok().map(|guard| guard.len()))
        .unwrap_or(0)
}

pub fn clear_raw_native_decode_failure_cache() -> usize {
    let Some(cache) = RAW_NATIVE_DECODE_FAILURE_CACHE.get() else {
        return 0;
    };
    let Ok(mut guard) = cache.lock() else {
        return 0;
    };
    let count = guard.len();
    guard.clear();
    count
}

fn is_raw_native_preferred(file_path: &Path) -> bool {
    normalized_extension(file_path).as_deref().is_some_and(is_raw_extension)
        && (native_codecs::should_prefer_native_thumbnail(file_path)
            || native_codecs::should_prefer_native_preview(file_path))
}

fn known_fallback_thumbnail_svg(file_path: &Path, error: &image::ImageError) -> Option<String> {
    if matches!(error, image::ImageError::IoError(_)) {
        return None;
    }

    let extension = normalized_extension(file_path)?;
    if !matches!(extension.as_str(), "heic" | "heif" | "avif" | "svg")
        && !is_raw_extension(&extension)
    {
        return None;
    }

    Some(placeholder_thumbnail_svg(&extension))
}

fn known_fallback_preview_svg(file_path: &Path, error: &image::ImageError) -> Option<String> {
    if matches!(error, image::ImageError::IoError(_)) {
        return None;
    }

    let extension = normalized_extension(file_path)?;
    if !is_raw_extension(&extension) {
        return None;
    }

    Some(placeholder_preview_svg(&extension))
}

fn normalized_extension(path: &Path) -> Option<String> {
    path.extension()
        .and_then(|extension| extension.to_str())
        .map(|extension| extension.to_ascii_lowercase())
}

fn is_raw_extension(extension: &str) -> bool {
    matches!(
        extension,
        "dng"
            | "cr2"
            | "cr3"
            | "nef"
            | "nrw"
            | "arw"
            | "srf"
            | "sr2"
            | "raf"
            | "orf"
            | "rw2"
            | "pef"
            | "srw"
    )
}

fn placeholder_thumbnail_svg(extension: &str) -> String {
    let format_label = match extension {
        "heic" => "HEIC".to_string(),
        "heif" => "HEIF".to_string(),
        "avif" => "AVIF".to_string(),
        "svg" => "SVG".to_string(),
        extension if is_raw_extension(extension) => extension.to_ascii_uppercase(),
        _ => "IMAGE".to_string(),
    };

    let canvas_size = THUMBNAIL_SIZE;
    let inner_size = THUMBNAIL_SIZE.saturating_sub(24);
    format!(
        concat!(
            "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{canvas}\" height=\"{canvas}\" ",
            "viewBox=\"0 0 {canvas} {canvas}\">",
            "<rect width=\"{canvas}\" height=\"{canvas}\" fill=\"#1f2933\"/>",
            "<rect x=\"12\" y=\"12\" width=\"{inner}\" height=\"{inner}\" rx=\"10\" fill=\"#2e3c4b\"/>",
            "<text x=\"50%\" y=\"47%\" fill=\"#e5edf5\" text-anchor=\"middle\" ",
            "font-family=\"Arial, sans-serif\" font-size=\"20\">{label}</text>",
            "<text x=\"50%\" y=\"66%\" fill=\"#9eb0c2\" text-anchor=\"middle\" ",
            "font-family=\"Arial, sans-serif\" font-size=\"11\">Preview unavailable</text>",
            "</svg>"
        ),
        canvas = canvas_size,
        inner = inner_size,
        label = format_label
    )
}

const PREVIEW_PLACEHOLDER_SIZE: u32 = 1024;

fn placeholder_preview_svg(extension: &str) -> String {
    let format_label = extension.to_ascii_uppercase();
    format!(
        concat!(
            "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"{size}\" height=\"{size}\" ",
            "viewBox=\"0 0 {size} {size}\">",
            "<rect width=\"{size}\" height=\"{size}\" fill=\"#111827\"/>",
            "<rect x=\"96\" y=\"96\" width=\"832\" height=\"832\" rx=\"36\" fill=\"#1f2937\"/>",
            "<text x=\"50%\" y=\"45%\" fill=\"#f8fafc\" text-anchor=\"middle\" ",
            "font-family=\"Arial, sans-serif\" font-size=\"104\">{label}</text>",
            "<text x=\"50%\" y=\"58%\" fill=\"#cbd5e1\" text-anchor=\"middle\" ",
            "font-family=\"Arial, sans-serif\" font-size=\"32\">RAW preview unavailable</text>",
            "<text x=\"50%\" y=\"66%\" fill=\"#94a3b8\" text-anchor=\"middle\" ",
            "font-family=\"Arial, sans-serif\" font-size=\"24\">Showing sidecar metadata when present</text>",
            "</svg>"
        ),
        size = PREVIEW_PLACEHOLDER_SIZE,
        label = format_label
    )
}

fn parse_modified_epoch_nanos(value: &str) -> Option<u128> {
    const MIN_NANOSECOND_TIMESTAMP: u128 = 1_000_000_000_000_000;
    let timestamp = value.parse::<u128>().ok()?;
    Some(if timestamp >= MIN_NANOSECOND_TIMESTAMP {
        timestamp
    } else {
        timestamp.saturating_mul(1_000_000_000)
    })
}

/// Validates that `cache_root` is not redirected (symlink/reparse) and that `path` is a
/// non-symlink, non-reparse regular file canonically contained within `cache_root`.
pub(crate) fn validate_cached_file_in_root(cache_root: &Path, path: &Path) -> Option<fs::Metadata> {
    if is_redirected_cache_root(cache_root) {
        return None;
    }
    let canonical_root = fs::canonicalize(cache_root).ok()?;
    let metadata = fs::symlink_metadata(path).ok()?;
    if metadata.file_type().is_symlink()
        || !metadata.file_type().is_file()
        || is_windows_reparse_point(&metadata)
    {
        return None;
    }
    let canonical_path = fs::canonicalize(path).ok()?;
    if !canonical_path.starts_with(&canonical_root) {
        return None;
    }
    Some(metadata)
}

fn cache_entry_last_activity(metadata: &fs::Metadata) -> SystemTime {
    let modified = metadata.modified().unwrap_or(UNIX_EPOCH);
    match metadata.accessed() {
        Ok(accessed) if accessed > modified => accessed,
        _ => modified,
    }
}

fn touch_cache_file_best_effort(cache_root: &Path, path: &Path, now: SystemTime) {
    let Some(expected_meta) = validate_cached_file_in_root(cache_root, path) else {
        return;
    };
    let mut options = fs::OpenOptions::new();
    #[cfg(windows)]
    {
        let _ = &expected_meta;
        use std::os::windows::fs::OpenOptionsExt;
        // FILE_WRITE_ATTRIBUTES (0x0100) updates timestamps without requiring write data access;
        // FILE_FLAG_OPEN_REPARSE_POINT (0x0020_0000) prevents TOCTOU symlink/reparse following.
        const FILE_WRITE_ATTRIBUTES: u32 = 0x0100;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.access_mode(FILE_WRITE_ATTRIBUTES).custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }
    #[cfg(unix)]
    {
        options.write(true);
        #[cfg(all(target_os = "linux", any(target_arch = "x86_64", target_arch = "x86")))]
        {
            use std::os::unix::fs::OpenOptionsExt;
            const O_NOFOLLOW: i32 = 0o400000;
            options.custom_flags(O_NOFOLLOW);
        }
        #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
        {
            use std::os::unix::fs::OpenOptionsExt;
            const O_NOFOLLOW: i32 = 0o100000;
            options.custom_flags(O_NOFOLLOW);
        }
        #[cfg(target_os = "macos")]
        {
            use std::os::unix::fs::OpenOptionsExt;
            const O_NOFOLLOW: i32 = 0x0100;
            options.custom_flags(O_NOFOLLOW);
        }
    }
    #[cfg(not(any(windows, unix)))]
    {
        let _ = &expected_meta;
        options.write(true);
    }
    let Ok(file) = options.open(path) else {
        return;
    };
    let Ok(opened_meta) = file.metadata() else {
        return;
    };
    if opened_meta.file_type().is_symlink()
        || !opened_meta.file_type().is_file()
        || is_windows_reparse_point(&opened_meta)
    {
        return;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if opened_meta.dev() != expected_meta.dev() || opened_meta.ino() != expected_meta.ino() {
            return;
        }
    }
    let times = fs::FileTimes::new().set_modified(now).set_accessed(now);
    let _ = file.set_times(times);
}

fn cached_asset_from_disk(
    cache_root: &Path,
    cache_hash: &str,
    formats: &[GeneratedImageFormat],
    svg_dimensions: Option<(u32, u32)>,
) -> Option<GeneratedImageAsset> {
    if is_redirected_cache_root(cache_root) {
        return None;
    }
    for format in formats {
        let path = cache_root.join(format!("{}.{}", cache_hash, format.extension()));
        let Some(metadata) = validate_cached_file_in_root(cache_root, &path) else {
            continue;
        };
        let now = SystemTime::now();
        let last_activity = cache_entry_last_activity(&metadata);
        if now.duration_since(last_activity).is_ok_and(|age| age >= CACHE_HIT_TOUCH_INTERVAL) {
            touch_cache_file_best_effort(cache_root, &path, now);
        }
        let dimensions = if *format == GeneratedImageFormat::Svg { svg_dimensions } else { None };
        return Some(build_generated_image_asset_with_size(
            &path,
            cache_hash,
            *format,
            dimensions,
            Some(metadata.len()),
        ));
    }

    None
}

fn generated_asset_path(root: &Path, cache_hash: &str, format: GeneratedImageFormat) -> PathBuf {
    root.join(format!("{}.{}", cache_hash, format.extension()))
}

fn store_generated_asset(
    generation: &CacheGeneration,
    root: &Path,
    cache_hash: &str,
    format: GeneratedImageFormat,
    bytes: &[u8],
    dimensions: Option<(u32, u32)>,
) -> Result<GeneratedImageAsset, String> {
    generation.checkpoint()?;
    let asset_path = generated_asset_path(root, cache_hash, format);
    if asset_path.is_file() {
        generation.validate_source()?;
        return Ok(build_generated_image_asset(&asset_path, cache_hash, format, dimensions));
    }

    write_cache_file(generation, &asset_path, bytes).map_err(|error| {
        format!("Failed to write generated cache file '{}': {}", asset_path.display(), error)
    })?;
    let size_bytes = bytes.len() as u64;
    record_cache_write(root, size_bytes, cleanup_cache_best_effort);

    let resolved_dimensions =
        dimensions.or_else(|| generated_asset_dimensions_from_bytes(bytes, format));
    Ok(build_generated_image_asset_with_size(
        &asset_path,
        cache_hash,
        format,
        resolved_dimensions,
        Some(size_bytes),
    ))
}

fn generated_asset_dimensions_from_bytes(
    bytes: &[u8],
    format: GeneratedImageFormat,
) -> Option<(u32, u32)> {
    let image_format = match format {
        GeneratedImageFormat::Svg => return Some((THUMBNAIL_SIZE, THUMBNAIL_SIZE)),
        GeneratedImageFormat::Jpeg => image::ImageFormat::Jpeg,
        GeneratedImageFormat::Png => image::ImageFormat::Png,
    };
    ImageReader::with_format(std::io::Cursor::new(bytes), image_format).into_dimensions().ok()
}

fn build_generated_image_asset(
    asset_path: &Path,
    cache_hash: &str,
    format: GeneratedImageFormat,
    dimensions: Option<(u32, u32)>,
) -> GeneratedImageAsset {
    build_generated_image_asset_with_size(
        asset_path,
        cache_hash,
        format,
        dimensions,
        fs::metadata(asset_path).ok().map(|metadata| metadata.len()),
    )
}

fn build_generated_image_asset_with_size(
    asset_path: &Path,
    cache_hash: &str,
    format: GeneratedImageFormat,
    dimensions: Option<(u32, u32)>,
    file_size_bytes: Option<u64>,
) -> GeneratedImageAsset {
    let resolved_dimensions = dimensions.or_else(|| generated_asset_dimensions(asset_path, format));
    GeneratedImageAsset {
        file_path: asset_path.to_string_lossy().to_string(),
        cache_key: cache_hash.to_string(),
        media_path: crate::media_protocol::generated_media_path(asset_path),
        width: resolved_dimensions.map(|(width, _)| width),
        height: resolved_dimensions.map(|(_, height)| height),
        file_size_bytes,
    }
}

fn generated_asset_dimensions(
    asset_path: &Path,
    format: GeneratedImageFormat,
) -> Option<(u32, u32)> {
    if format == GeneratedImageFormat::Svg {
        return Some((THUMBNAIL_SIZE, THUMBNAIL_SIZE));
    }

    image::image_dimensions(asset_path).ok()
}

#[cfg(test)]
thread_local! {
    static TEST_TEMP_GENERATED_ASSET_ROOT: RefCell<Option<PathBuf>> = const { RefCell::new(None) };
}

#[cfg(test)]
struct ScopedTempGeneratedAssetRoot {
    previous: Option<PathBuf>,
}

#[cfg(test)]
impl ScopedTempGeneratedAssetRoot {
    fn new(path: PathBuf) -> Self {
        let previous = TEST_TEMP_GENERATED_ASSET_ROOT.with(|slot| slot.borrow_mut().replace(path));
        Self { previous }
    }
}

#[cfg(test)]
impl Drop for ScopedTempGeneratedAssetRoot {
    fn drop(&mut self) {
        TEST_TEMP_GENERATED_ASSET_ROOT.with(|slot| {
            *slot.borrow_mut() = self.previous.take();
        });
    }
}

pub(crate) fn temp_generated_asset_root() -> PathBuf {
    #[cfg(test)]
    {
        if let Some(overridden) = TEST_TEMP_GENERATED_ASSET_ROOT.with(|slot| slot.borrow().clone())
        {
            return overridden;
        }
        std::env::temp_dir().join(format!(
            "lightframe-generated-assets-test-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ))
    }
    #[cfg(not(test))]
    {
        std::env::temp_dir().join("lightframe-generated-assets")
    }
}

#[cfg(test)]
pub(crate) fn get_or_create_cached_png_asset(
    file_path: &Path,
    cache_root: &Path,
    cache_key: &str,
    encode_png: impl FnOnce() -> Result<(Vec<u8>, Option<(u32, u32)>), String>,
) -> Result<GeneratedImageAsset, String> {
    let generation = CacheGeneration::capture(cache_root)?;
    get_or_create_cached_png_asset_with_generation(
        file_path, cache_root, cache_key, generation, encode_png,
    )
}

pub(crate) fn get_or_create_cached_png_asset_with_generation(
    file_path: &Path,
    cache_root: &Path,
    cache_key: &str,
    generation: CacheGeneration,
    encode_png: impl FnOnce() -> Result<(Vec<u8>, Option<(u32, u32)>), String>,
) -> Result<GeneratedImageAsset, String> {
    generation.ensure_current()?;
    let metadata = resolve_source_metadata(file_path, None, None)?;
    let generation = generation.with_source(file_path, &metadata)?;
    let versioned_key =
        format!("{cache_key}|{}|{}", metadata.modified_epoch_nanos, metadata.size_bytes);
    let cache_hash = hash_cache_key(&versioned_key);
    let cache_available = ensure_cache_root(cache_root, cleanup_cache_best_effort);

    if cache_available {
        if let Some(asset) =
            cached_asset_from_disk(cache_root, &cache_hash, &[GeneratedImageFormat::Png], None)
        {
            generation.checkpoint()?;
            return Ok(asset);
        }
    }

    generation.checkpoint()?;
    let (png_bytes, dimensions) = encode_png()?;
    generation.ensure_current()?;
    cache_asset_bytes(
        &generation,
        cache_root,
        cache_available,
        &cache_hash,
        GeneratedImageFormat::Png,
        &png_bytes,
        dimensions,
    )
    .map(|mut asset| {
        asset.cache_key = cache_hash;
        asset
    })
}

fn cache_asset_bytes(
    generation: &CacheGeneration,
    cache_root: &Path,
    cache_available: bool,
    cache_hash: &str,
    format: GeneratedImageFormat,
    bytes: &[u8],
    dimensions: Option<(u32, u32)>,
) -> Result<GeneratedImageAsset, String> {
    generation.checkpoint()?;
    generation.validate_source()?;
    if cache_available {
        match store_generated_asset(generation, cache_root, cache_hash, format, bytes, dimensions) {
            Ok(asset) => return Ok(asset),
            Err(error) => {
                generation.checkpoint()?;
                generation.validate_source()?;
                crate::logging::warn!(
                    "thumbnails",
                    "{}. Falling back to temporary generated asset storage.",
                    error
                );
            }
        }
    } else {
        crate::logging::warn!(
            "thumbnails",
            "Generated image cache unavailable. Falling back to temporary generated asset storage."
        );
    }

    let temp_root = temp_generated_asset_root();
    if !ensure_cache_root(&temp_root, cleanup_cache_best_effort) {
        return Err(format!(
            "Generated image cache unavailable and temporary generated asset storage at '{}' could not be prepared",
            temp_root.display()
        ));
    }

    store_generated_asset(generation, &temp_root, cache_hash, format, bytes, dimensions)
}

fn cache_asset_text(
    generation: &CacheGeneration,
    cache_root: &Path,
    cache_available: bool,
    cache_hash: &str,
    format: GeneratedImageFormat,
    content: &str,
    dimensions: Option<(u32, u32)>,
) -> Result<GeneratedImageAsset, String> {
    cache_asset_bytes(
        generation,
        cache_root,
        cache_available,
        cache_hash,
        format,
        content.as_bytes(),
        dimensions,
    )
}

pub fn generated_asset_runtime_stats() -> GeneratedAssetRuntimeStats {
    let native_preview_generations = NATIVE_PREVIEW_COUNT.load(Ordering::Relaxed);
    let rust_preview_generations = RUST_PREVIEW_COUNT.load(Ordering::Relaxed);
    let placeholder_preview_generations = PLACEHOLDER_PREVIEW_COUNT.load(Ordering::Relaxed);
    let native_tile_generations = NATIVE_TILE_COUNT.load(Ordering::Relaxed);
    let rust_tile_generations = RUST_TILE_COUNT.load(Ordering::Relaxed);

    GeneratedAssetRuntimeStats {
        thumbnail_cache_hits: THUMBNAIL_CACHE_HIT_COUNT.load(Ordering::Relaxed),
        preview_cache_hits: PREVIEW_CACHE_HIT_COUNT.load(Ordering::Relaxed),
        tile_cache_hits: TILE_CACHE_HIT_COUNT.load(Ordering::Relaxed),
        native_thumbnail_generations: NATIVE_THUMBNAIL_COUNT.load(Ordering::Relaxed),
        native_preview_generations,
        rust_thumbnail_generations: RUST_THUMBNAIL_COUNT.load(Ordering::Relaxed),
        rust_preview_generations,
        jpeg_reduced_thumbnail_decodes: JPEG_REDUCED_THUMBNAIL_COUNT.load(Ordering::Relaxed),
        jpeg_reduced_preview_decodes: JPEG_REDUCED_PREVIEW_COUNT.load(Ordering::Relaxed),
        jpeg_full_decodes: JPEG_FULL_DECODE_COUNT.load(Ordering::Relaxed),
        jpeg_fallback_decodes: JPEG_FALLBACK_COUNT.load(Ordering::Relaxed),
        jpeg_reduced_max_output_width: JPEG_REDUCED_MAX_WIDTH.load(Ordering::Relaxed),
        jpeg_reduced_max_output_height: JPEG_REDUCED_MAX_HEIGHT.load(Ordering::Relaxed),
        jpeg_full_max_output_width: JPEG_FULL_MAX_WIDTH.load(Ordering::Relaxed),
        jpeg_full_max_output_height: JPEG_FULL_MAX_HEIGHT.load(Ordering::Relaxed),
        placeholder_thumbnail_generations: PLACEHOLDER_THUMBNAIL_COUNT.load(Ordering::Relaxed),
        placeholder_preview_generations,
        tile_generations: TILE_GENERATED_COUNT.load(Ordering::Relaxed),
        resource_policy_rejections: image_resource_policy::rejection_count(),
        native_preview_timing: timing_snapshot(
            native_preview_generations,
            &NATIVE_PREVIEW_TOTAL_MS,
            &NATIVE_PREVIEW_MAX_MS,
        ),
        rust_preview_timing: timing_snapshot(
            rust_preview_generations,
            &RUST_PREVIEW_TOTAL_MS,
            &RUST_PREVIEW_MAX_MS,
        ),
        placeholder_preview_timing: timing_snapshot(
            placeholder_preview_generations,
            &PLACEHOLDER_PREVIEW_TOTAL_MS,
            &PLACEHOLDER_PREVIEW_MAX_MS,
        ),
        native_tile_timing: timing_snapshot(
            native_tile_generations,
            &NATIVE_TILE_TOTAL_MS,
            &NATIVE_TILE_MAX_MS,
        ),
        rust_tile_timing: timing_snapshot(
            rust_tile_generations,
            &RUST_TILE_TOTAL_MS,
            &RUST_TILE_MAX_MS,
        ),
    }
}

pub fn generated_cache_summary(app_cache_dir: &Path) -> GeneratedCacheSummary {
    let mut buckets: Vec<GeneratedCacheBucket> = generated_cache_scope_roots(app_cache_dir)
        .into_iter()
        .map(|(scope, path)| generated_cache_bucket(scope, &path))
        .collect();

    let (folder_index_files, folder_index_bytes) =
        crate::folder_index::folder_index_cache_stats(app_cache_dir);
    buckets.push(GeneratedCacheBucket {
        scope: "folderIndex".to_string(),
        path: crate::folder_index::folder_index_root(app_cache_dir).to_string_lossy().to_string(),
        file_count: folder_index_files,
        size_bytes: folder_index_bytes,
    });

    let temp_root = temp_generated_asset_root();
    if let Ok(entries) = generated_cache_entries(&temp_root) {
        if !entries.is_empty() {
            let (file_count, size_bytes) =
                entries.into_iter().fold((0_usize, 0_u64), |(count, bytes), (_, size)| {
                    (count + 1, bytes.saturating_add(size))
                });
            buckets.push(GeneratedCacheBucket {
                scope: "tempFallback".to_string(),
                path: temp_root.to_string_lossy().to_string(),
                file_count,
                size_bytes,
            });
        }
    }

    let total_file_count = buckets.iter().map(|bucket| bucket.file_count).sum();
    let total_size_bytes = buckets.iter().map(|bucket| bucket.size_bytes).sum();

    GeneratedCacheSummary {
        buckets,
        total_file_count,
        total_size_bytes,
        raw_native_failure_count: raw_native_decode_failure_count(),
    }
}

pub fn clear_generated_cache(
    app_cache_dir: &Path,
    scope: GeneratedCacheClearScope,
) -> Result<GeneratedCacheSummary, String> {
    if cache_scope_matches(scope, GeneratedCacheClearScope::AnimationFrames) {
        crate::animation::clear_animation_decoder_cache();
    }

    for (_, cache_root) in generated_cache_scope_roots(app_cache_dir)
        .into_iter()
        .filter(|(candidate, _)| cache_scope_matches(scope, *candidate))
    {
        clear_generated_cache_root(&cache_root)?;
    }

    if scope == GeneratedCacheClearScope::All {
        crate::folder_index::clear_folder_index(app_cache_dir)?;
        let temp_root = temp_generated_asset_root();
        if temp_root.exists() {
            clear_generated_cache_root(&temp_root)?;
            let _ = fs::remove_dir(&temp_root);
        }
    }

    Ok(generated_cache_summary(app_cache_dir))
}

fn write_cache_file(
    generation: &CacheGeneration,
    cache_file: &Path,
    bytes: &[u8],
) -> Result<(), std::io::Error> {
    let Some(parent) = cache_file.parent() else {
        return Err(std::io::Error::other("Generated cache file needs a parent directory"));
    };

    fs::create_dir_all(parent)?;

    let tmp_suffix = CACHE_TMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let tmp_path = parent.join(format!(
        "{}.{}.tmp",
        cache_file.file_name().and_then(|value| value.to_str()).unwrap_or("generated-image"),
        tmp_suffix
    ));
    let mut renamed = false;
    let result = (|| {
        fs::write(&tmp_path, bytes)?;
        generation.validate_source().map_err(std::io::Error::other)?;
        // Only the atomic publication is serialized with retirement; encoding and writes
        // happen outside the lock. Never delete a valid destination on rename failure.
        let state = generation.state.lock().unwrap_or_else(|error| error.into_inner());
        generation.validate(&state).map_err(std::io::Error::other)?;
        if cache_file.is_file() {
            return Ok(());
        }
        fs::rename(&tmp_path, cache_file)?;
        renamed = true;
        Ok(())
    })();
    if !renamed {
        let _ = fs::remove_file(&tmp_path);
    }
    result
}

fn generated_cache_scope_roots(app_cache_dir: &Path) -> Vec<(GeneratedCacheClearScope, PathBuf)> {
    vec![
        (GeneratedCacheClearScope::Thumbnails, app_cache_dir.join("thumbnails")),
        (GeneratedCacheClearScope::Previews, app_cache_dir.join("previews")),
        (GeneratedCacheClearScope::Tiles, app_cache_dir.join("tiles")),
        (GeneratedCacheClearScope::AnimationFrames, app_cache_dir.join("animation-frames")),
    ]
}

fn cache_scope_matches(
    selected: GeneratedCacheClearScope,
    candidate: GeneratedCacheClearScope,
) -> bool {
    selected == GeneratedCacheClearScope::All || selected == candidate
}

fn generated_cache_bucket(
    scope: GeneratedCacheClearScope,
    cache_root: &Path,
) -> GeneratedCacheBucket {
    let (file_count, size_bytes) = generated_cache_entries(cache_root)
        .map(|entries| {
            entries.into_iter().fold((0_usize, 0_u64), |(count, bytes), (_, size)| {
                (count + 1, bytes.saturating_add(size))
            })
        })
        .unwrap_or((0, 0));

    GeneratedCacheBucket {
        scope: generated_cache_scope_label(scope).to_string(),
        path: cache_root.to_string_lossy().to_string(),
        file_count,
        size_bytes,
    }
}

fn clear_generated_cache_root(cache_root: &Path) -> Result<(), String> {
    let (_, state) = cache_root_state(cache_root);
    {
        let mut guard = state.lock().unwrap_or_else(|error| error.into_inner());
        if guard.retiring {
            return Err("Generated cache is already being cleared".into());
        }
        guard.epoch = guard.epoch.wrapping_add(1);
        guard.retiring = true;
    }
    // Retire the namespace before scanning. New publishers cannot enter it until removal
    // finishes, and pre-clear jobs retain the old epoch forever. Preserve unrelated files.
    if cache_root.file_name().is_some_and(|name| name == "tiles") {
        invalidate_tile_source_cache_for_root(cache_root);
    }
    let result = (|| {
        for (path, _) in generated_cache_entries(cache_root)? {
            fs::remove_file(&path)
                .map_err(|error| format!("Failed to remove '{}': {}", path.display(), error))?;
        }
        prune_stale_temp_files(cache_root);
        Ok(())
    })();
    invalidate_cache_accounting(cache_root);
    state.lock().unwrap_or_else(|error| error.into_inner()).retiring = false;
    result
}

fn generated_cache_entries(cache_root: &Path) -> Result<Vec<(PathBuf, u64)>, String> {
    if !cache_root.exists() {
        return Ok(Vec::new());
    }
    if is_redirected_cache_root(cache_root) {
        return Err(format!(
            "Refusing to inspect redirected generated cache root '{}'",
            cache_root.display()
        ));
    }

    let root = fs::canonicalize(cache_root)
        .map_err(|error| format!("Failed to resolve '{}': {}", cache_root.display(), error))?;
    let read_dir = fs::read_dir(&root)
        .map_err(|error| format!("Failed to read '{}': {}", root.display(), error))?;
    let mut entries = Vec::new();

    for entry in read_dir.flatten() {
        let file_name = entry.file_name();
        if !is_generated_cache_filename(&file_name.to_string_lossy()) {
            continue;
        }

        let entry_path = entry.path();
        let entry_metadata = match fs::symlink_metadata(&entry_path) {
            Ok(metadata) => metadata,
            Err(_) => continue,
        };
        if entry_metadata.file_type().is_symlink() || !entry_metadata.file_type().is_file() {
            continue;
        }

        let canonical = match fs::canonicalize(&entry_path) {
            Ok(path) => path,
            Err(_) => continue,
        };
        if !canonical.starts_with(&root) {
            continue;
        }

        let size = match fs::metadata(&canonical) {
            Ok(metadata) => metadata.len(),
            Err(_) => continue,
        };
        entries.push((canonical, size));
    }

    Ok(entries)
}

fn generated_cache_scope_label(scope: GeneratedCacheClearScope) -> &'static str {
    match scope {
        GeneratedCacheClearScope::All => "all",
        GeneratedCacheClearScope::Thumbnails => "thumbnails",
        GeneratedCacheClearScope::Previews => "previews",
        GeneratedCacheClearScope::Tiles => "tiles",
        GeneratedCacheClearScope::AnimationFrames => "animationFrames",
    }
}

fn cleanup_cache_best_effort(cache_root: &Path) -> Option<RetainedCache> {
    cleanup_cache_best_effort_with_limits(
        cache_root,
        MAX_CACHE_ENTRIES,
        MAX_CACHE_BYTES,
        ORPHAN_TEMP_FILE_MAX_AGE,
    )
}

fn cleanup_cache_best_effort_with_limits(
    cache_root: &Path,
    max_entries: usize,
    max_bytes: u64,
    orphan_temp_max_age: Duration,
) -> Option<RetainedCache> {
    let Ok(generation) = CacheGeneration::capture(cache_root) else {
        return None;
    };
    if is_redirected_cache_root(cache_root) {
        return None;
    }

    let root = match fs::canonicalize(cache_root) {
        Ok(path) => path,
        Err(_) => return None,
    };

    let read_dir = match fs::read_dir(&root) {
        Ok(iter) => iter,
        Err(_) => return None,
    };

    let now = SystemTime::now();
    let mut entries: Vec<(PathBuf, SystemTime, u64)> = Vec::new();
    let mut total_bytes = 0_u64;

    for entry_result in read_dir {
        let entry = match entry_result {
            Ok(entry) => entry,
            Err(error) => {
                crate::logging::warn!(
                    "thumbnails",
                    "Skipping unreadable entry during cache sweep in '{}': {}",
                    crate::logging::redact_path(&root),
                    error
                );
                continue;
            }
        };
        let file_name = entry.file_name();
        let file_name = file_name.to_string_lossy();
        let entry_path = entry.path();

        if is_generated_cache_temp_filename(&file_name) {
            let entry_metadata = match fs::symlink_metadata(&entry_path) {
                Ok(metadata) => metadata,
                Err(error) => {
                    if error.kind() != std::io::ErrorKind::NotFound {
                        crate::logging::warn!(
                            "thumbnails",
                            "Failed to stat temp cache file '{}': {}",
                            crate::logging::redact_path(&entry_path),
                            error
                        );
                    }
                    continue;
                }
            };
            if entry_metadata.file_type().is_symlink()
                || !entry_metadata.file_type().is_file()
                || is_windows_reparse_point(&entry_metadata)
            {
                continue;
            }
            let modified = entry_metadata.modified().unwrap_or(UNIX_EPOCH);
            if now.duration_since(modified).is_ok_and(|age| age >= orphan_temp_max_age) {
                let state = generation.state.lock().unwrap_or_else(|error| error.into_inner());
                if generation.validate(&state).is_err() {
                    return None;
                }
                if let Err(error) = fs::remove_file(&entry_path) {
                    if error.kind() != std::io::ErrorKind::NotFound {
                        crate::logging::warn!(
                            "thumbnails",
                            "Failed to reap orphaned temp cache file '{}': {}",
                            crate::logging::redact_path(&entry_path),
                            error
                        );
                    }
                }
            }
            continue;
        }

        if !is_generated_cache_filename(&file_name) {
            continue;
        }

        let entry_metadata = match fs::symlink_metadata(&entry_path) {
            Ok(metadata) => metadata,
            Err(error) => {
                if error.kind() != std::io::ErrorKind::NotFound {
                    crate::logging::warn!(
                        "thumbnails",
                        "Failed to stat cache entry '{}': {}",
                        crate::logging::redact_path(&entry_path),
                        error
                    );
                }
                continue;
            }
        };
        if entry_metadata.file_type().is_symlink()
            || !entry_metadata.file_type().is_file()
            || is_windows_reparse_point(&entry_metadata)
        {
            continue;
        }

        let size = entry_metadata.len();
        total_bytes = total_bytes.saturating_add(size);
        let last_activity = cache_entry_last_activity(&entry_metadata);
        entries.push((entry_path, last_activity, size));
    }

    if entries.len() <= max_entries && total_bytes <= max_bytes {
        generation.checkpoint().ok()?;
        return Some((entries.len(), total_bytes));
    }

    // Evict least-recently-active entries first (LRU via access/throttled-mtime activity).
    entries.sort_by_key(|(_, last_activity, _)| *last_activity);
    let mut remaining_entries = entries.len();
    let target_bytes = max_bytes * 9 / 10;
    let target_entries = max_entries * 9 / 10;

    for (path, _, size) in entries {
        if total_bytes <= target_bytes && remaining_entries <= target_entries {
            break;
        }
        let state = generation.state.lock().unwrap_or_else(|error| error.into_inner());
        if generation.validate(&state).is_err() {
            return None;
        }
        match fs::remove_file(&path) {
            Ok(()) => {
                total_bytes = total_bytes.saturating_sub(size);
                remaining_entries = remaining_entries.saturating_sub(1);
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                total_bytes = total_bytes.saturating_sub(size);
                remaining_entries = remaining_entries.saturating_sub(1);
            }
            Err(error) => {
                crate::logging::warn!(
                    "thumbnails",
                    "Failed to evict generated cache entry '{}': {}",
                    crate::logging::redact_path(&path),
                    error
                );
            }
        }
    }
    generation.checkpoint().ok()?;
    Some((remaining_entries, total_bytes))
}

fn is_windows_reparse_point(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;

        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }

    #[cfg(not(windows))]
    {
        let _ = metadata;
        false
    }
}

fn is_redirected_cache_root(cache_root: &Path) -> bool {
    let root_metadata = match fs::symlink_metadata(cache_root) {
        Ok(metadata) => metadata,
        Err(_) => return true,
    };
    let file_type = root_metadata.file_type();

    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;

        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        file_type.is_symlink()
            || root_metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
    }

    #[cfg(not(windows))]
    {
        file_type.is_symlink()
    }
}

fn prune_stale_temp_files(cache_root: &Path) {
    if !cache_root.exists() || is_redirected_cache_root(cache_root) {
        return;
    }
    let Ok(root) = fs::canonicalize(cache_root) else {
        return;
    };
    let Ok(read_dir) = fs::read_dir(&root) else {
        return;
    };
    for entry in read_dir.flatten() {
        let file_name = entry.file_name();
        let name = file_name.to_string_lossy();
        if !is_generated_cache_temp_filename(&name) {
            continue;
        }
        let entry_path = entry.path();
        let Ok(metadata) = fs::symlink_metadata(&entry_path) else {
            continue;
        };
        if metadata.file_type().is_symlink()
            || !metadata.file_type().is_file()
            || is_windows_reparse_point(&metadata)
        {
            continue;
        }
        let _ = fs::remove_file(&entry_path);
    }
}

fn is_generated_cache_temp_filename(file_name: &str) -> bool {
    let Some(without_tmp) = file_name.strip_suffix(".tmp") else {
        return false;
    };
    let Some((base_name, suffix)) = without_tmp.rsplit_once('.') else {
        return false;
    };
    !suffix.is_empty()
        && suffix.bytes().all(|b| b.is_ascii_digit())
        && is_generated_cache_filename(base_name)
}

fn is_generated_cache_filename(file_name: &str) -> bool {
    let Some((stem, extension)) = file_name.rsplit_once('.') else {
        return false;
    };

    matches!(extension, "jpg" | "png" | "svg")
        && stem.len() == 64
        && stem.bytes().all(|b| b.is_ascii_hexdigit())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lock_tile_source_cache_for_test() -> std::sync::MutexGuard<'static, ()> {
        static TEST_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
        TEST_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap_or_else(|error| error.into_inner())
    }

    #[test]
    fn tiff_family_bounded_native_fixture_operations_and_cache_identity() {
        let source = crate::raw_preview::tests::pinned_nef();
        let dir = tempfile::tempdir().unwrap();
        let metadata = resolve_source_metadata(&source, None, None).unwrap();
        assert_eq!(oriented_image_dimensions(&source).unwrap(), (3008, 2000));
        let thumbnail =
            get_or_create_thumbnail(&source, &metadata, &dir.path().join("thumbs")).unwrap();
        let preview =
            get_or_create_preview(&source, &metadata, &dir.path().join("previews"), 320, None)
                .unwrap();
        assert_eq!((thumbnail.width, thumbnail.height), (Some(160), Some(106)));
        assert_eq!((preview.width, preview.height), (Some(320), Some(213)));
        assert!(build_versioned_cache_key("test", &source, &metadata, None, None)
            .contains("nef-tiff-embedded-v1"));
        assert!(!tile_decode_supported_for_path(&source));
        assert!(!native_codecs::should_prefer_native_preview(&source));
    }

    #[test]
    fn tiff_family_bounded_changed_and_malformed_sources_never_publish() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("camera.nef");
        fs::copy(crate::raw_preview::tests::pinned_nef(), &source).unwrap();
        let metadata = resolve_source_metadata(&source, None, None).unwrap();
        let root = dir.path().join("changed");
        let generation = CacheGeneration::capture(&root).unwrap();
        fs::write(&source, b"changed source").unwrap();
        assert!(get_or_create_preview_with_generation(
            &source, &metadata, &root, 160, None, generation
        )
        .is_err());
        assert!(!root.exists() || fs::read_dir(&root).unwrap().count() == 0);
        let metadata = resolve_source_metadata(&source, None, None).unwrap();
        let root = dir.path().join("malformed");
        assert!(get_or_create_preview(&source, &metadata, &root, 160, None).is_err());
        assert!(!root.exists() || fs::read_dir(&root).unwrap().count() == 0);
    }

    #[test]
    fn tiff_family_bounded_container_orientation_and_icc_preserved_once() {
        let dir = tempfile::tempdir().unwrap();
        let jpeg = dir.path().join("oriented.jpg");
        let source = dir.path().join("camera.nef");
        let profile = fs::read(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../test-corpus/fixtures/srgb-v4-v1.icc"),
        )
        .unwrap();
        // Container 0 denotes an absent IFD0 orientation tag.
        for (embedded_orientation, container_orientation) in [(1, 6), (6, 6), (6, 1), (6, 0)] {
            let image = DynamicImage::ImageRgb8(image::RgbImage::from_pixel(
                640,
                320,
                image::Rgb([80, 120, 160]),
            ));
            let mut output = std::io::Cursor::new(Vec::new());
            encode_generated_jpeg(image, &mut output, Some(profile.clone())).unwrap();
            fs::write(&jpeg, output.into_inner()).unwrap();
            write_orientation(&jpeg, embedded_orientation);
            let mut bytes =
                crate::raw_preview::tests::tiff_container(&fs::read(&jpeg).unwrap(), true);
            if container_orientation != 0 {
                // Add IFD0 orientation and move the JPEG range past the new directory entry.
                bytes[8..10].copy_from_slice(&4u16.to_le_bytes());
                bytes[30..34].copy_from_slice(&62u32.to_le_bytes());
                let mut entry = Vec::new();
                entry.extend(274u16.to_le_bytes());
                entry.extend(4u16.to_le_bytes());
                entry.extend(1u32.to_le_bytes());
                entry.extend((container_orientation as u32).to_le_bytes());
                bytes.splice(46..46, entry);
            }
            fs::write(&source, &bytes).unwrap();
            let effective_orientation = if container_orientation == 0 {
                embedded_orientation
            } else {
                container_orientation
            };
            let expected = if effective_orientation == 6 { (320, 640) } else { (640, 320) };
            assert_eq!(oriented_image_dimensions(&source).unwrap(), expected);
            let metadata = resolve_source_metadata(&source, None, None).unwrap();
            let thumbnail = get_or_create_thumbnail(
                &source,
                &metadata,
                &dir.path().join(format!("thumbs{embedded_orientation}-{container_orientation}")),
            )
            .unwrap();
            let preview = get_or_create_preview(
                &source,
                &metadata,
                &dir.path().join(format!("previews{embedded_orientation}-{container_orientation}")),
                160,
                None,
            )
            .unwrap();
            for asset in [thumbnail, preview] {
                let expected = if effective_orientation == 6 {
                    (Some(80), Some(160))
                } else {
                    (Some(160), Some(80))
                };
                assert_eq!((asset.width, asset.height), expected);
                let mut decoder = ImageReader::open(asset.file_path)
                    .unwrap()
                    .with_guessed_format()
                    .unwrap()
                    .into_decoder()
                    .unwrap();
                assert_eq!(decoder.icc_profile().unwrap(), Some(profile.clone()));
                assert_eq!(decoder.orientation().unwrap(), Orientation::NoTransforms);
            }
        }
    }

    #[test]
    fn raf_bounded_native_fixture_generates_without_windows_raw_codec() {
        let source = crate::raw_preview::tests::pinned_raf();
        let dir = tempfile::tempdir().unwrap();
        let metadata = resolve_source_metadata(&source, None, None).unwrap();
        assert_eq!(oriented_image_dimensions(&source).unwrap(), (1280, 960));
        let thumbnail =
            get_or_create_thumbnail(&source, &metadata, &dir.path().join("thumbs")).unwrap();
        let preview =
            get_or_create_preview(&source, &metadata, &dir.path().join("previews"), 320, None)
                .unwrap();
        assert_eq!((thumbnail.width, thumbnail.height), (Some(160), Some(120)));
        assert_eq!((preview.width, preview.height), (Some(320), Some(240)));
        assert_eq!(image::open(&preview.file_path).unwrap().dimensions(), (320, 240));
        assert!(!tile_decode_supported_for_path(&source));
    }

    #[test]
    fn raf_bounded_orientation_and_icc_survive_both_generated_assets() {
        let dir = tempfile::tempdir().unwrap();
        let jpeg = dir.path().join("oriented.jpg");
        let source = dir.path().join("camera.raf");
        let profile = fs::read(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("../test-corpus/fixtures/srgb-v4-v1.icc"),
        )
        .unwrap();
        assert_eq!(profile.len(), 480);
        assert_eq!(
            Sha256::digest(&profile).iter().map(|byte| format!("{byte:02x}")).collect::<String>(),
            "c56e1685d888f5edb92fe07f2750f387f8fe8e91b32ff8fb0b56bfbbb9458353"
        );
        for profile in [None, Some(profile), Some(vec![1, 2, 3, 4])] {
            let image = DynamicImage::ImageRgb8(image::RgbImage::from_pixel(
                320,
                160,
                image::Rgb([80, 120, 160]),
            ));
            let mut output = std::io::Cursor::new(Vec::new());
            encode_generated_jpeg(image, &mut output, profile.clone()).unwrap();
            fs::write(&jpeg, output.into_inner()).unwrap();
            write_orientation(&jpeg, 6);
            fs::write(&source, crate::raw_preview::tests::container(&fs::read(&jpeg).unwrap()))
                .unwrap();
            assert_eq!(oriented_image_dimensions(&source).unwrap(), (160, 320));
            let metadata = resolve_source_metadata(&source, None, None).unwrap();
            let thumbnail =
                get_or_create_thumbnail(&source, &metadata, &dir.path().join("thumbs")).unwrap();
            let preview =
                get_or_create_preview(&source, &metadata, &dir.path().join("previews"), 160, None)
                    .unwrap();
            for asset in [thumbnail, preview] {
                assert_eq!((asset.width, asset.height), (Some(80), Some(160)));
                let mut decoder = ImageReader::open(asset.file_path)
                    .unwrap()
                    .with_guessed_format()
                    .unwrap()
                    .into_decoder()
                    .unwrap();
                // Profile bytes are preserved opaquely, including unknown/invalid ICC data.
                // No validation or colour conversion is claimed.
                assert_eq!(decoder.icc_profile().unwrap(), profile);
                assert_eq!(decoder.orientation().unwrap(), Orientation::NoTransforms);
            }
        }
    }

    #[test]
    fn raf_bounded_corrupt_jpeg_placeholder_and_stale_generation_never_publish() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("bad.raf");
        fs::write(&source, crate::raw_preview::tests::container(&[0xff, 0xd8, 0xff, 0xd9]))
            .unwrap();
        let metadata = resolve_source_metadata(&source, None, None).unwrap();
        assert!(oriented_image_dimensions(&source).is_err());
        let asset =
            get_or_create_preview(&source, &metadata, &dir.path().join("fallback"), 160, None)
                .unwrap();
        assert!(asset.file_path.ends_with(".svg"));
        let root = dir.path().join("stale");
        let generation = CacheGeneration::capture(&root).unwrap();
        clear_generated_cache_root(&root).unwrap();
        assert!(get_or_create_preview_with_generation(
            &source, &metadata, &root, 160, None, generation
        )
        .is_err());
        assert!(!root.exists() || fs::read_dir(&root).unwrap().count() == 0);
        let root = dir.path().join("changed");
        let generation = CacheGeneration::capture(&root).unwrap();
        fs::write(&source, b"changed source").unwrap();
        assert!(get_or_create_preview_with_generation(
            &source, &metadata, &root, 160, None, generation
        )
        .is_err());
        assert!(!root.exists() || fs::read_dir(&root).unwrap().count() == 0);
    }

    #[test]
    fn raf_bounded_tiff_family_bounded_executor_cancel_and_cache_clear_reject_suspended_producer() {
        use crate::media_executor::{MediaExecutor, MediaRequest, Priority};
        for (cancel, nef) in [(false, false), (true, false), (false, true), (true, true)] {
            let dir = tempfile::tempdir().unwrap();
            let source = if nef {
                crate::raw_preview::tests::pinned_nef()
            } else {
                crate::raw_preview::tests::pinned_raf()
            };
            let metadata = resolve_source_metadata(&source, None, None).unwrap();
            let root = dir.path().join("previews");
            fs::create_dir_all(&root).unwrap();
            let output_root = root.clone();
            let executor = MediaExecutor::new(2);
            let worker = executor.clone();
            let (ready_tx, ready_rx) = std::sync::mpsc::channel();
            let (resume_tx, resume_rx) = std::sync::mpsc::channel();
            let producer = std::thread::spawn(move || {
                tokio::runtime::Runtime::new().unwrap().block_on(worker.execute(
                    Some(MediaRequest {
                        request_id: "raf-publication".into(),
                        generation_token: None,
                        priority: Priority::CurrentPreview,
                    }),
                    Priority::CurrentPreview,
                    None,
                    move || {
                        let generation = CacheGeneration::capture(&output_root)?;
                        ready_tx.send(()).unwrap();
                        resume_rx.recv().unwrap();
                        get_or_create_preview_with_generation(
                            &source,
                            &metadata,
                            &output_root,
                            160,
                            None,
                            generation,
                        )
                    },
                ))
            });
            ready_rx.recv().unwrap();
            if cancel {
                assert!(executor.cancel("raf-publication"));
            } else {
                clear_generated_cache_root(&root).unwrap();
            }
            resume_tx.send(()).unwrap();
            assert!(producer.join().unwrap().is_err());
            assert_eq!(fs::read_dir(&root).unwrap().count(), 0);
            executor.shutdown();
        }
    }

    #[test]
    fn reduced_decode_scale_uses_safe_power_of_two_boundaries() {
        assert_eq!(select_jpeg_decode_scale(159, 80, 160), JpegDecodeScale::Full);
        assert_eq!(select_jpeg_decode_scale(320, 160, 160), JpegDecodeScale::Reduced(2));
        assert_eq!(select_jpeg_decode_scale(640, 320, 160), JpegDecodeScale::Reduced(4));
        assert_eq!(select_jpeg_decode_scale(1_280, 640, 160), JpegDecodeScale::Reduced(8));
        assert_eq!(select_jpeg_decode_scale(1_281, 640, 160), JpegDecodeScale::Reduced(8));
    }

    #[test]
    fn reduced_decode_wide_jpeg_public_assets_resize_intermediate_frames() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("wide.jpg");
        image::RgbImage::from_pixel(20_000, 64, image::Rgb([40, 80, 120])).save(&source).unwrap();
        let metadata = resolve_source_metadata(&source, None, None).unwrap();

        let (thumbnail, events) = ScopedJpegTelemetryRecorder::capture(|| {
            get_or_create_thumbnail(&source, &metadata, &dir.path().join("thumbnails"))
        });
        let thumbnail = thumbnail.unwrap();
        let dimensions = image::image_dimensions(&thumbnail.file_path).unwrap();
        assert_eq!(dimensions, (THUMBNAIL_SIZE, 1));
        assert_eq!(
            events,
            vec![JpegTelemetryEvent::Reduced {
                operation: OperationClass::Thumbnail,
                width: 2_500,
                height: 8,
            }]
        );

        let (preview, events) = ScopedJpegTelemetryRecorder::capture(|| {
            get_or_create_preview(&source, &metadata, &dir.path().join("previews"), 8_192, None)
        });
        let preview = preview.unwrap();
        let dimensions = image::image_dimensions(&preview.file_path).unwrap();
        assert_eq!(dimensions, image_resource_policy::preview_resize_dimensions(10_000, 32, 8_192));
        assert_eq!(
            events,
            vec![JpegTelemetryEvent::Reduced {
                operation: OperationClass::Preview,
                width: 10_000,
                height: 32,
            }]
        );

        let rejected_cache = dir.path().join("oversized-preview");
        let (rejected, events) = ScopedJpegTelemetryRecorder::capture(|| {
            get_or_create_preview(&source, &metadata, &rejected_cache, 8_193, None)
        });
        assert!(rejected.unwrap_err().contains("8193"));
        assert!(events.is_empty(), "oversized requests must fail before decoding");
        assert!(!rejected_cache.exists());
    }

    #[test]
    fn reduced_decode_preserves_orientation_and_bound_detail() {
        let dir = tempfile::tempdir().unwrap();
        let image_path = dir.path().join("reduced-oriented.jpg");
        image::RgbImage::from_fn(1_280, 640, |x, y| image::Rgb([x as u8, y as u8, 17]))
            .save(&image_path)
            .unwrap();
        write_orientation(&image_path, 6);

        let decoded = try_decode_reduced_jpeg(&image_path, OperationClass::Preview, 160).unwrap();
        let ReducedJpegDecode::Reduced(decoded) = decoded else {
            panic!("expected reduced JPEG decode");
        };
        // 1/8 native decode is 160x80 in source space, then EXIF 90-degree rotation swaps it.
        assert_eq!(decoded.dimensions(), (80, 160));
    }

    #[test]
    fn reduced_decode_preserves_grayscale_output_semantics() {
        let dir = tempfile::tempdir().unwrap();
        let image_path = dir.path().join("reduced-gray.jpg");
        image::GrayImage::from_fn(1_280, 640, |x, y| image::Luma([(x ^ y) as u8]))
            .save(&image_path)
            .unwrap();

        let decoded = try_decode_reduced_jpeg(&image_path, OperationClass::Preview, 160).unwrap();
        let ReducedJpegDecode::Reduced(decoded) = decoded else {
            panic!("expected reduced grayscale JPEG decode");
        };
        assert_eq!(decoded.dimensions(), (160, 80));
        assert!(matches!(decoded, DynamicImage::ImageLuma8(_)));
    }

    #[test]
    fn reduced_decode_falls_back_for_cmyk_jpeg() {
        let dir = tempfile::tempdir().unwrap();
        let image_path = dir.path().join("cmyk.jpg");
        let pixels = (0..(320 * 160)).flat_map(|_| [32_u8, 64, 96, 128]).collect::<Vec<_>>();
        let bytes = libjpeg_turbo_rs::compress(
            &pixels,
            320,
            160,
            libjpeg_turbo_rs::PixelFormat::Cmyk,
            85,
            libjpeg_turbo_rs::Subsampling::S444,
        )
        .unwrap();
        fs::write(&image_path, bytes).unwrap();

        assert!(matches!(
            try_decode_reduced_jpeg(&image_path, OperationClass::Preview, 160).unwrap(),
            ReducedJpegDecode::Fallback
        ));
    }

    #[test]
    fn reduced_decode_falls_back_for_genuine_ycck_jpeg() {
        let dir = tempfile::tempdir().unwrap();
        let image_path = dir.path().join("ycck.jpg");
        let bytes = test_ycck_jpeg();
        let decoder = libjpeg_turbo_rs::Decoder::new(&bytes).unwrap();
        assert_eq!(decoder.jpeg_color_space(), libjpeg_turbo_rs::ColorSpace::Ycck);
        fs::write(&image_path, bytes).unwrap();

        let (result, events) = ScopedJpegTelemetryRecorder::capture(|| {
            decode_image_with_orientation_with_preview_limit(
                &image_path,
                OperationClass::Preview,
                Some(8),
            )
        });
        match result {
            Ok(image) => assert_eq!(
                events,
                vec![
                    JpegTelemetryEvent::Fallback,
                    JpegTelemetryEvent::Full { width: image.width(), height: image.height() },
                ],
                "YCCK must use bounded fallback telemetry before full decode"
            ),
            Err(_) => assert_eq!(
                events,
                vec![JpegTelemetryEvent::Fallback],
                "YCCK rejection must report only the bounded fallback attempt"
            ),
        }
    }

    #[test]
    fn jpeg_telemetry_records_reduced_fallback_full_and_oriented_dimensions() {
        let dir = tempfile::tempdir().unwrap();
        let reduced_path = dir.path().join("telemetry-reduced.jpg");
        fs::write(
            &reduced_path,
            libjpeg_turbo_rs::compress(
                &test_rgb_pixels(128, 96),
                128,
                96,
                libjpeg_turbo_rs::PixelFormat::Rgb,
                90,
                libjpeg_turbo_rs::Subsampling::S444,
            )
            .unwrap(),
        )
        .unwrap();
        write_orientation(&reduced_path, 6);
        let (reduced, reduced_events) = ScopedJpegTelemetryRecorder::capture(|| {
            decode_image_with_orientation_with_preview_limit(
                &reduced_path,
                OperationClass::Preview,
                Some(16),
            )
        });
        let reduced = reduced.unwrap();
        assert_eq!(reduced.dimensions(), (12, 16));
        assert_eq!(
            reduced_events,
            vec![JpegTelemetryEvent::Reduced {
                operation: OperationClass::Preview,
                width: 12,
                height: 16,
            }]
        );

        let fallback_path = dir.path().join("telemetry-fallback.jpg");
        let progressive = libjpeg_turbo_rs::compress_progressive(
            &test_rgb_pixels(64, 32),
            64,
            32,
            libjpeg_turbo_rs::PixelFormat::Rgb,
            90,
            libjpeg_turbo_rs::Subsampling::S444,
        )
        .unwrap();
        fs::write(&fallback_path, progressive).unwrap();
        let (full, full_events) = ScopedJpegTelemetryRecorder::capture(|| {
            decode_image_with_orientation_with_preview_limit(
                &fallback_path,
                OperationClass::Preview,
                Some(16),
            )
        });
        let full = full.unwrap();
        assert_eq!(full.dimensions(), (64, 32));
        assert_eq!(
            full_events,
            vec![JpegTelemetryEvent::Fallback, JpegTelemetryEvent::Full { width: 64, height: 32 },]
        );
    }

    #[test]
    fn reduced_decode_falls_back_for_progressive_jpeg() {
        let dir = tempfile::tempdir().unwrap();
        let image_path = dir.path().join("progressive.jpg");
        let pixels = (0..(320 * 160)).flat_map(|index| [index as u8, 64, 128]).collect::<Vec<_>>();
        let bytes = libjpeg_turbo_rs::compress_progressive(
            &pixels,
            320,
            160,
            libjpeg_turbo_rs::PixelFormat::Rgb,
            85,
            libjpeg_turbo_rs::Subsampling::S444,
        )
        .unwrap();
        fs::write(&image_path, bytes).unwrap();

        assert!(matches!(
            try_decode_reduced_jpeg(&image_path, OperationClass::Preview, 160).unwrap(),
            ReducedJpegDecode::Fallback
        ));
    }

    #[test]
    fn reduced_decode_preserves_scaled_output_for_icc_profiled_jpeg() {
        let dir = tempfile::tempdir().unwrap();
        let image_path = dir.path().join("profiled.jpg");
        let pixels = vec![128_u8; 320 * 160 * 3];
        let bytes = libjpeg_turbo_rs::compress_with_metadata(
            &pixels,
            320,
            160,
            libjpeg_turbo_rs::PixelFormat::Rgb,
            85,
            libjpeg_turbo_rs::Subsampling::S444,
            Some(&[1_u8, 2, 3, 4]),
            None,
        )
        .unwrap();
        fs::write(&image_path, bytes).unwrap();

        let decoded = try_decode_reduced_jpeg(&image_path, OperationClass::Preview, 160).unwrap();
        let ReducedJpegDecode::Reduced(image) = decoded else {
            panic!("ICC-profiled JPEG should retain reduced IDCT decode");
        };
        assert_eq!(image.dimensions(), (160, 80));
    }

    #[test]
    fn reduced_decode_falls_back_for_truncated_jpeg() {
        let dir = tempfile::tempdir().unwrap();
        let image_path = dir.path().join("truncated.jpg");
        image::RgbImage::from_pixel(640, 320, image::Rgb([12, 34, 56])).save(&image_path).unwrap();
        let mut bytes = fs::read(&image_path).unwrap();
        bytes.truncate(bytes.len().saturating_sub(32));
        fs::write(&image_path, bytes).unwrap();

        assert!(matches!(
            try_decode_reduced_jpeg(&image_path, OperationClass::Preview, 160).unwrap(),
            ReducedJpegDecode::Fallback
        ));
    }

    #[test]
    fn reduced_decode_rejects_source_before_codec_allocation() {
        let dir = tempfile::tempdir().unwrap();
        let image_path = dir.path().join("oversized-header.jpg");
        image::RgbImage::new(16, 16).save(&image_path).unwrap();
        let mut bytes = fs::read(&image_path).unwrap();
        let sof = bytes
            .windows(2)
            .position(|marker| marker == [0xff, 0xc0])
            .expect("test JPEG must contain a baseline SOF marker");
        bytes[sof + 5..sof + 7].copy_from_slice(&20_000_u16.to_be_bytes());
        bytes[sof + 7..sof + 9].copy_from_slice(&20_000_u16.to_be_bytes());
        fs::write(&image_path, bytes).unwrap();

        let error = try_decode_reduced_jpeg(&image_path, OperationClass::Preview, 160)
            .expect_err("oversized source must be rejected before native decode");
        assert!(format!("{error}").contains("pixel count"));
    }

    #[test]
    fn reduced_decode_matches_full_decode_for_rgb_ycbcr_scales() {
        let dir = tempfile::tempdir().unwrap();
        for subsampling in
            [libjpeg_turbo_rs::Subsampling::S444, libjpeg_turbo_rs::Subsampling::S420]
        {
            let image_path = dir.path().join(format!("rgb-{:?}.jpg", subsampling));
            let pixels = test_rgb_pixels(128, 96);
            let bytes = libjpeg_turbo_rs::compress(
                &pixels,
                128,
                96,
                libjpeg_turbo_rs::PixelFormat::Rgb,
                90,
                subsampling,
            )
            .unwrap();
            let decoder = libjpeg_turbo_rs::Decoder::new(&bytes).unwrap();
            assert!(matches!(
                decoder.jpeg_color_space(),
                libjpeg_turbo_rs::ColorSpace::Rgb | libjpeg_turbo_rs::ColorSpace::YCbCr
            ));
            fs::write(&image_path, bytes).unwrap();

            for requested_max_dimension in [128, 64, 32, 16] {
                let reduced = bounded_test_decode(&image_path, requested_max_dimension);
                let full = bounded_full_test_decode(&image_path, requested_max_dimension);
                // Native IDCT scaling and full-resolution Triangle resize use different
                // rounding. Require a bounded 8-bit channel delta and a much tighter mean.
                assert_images_within_tolerance(&reduced, &full, 64, 8.0);
            }
        }
    }

    #[test]
    fn reduced_decode_matches_full_decode_for_grayscale_and_exif_rotation() {
        let dir = tempfile::tempdir().unwrap();
        let grayscale_path = dir.path().join("gray-scale.jpg");
        let grayscale = test_gray_pixels(128, 96);
        fs::write(
            &grayscale_path,
            libjpeg_turbo_rs::compress(
                &grayscale,
                128,
                96,
                libjpeg_turbo_rs::PixelFormat::Grayscale,
                90,
                libjpeg_turbo_rs::Subsampling::S444,
            )
            .unwrap(),
        )
        .unwrap();
        for requested_max_dimension in [128, 64, 32, 16] {
            let reduced = bounded_test_decode(&grayscale_path, requested_max_dimension);
            let full = bounded_full_test_decode(&grayscale_path, requested_max_dimension);
            assert_images_within_tolerance(&reduced, &full, 64, 6.0);
        }

        let rotated_path = dir.path().join("rotated-scale.jpg");
        fs::write(
            &rotated_path,
            libjpeg_turbo_rs::compress(
                &test_rgb_pixels(128, 96),
                128,
                96,
                libjpeg_turbo_rs::PixelFormat::Rgb,
                90,
                libjpeg_turbo_rs::Subsampling::S444,
            )
            .unwrap(),
        )
        .unwrap();
        write_orientation(&rotated_path, 6);
        for requested_max_dimension in [128, 64, 32, 16] {
            let reduced = bounded_test_decode(&rotated_path, requested_max_dimension);
            let full = bounded_full_test_decode(&rotated_path, requested_max_dimension);
            assert_images_within_tolerance(&reduced, &full, 64, 8.0);
        }
    }

    #[test]
    fn cache_epoch_survives_first_directory_creation_and_changes_on_clear() {
        let dir = tempfile::tempdir().unwrap();
        let canonical_dir = dunce::canonicalize(dir.path()).unwrap();
        let root = canonical_dir.join("previews");
        let first = CacheGeneration::capture(&root).unwrap();
        fs::create_dir_all(&root).unwrap();
        let created = CacheGeneration::capture(&root).unwrap();
        assert!(Arc::ptr_eq(&first.state, &created.state));
        clear_generated_cache_root(&root).unwrap();
        assert!(first.checkpoint().is_err());
        assert_ne!(CacheGeneration::capture(&root).unwrap().epoch(), first.epoch);
    }

    fn assert_queued_before_clear_rejected<F, G>(
        priority: crate::media_executor::Priority,
        root: &Path,
        stale_work: F,
        replacement_work: G,
    ) where
        F: FnOnce() -> Result<GeneratedImageAsset, String> + Send + 'static,
        G: FnOnce() -> Result<GeneratedImageAsset, String>,
    {
        use crate::media_executor::{MediaExecutor, Priority};
        use std::sync::mpsc;
        use std::time::{Duration, Instant};

        let executor = MediaExecutor::new(2);
        let (started_tx, started_rx) = mpsc::channel();
        let mut blockers = Vec::new();
        for _ in 0..2 {
            let worker = executor.clone();
            let started = started_tx.clone();
            let (release_tx, release_rx) = mpsc::channel();
            let handle = std::thread::spawn(move || {
                tokio::runtime::Runtime::new().unwrap().block_on(worker.execute(
                    None,
                    Priority::CurrentPreview,
                    None,
                    move || {
                        started.send(()).unwrap();
                        release_rx.recv().unwrap();
                        Ok(())
                    },
                ))
            });
            blockers.push((release_tx, handle));
        }
        for _ in 0..2 {
            started_rx.recv_timeout(Duration::from_secs(5)).unwrap();
        }

        let worker = executor.clone();
        let queued = std::thread::spawn(move || {
            tokio::runtime::Runtime::new()
                .unwrap()
                .block_on(worker.execute(None, priority, None, stale_work))
        });
        let deadline = Instant::now() + Duration::from_secs(5);
        while executor.stats().queue_depth == 0 && Instant::now() < deadline {
            std::thread::yield_now();
        }
        assert_eq!(executor.stats().queue_depth, 1);
        clear_generated_cache_root(root).unwrap();
        for (release, _) in &blockers {
            release.send(()).unwrap();
        }
        for (_, handle) in blockers {
            handle.join().unwrap().unwrap();
        }
        let error = queued.join().unwrap().unwrap_err();
        assert!(error.contains("stale"), "unexpected error: {error}");
        assert!(!root.exists() || fs::read_dir(root).unwrap().next().is_none());
        let replacement = replacement_work().unwrap();
        assert!(Path::new(&replacement.file_path).exists());
        executor.shutdown();
    }

    #[test]
    fn queued_generated_assets_keep_admission_generation_across_clear() {
        let _tile_cache_guard = lock_tile_source_cache_for_test();
        use crate::media_executor::Priority;
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("photo.jpg");
        image::RgbImage::from_pixel(256, 256, image::Rgb([40, 80, 120])).save(&source).unwrap();
        let metadata = resolve_source_metadata(&source, None, None).unwrap();

        let thumbnail_root = dir.path().join("thumbnails");
        let generation = CacheGeneration::capture(&thumbnail_root).unwrap();
        let stale_source = source.clone();
        let stale_metadata = metadata.clone();
        let stale_root = thumbnail_root.clone();
        assert_queued_before_clear_rejected(
            Priority::VisibleThumbnail,
            &thumbnail_root,
            move || {
                get_or_create_thumbnail_with_generation(
                    &stale_source,
                    &stale_metadata,
                    &stale_root,
                    generation,
                )
            },
            || get_or_create_thumbnail(&source, &metadata, &thumbnail_root),
        );

        let preview_root = dir.path().join("previews");
        let generation = CacheGeneration::capture(&preview_root).unwrap();
        let stale_source = source.clone();
        let stale_metadata = metadata.clone();
        let stale_root = preview_root.clone();
        assert_queued_before_clear_rejected(
            Priority::CurrentPreview,
            &preview_root,
            move || {
                get_or_create_preview_with_generation(
                    &stale_source,
                    &stale_metadata,
                    &stale_root,
                    64,
                    None,
                    generation,
                )
            },
            || get_or_create_preview(&source, &metadata, &preview_root, 64, None),
        );

        let tile_root = dir.path().join("tiles");
        let generation = CacheGeneration::capture(&tile_root).unwrap();
        let stale_source = source.clone();
        let stale_metadata = metadata.clone();
        let stale_root = tile_root.clone();
        let request = TileRequest {
            source_width: 256,
            source_height: 256,
            tile_size: 128,
            tile_x: 0,
            tile_y: 0,
        };
        assert_queued_before_clear_rejected(
            Priority::CurrentFull,
            &tile_root,
            move || {
                get_or_create_tile_with_generation(
                    &stale_source,
                    &stale_metadata,
                    &stale_root,
                    request,
                    generation,
                )
            },
            || get_or_create_tile(&source, &metadata, &tile_root, request),
        );
    }

    #[test]
    fn canceled_running_producer_removes_staged_output() {
        use crate::media_executor::{MediaExecutor, MediaRequest, Priority};
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("previews");
        let path = root.join(cache_file_name_for_index(1, "jpg"));
        let executor = MediaExecutor::new(2);
        let worker_executor = executor.clone();
        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        let (resume_tx, resume_rx) = std::sync::mpsc::channel();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let output = path.clone();
        let producer = std::thread::spawn(move || {
            tokio::runtime::Runtime::new().unwrap().block_on(worker_executor.execute(
                Some(MediaRequest {
                    request_id: "canceled-cache-publication".into(),
                    generation_token: None,
                    priority: Priority::CurrentPreview,
                }),
                Priority::CurrentPreview,
                None,
                move || {
                    let generation = CacheGeneration::capture(output.parent().unwrap())?;
                    ready_tx.send(()).unwrap();
                    resume_rx.recv().unwrap();
                    let result = write_cache_file(&generation, &output, b"stale")
                        .map_err(|error| error.to_string());
                    done_tx.send(result.is_err()).unwrap();
                    result
                },
            ))
        });
        ready_rx.recv().unwrap();
        assert!(executor.cancel("canceled-cache-publication"));
        resume_tx.send(()).unwrap();
        assert!(done_rx.recv().unwrap());
        assert!(producer.join().unwrap().is_err());
        assert!(!path.exists());
        assert_eq!(fs::read_dir(root).unwrap().count(), 0);
        executor.shutdown();
    }

    #[test]
    fn clear_rejects_suspended_publication_and_preserves_replacement() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().join("previews");
        fs::create_dir_all(&root).unwrap();
        let path = root.join(cache_file_name_for_index(1, "jpg"));
        fs::write(&path, b"old").unwrap();
        let generation = CacheGeneration::capture(&root).unwrap();
        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        let (resume_tx, resume_rx) = std::sync::mpsc::channel();
        let stale_path = path.clone();
        let producer = std::thread::spawn(move || {
            ready_tx.send(()).unwrap();
            resume_rx.recv().unwrap();
            write_cache_file(&generation, &stale_path, b"stale")
        });
        ready_rx.recv().unwrap();
        clear_generated_cache_root(&root).unwrap();
        let replacement = CacheGeneration::capture(&root).unwrap();
        write_cache_file(&replacement, &path, b"replacement").unwrap();
        resume_tx.send(()).unwrap();
        assert!(producer.join().unwrap().is_err());
        assert_eq!(fs::read(&path).unwrap(), b"replacement");
        assert_eq!(fs::read_dir(&root).unwrap().count(), 1);
    }

    #[test]
    fn source_replacement_rejects_suspended_publication() {
        let dir = tempfile::tempdir().unwrap();
        let source = dir.path().join("photo.jpg");
        fs::write(&source, b"before").unwrap();
        let metadata = resolve_source_metadata(&source, None, None).unwrap();
        let root = dir.path().join("previews");
        let generation = CacheGeneration::for_source(&root, &source, &metadata).unwrap();
        let path = root.join(cache_file_name_for_index(1, "jpg"));
        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        let (resume_tx, resume_rx) = std::sync::mpsc::channel();
        let output = path.clone();
        let producer = std::thread::spawn(move || {
            ready_tx.send(()).unwrap();
            resume_rx.recv().unwrap();
            write_cache_file(&generation, &output, b"stale")
        });
        ready_rx.recv().unwrap();
        fs::write(source, b"replacement source").unwrap();
        resume_tx.send(()).unwrap();
        assert!(producer.join().unwrap().is_err());
        assert!(!path.exists());
        assert_eq!(fs::read_dir(root).unwrap().count(), 0);
    }

    #[test]
    fn tile_source_retirement_rejects_suspended_memory_insertion() {
        let cache = Arc::new(Mutex::new(JpegSourceCache::default()));
        let old_cache = Arc::clone(&cache);
        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        let (resume_tx, resume_rx) = std::sync::mpsc::channel();
        let producer = std::thread::spawn(move || {
            let epoch = old_cache.lock().unwrap().epoch;
            ready_tx.send(()).unwrap();
            resume_rx.recv().unwrap();
            old_cache.lock().unwrap().publish(epoch, "old".into(), &Arc::new(vec![1]), 100)
        });
        ready_rx.recv().unwrap();
        {
            let mut guard = cache.lock().unwrap();
            guard.invalidate();
            let epoch = guard.epoch;
            guard.publish(epoch, "new".into(), &Arc::new(vec![2]), 100).unwrap();
        }
        resume_tx.send(()).unwrap();
        assert!(producer.join().unwrap().is_err());
        assert_eq!(cache.lock().unwrap().entry.as_ref().unwrap().key, "new");
    }

    #[test]
    fn jpeg_above_full_decode_budget_still_decodes_small_cropped_tile() {
        // Valid constant-color baseline JPEG: each component block has zero DC difference
        // and EOB, represented by two one-bit Huffman codes. No giant pixel fixture is needed.
        fn segment(bytes: &mut Vec<u8>, marker: u8, payload: &[u8]) {
            bytes.extend_from_slice(&[0xff, marker]);
            bytes.extend_from_slice(&((payload.len() + 2) as u16).to_be_bytes());
            bytes.extend_from_slice(payload);
        }
        let mut jpeg = vec![0xff, 0xd8];
        let mut quant = vec![0];
        quant.extend([1; 64]);
        segment(&mut jpeg, 0xdb, &quant);
        let mut frame = vec![8];
        frame.extend_from_slice(&8000u16.to_be_bytes());
        frame.extend_from_slice(&10000u16.to_be_bytes());
        frame.extend_from_slice(&[3, 1, 0x22, 0, 2, 0x11, 0, 3, 0x11, 0]);
        segment(&mut jpeg, 0xc0, &frame);
        for class in [0, 0x10] {
            let mut table = vec![class, 1];
            table.extend([0; 15]);
            table.push(0);
            segment(&mut jpeg, 0xc4, &table);
        }
        segment(&mut jpeg, 0xda, &[3, 1, 0, 2, 0, 3, 0, 0, 63, 0]);
        jpeg.resize(jpeg.len() + 468_750, 0); // 625 x 500 MCUs, 12 bits each (4:2:0).
        jpeg.extend_from_slice(&[0xff, 0xd9]);
        assert!(image_resource_policy::validate_decoder_memory(
            10000,
            8000,
            240_000_000,
            OperationClass::Preview
        )
        .is_err());
        let tile =
            generate_jpeg_tile(&jpeg, TileBounds { x: 0, y: 0, width: 16, height: 16 }).unwrap();
        assert_eq!(image::load_from_memory(&tile).unwrap().dimensions(), (16, 16));
    }

    #[cfg(windows)]
    #[test]
    fn native_thumbnail_input_growth_is_terminal_without_rust_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("growing.pef");
        fs::write(&path, b"small input").unwrap();
        image_resource_policy::before_next_source_open(|path| {
            fs::OpenOptions::new()
                .write(true)
                .open(path)
                .unwrap()
                .set_len(512 * 1024 * 1024 + 1)
                .unwrap();
        });
        let decoders = image_resource_policy::DECODER_STARTS.with(|count| count.get());
        let rejections = image_resource_policy::rejection_count();
        let error = generate_best_thumbnail_jpeg(&path, None).unwrap_err().to_string();
        assert!(error.contains("Encoded image size"));
        assert!(!error.contains(&path.to_string_lossy().to_string()));
        assert!(image_resource_policy::rejection_count() > rejections);
        assert_eq!(image_resource_policy::DECODER_STARTS.with(|count| count.get()), decoders);
    }

    #[test]
    fn bounded_cached_assets_survive_full_source_admission_rejection() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("large.jpg");
        image::RgbImage::new(16, 16).save(&path).unwrap();
        let mut bytes = fs::read(&path).unwrap();
        let sof = bytes.windows(2).position(|value| value == [0xff, 0xc0]).unwrap();
        bytes[sof + 5..sof + 7].copy_from_slice(&20000u16.to_be_bytes());
        bytes[sof + 7..sof + 9].copy_from_slice(&20000u16.to_be_bytes());
        fs::write(&path, bytes).unwrap();
        let metadata = resolve_source_metadata(&path, None, None).unwrap();
        let cache = dir.path().join("cache");
        fs::create_dir(&cache).unwrap();
        for key in [
            build_cache_key(&path, &metadata),
            build_preview_cache_key(&path, &metadata, 2048, None),
        ] {
            image::RgbImage::new(32, 24)
                .save(cache.join(format!("{}.jpg", hash_cache_key(&key))))
                .unwrap();
        }
        let count = image_resource_policy::DECODER_STARTS.with(|count| count.get());
        assert!(get_or_create_thumbnail(&path, &metadata, &cache).is_ok());
        assert!(get_or_create_preview(&path, &metadata, &cache, 2048, None).is_ok());
        assert_eq!(image_resource_policy::DECODER_STARTS.with(|count| count.get()), count);
        assert!(decode_image_with_orientation(&path).is_err());
    }
    use base64::Engine;
    use tempfile::tempdir;

    fn write_orientation(path: &Path, orientation: u16) {
        let mut image = fs::read(path).unwrap();
        let mut exif = b"Exif\0\0II*\0\x08\0\0\0\x01\0".to_vec();
        exif.extend_from_slice(&0x0112_u16.to_le_bytes());
        exif.extend_from_slice(&3_u16.to_le_bytes());
        exif.extend_from_slice(&1_u32.to_le_bytes());
        exif.extend_from_slice(&orientation.to_le_bytes());
        exif.extend_from_slice(&0_u16.to_le_bytes());

        let segment_length = u16::try_from(exif.len() + 2).unwrap();
        let mut segment = vec![0xff, 0xe1];
        segment.extend_from_slice(&segment_length.to_be_bytes());
        segment.extend_from_slice(&exif);
        image.splice(2..2, segment);
        fs::write(path, image).unwrap();
    }

    fn test_rgb_pixels(width: usize, height: usize) -> Vec<u8> {
        (0..height)
            .flat_map(|y| {
                (0..width).flat_map(move |x| {
                    [
                        ((x * 2 + y) % 256) as u8,
                        ((y * 2 + x * 3 + 29) % 256) as u8,
                        ((x + y * 3 + 61) % 256) as u8,
                    ]
                })
            })
            .collect()
    }

    fn test_gray_pixels(width: usize, height: usize) -> Vec<u8> {
        (0..height)
            .flat_map(|y| (0..width).map(move |x| ((x * 2 + y * 3 + 17) % 256) as u8))
            .collect()
    }

    fn test_ycck_jpeg() -> Vec<u8> {
        let mut ycck = Vec::with_capacity(16 * 16 * 4);
        for y in 0..16_u32 {
            for x in 0..16_u32 {
                let red = (x * 13 + y * 5 + 17) as f64;
                let green = (x * 7 + y * 11 + 29) as f64;
                let blue = (x * 3 + y * 19 + 43) as f64;
                let luma = (0.299 * red + 0.587 * green + 0.114 * blue).round().clamp(0.0, 255.0);
                let cb = (128.0 - 0.168_736 * red - 0.331_264 * green + 0.5 * blue)
                    .round()
                    .clamp(0.0, 255.0);
                let cr = (128.0 + 0.5 * red - 0.418_688 * green - 0.081_312 * blue)
                    .round()
                    .clamp(0.0, 255.0);
                ycck.extend([luma as u8, cb as u8, cr as u8, ((x + y) * 7) as u8]);
            }
        }
        let mut jpeg = libjpeg_turbo_rs::compress(
            &ycck,
            16,
            16,
            libjpeg_turbo_rs::PixelFormat::Cmyk,
            90,
            libjpeg_turbo_rs::Subsampling::S444,
        )
        .unwrap();
        let adobe = jpeg
            .windows(5)
            .position(|marker| marker == b"Adobe")
            .expect("CMYK JPEG must contain an Adobe APP14 marker");
        // APP14 stores Adobe, version, flags0, flags1, then the transform byte; transform 2 is
        // the YCCK declaration. The source channels above are already YCbCr plus K.
        jpeg[adobe + 11] = 2;
        jpeg
    }

    fn bounded_test_decode(path: &Path, max_dimension: u32) -> DynamicImage {
        let reduced =
            try_decode_reduced_jpeg(path, OperationClass::Preview, max_dimension).unwrap();
        let image = match reduced {
            ReducedJpegDecode::Reduced(image) => image,
            ReducedJpegDecode::NotApplicable => {
                decode_image_with_orientation_for_operation(path, OperationClass::Preview).unwrap()
            }
            ReducedJpegDecode::Fallback => panic!("test fixture should decode successfully"),
        };
        if image.width() > max_dimension || image.height() > max_dimension {
            image.resize(max_dimension, max_dimension, image::imageops::FilterType::Triangle)
        } else {
            image
        }
    }

    fn bounded_full_test_decode(path: &Path, max_dimension: u32) -> DynamicImage {
        let image =
            decode_image_with_orientation_for_operation(path, OperationClass::Preview).unwrap();
        if image.width() > max_dimension || image.height() > max_dimension {
            image.resize(max_dimension, max_dimension, image::imageops::FilterType::Triangle)
        } else {
            image
        }
    }

    fn assert_images_within_tolerance(
        actual: &DynamicImage,
        expected: &DynamicImage,
        max_channel_delta: u8,
        max_mean_delta: f64,
    ) {
        assert_eq!(actual.dimensions(), expected.dimensions());
        let actual = actual.to_rgb8();
        let expected = expected.to_rgb8();
        let mut max_delta = 0_u8;
        let mut total_delta = 0_u64;
        let mut sample_count = 0_u64;
        for (actual, expected) in actual.pixels().zip(expected.pixels()) {
            for (actual, expected) in actual.0.iter().zip(expected.0.iter()) {
                let delta = actual.abs_diff(*expected);
                max_delta = max_delta.max(delta);
                total_delta += u64::from(delta);
                sample_count += 1;
            }
        }
        let mean_delta = total_delta as f64 / sample_count.max(1) as f64;
        assert!(
            max_delta <= max_channel_delta && mean_delta <= max_mean_delta,
            "reduced JPEG differs from full decode: max delta {max_delta}, mean delta {mean_delta:.2}"
        );
    }

    fn cache_file_name_for_index(index: usize, extension: &str) -> String {
        format!("{index:064x}.{extension}")
    }

    #[test]
    fn cache_key_is_stable_for_same_input() {
        let metadata = SourceMetadata { size_bytes: 42, modified_epoch_nanos: 123 };
        let path = Path::new("C:/images/photo.jpg");
        let key_a = build_cache_key(path, &metadata);
        let key_b = build_cache_key(path, &metadata);
        assert_eq!(key_a, key_b);
        assert_eq!(hash_cache_key(&key_a), hash_cache_key(&key_b));
    }

    #[test]
    fn cache_key_changes_when_metadata_changes() {
        let path = Path::new("C:/images/photo.jpg");
        let key_a =
            build_cache_key(path, &SourceMetadata { size_bytes: 42, modified_epoch_nanos: 123 });
        let key_b =
            build_cache_key(path, &SourceMetadata { size_bytes: 43, modified_epoch_nanos: 123 });
        let key_c =
            build_cache_key(path, &SourceMetadata { size_bytes: 42, modified_epoch_nanos: 124 });
        assert_ne!(key_a, key_b);
        assert_ne!(key_a, key_c);
    }

    #[test]
    fn modified_timestamp_parser_accepts_legacy_seconds_and_nanoseconds() {
        assert_eq!(parse_modified_epoch_nanos("1700000000"), Some(1_700_000_000_000_000_000));
        assert_eq!(
            parse_modified_epoch_nanos("1700000000123456789"),
            Some(1_700_000_000_123_456_789)
        );
    }

    #[test]
    fn preview_cache_key_changes_with_max_dimension() {
        let metadata = SourceMetadata { size_bytes: 42, modified_epoch_nanos: 123 };
        let path = Path::new("C:/images/photo.jpg");

        let small = build_preview_cache_key(path, &metadata, 1024, None);
        let large = build_preview_cache_key(path, &metadata, 2048, None);

        assert_ne!(small, large);
    }

    #[test]
    fn preview_cache_key_changes_with_invalidation_bust() {
        let metadata = SourceMetadata { size_bytes: 42, modified_epoch_nanos: 123 };
        let path = Path::new("C:/images/photo.jpg");

        let base = build_preview_cache_key(path, &metadata, 2048, None);
        let busted = build_preview_cache_key(path, &metadata, 2048, Some(1_767_225_605_000));

        assert_ne!(base, busted);
    }

    #[test]
    fn oriented_decode_applies_exif_rotation_and_preserves_source() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("oriented.jpg");
        image::RgbImage::from_fn(320, 160, |x, y| image::Rgb([x as u8, y as u8, 0]))
            .save(&image_path)
            .unwrap();
        write_orientation(&image_path, 6);
        let source_bytes = fs::read(&image_path).unwrap();

        let decoded = decode_image_with_orientation(&image_path).unwrap();
        let metadata = resolve_source_metadata(&image_path, None, None).unwrap();
        let thumbnail =
            get_or_create_thumbnail(&image_path, &metadata, &dir.path().join("thumbs")).unwrap();
        let preview =
            get_or_create_preview(&image_path, &metadata, &dir.path().join("previews"), 160, None)
                .unwrap();

        assert_eq!(decoded.dimensions(), (160, 320));
        assert_eq!(oriented_image_dimensions(&image_path).unwrap(), (160, 320));
        assert_eq!(image::open(&thumbnail.file_path).unwrap().dimensions(), (80, 160));
        assert_eq!(preview.width, Some(80));
        assert_eq!(preview.height, Some(160));
        assert_eq!(fs::read(&image_path).unwrap(), source_bytes);
    }

    #[test]
    fn no_orientation_and_non_exif_formats_keep_dimensions() {
        let dir = tempdir().unwrap();
        let jpeg_path = dir.path().join("plain.jpg");
        let png_path = dir.path().join("plain.png");
        image::RgbImage::from_pixel(80, 40, image::Rgb([1, 2, 3])).save(&jpeg_path).unwrap();
        image::RgbImage::from_pixel(80, 40, image::Rgb([1, 2, 3])).save(&png_path).unwrap();

        assert_eq!(decode_image_with_orientation(&jpeg_path).unwrap().dimensions(), (80, 40));
        assert_eq!(oriented_image_dimensions(&png_path).unwrap(), (80, 40));
    }

    #[test]
    fn oriented_jpeg_tiles_use_displayed_dimensions_and_coordinates() {
        let _tile_cache_guard = lock_tile_source_cache_for_test();
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("oriented-large.jpg");
        let cache_dir = dir.path().join("tiles");
        image::RgbImage::from_pixel(640, 480, image::Rgb([12, 34, 56])).save(&image_path).unwrap();
        write_orientation(&image_path, 6);

        let metadata = resolve_source_metadata(&image_path, None, None).unwrap();
        let asset = get_or_create_tile(
            &image_path,
            &metadata,
            &cache_dir,
            TileRequest {
                source_width: 480,
                source_height: 640,
                tile_size: 256,
                tile_x: 0,
                tile_y: 0,
            },
        )
        .unwrap();
        let tile = image::open(&asset.file_path).unwrap();

        assert_eq!(tile.dimensions(), (256, 256));
        assert_eq!(asset.width, Some(256));
        assert_eq!(asset.height, Some(256));
    }

    #[test]
    fn oriented_jpeg_tiles_match_full_decode_for_mcu_unaligned_crop() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("oriented-odd.jpg");
        let raw_width = 321;
        let raw_height = 257;
        let source_image = image::RgbImage::from_fn(raw_width, raw_height, |x, y| {
            let block_x = x / 16;
            let block_y = y / 16;
            image::Rgb([
                (block_x * 35) as u8,
                (block_y * 53) as u8,
                ((block_x + block_y) * 17) as u8,
            ])
        });
        let mut file = fs::File::create(&image_path).unwrap();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut file, 100)
            .encode_image(&image::DynamicImage::ImageRgb8(source_image))
            .unwrap();
        drop(file);
        write_orientation(&image_path, 8);

        let source = fs::read(&image_path).unwrap();
        let bounds = validate_tile_request(TileRequest {
            source_width: raw_height,
            source_height: raw_width,
            tile_size: 128,
            tile_x: 1,
            tile_y: 1,
        })
        .unwrap();
        let tile_bytes = generate_jpeg_tile(&source, bounds).unwrap();
        let tile = image::load_from_memory(&tile_bytes).unwrap().to_rgb8();
        let full = decode_image_with_orientation(&image_path).unwrap().to_rgb8();
        let expected =
            image::imageops::crop_imm(&full, bounds.x, bounds.y, bounds.width, bounds.height)
                .to_image();

        assert_eq!(tile.dimensions(), expected.dimensions());
        for y in 0..tile.height() {
            for x in 0..tile.width() {
                let actual = tile.get_pixel(x, y).0;
                let expected = expected.get_pixel(x, y).0;
                for channel in 0..3 {
                    let difference =
                        (i16::from(actual[channel]) - i16::from(expected[channel])).abs();
                    assert!(
                        difference <= 20,
                        "pixel mismatch at ({x}, {y}), channel {channel}: actual={}, expected={}",
                        actual[channel],
                        expected[channel]
                    );
                }
            }
        }
    }

    #[test]
    fn generate_jpeg_tile_rejects_out_of_bounds_tile_for_oriented_image() {
        let dir = tempfile::tempdir().unwrap();
        let image_path = dir.path().join("oriented-out-of-bounds.jpg");
        let source_image = image::RgbImage::from_pixel(240, 120, image::Rgb([40, 80, 120]));
        source_image.save(&image_path).unwrap();
        // Orientation 6 (Rotate90) yields oriented dimensions 120x240.
        write_orientation(&image_path, 6);
        let source = fs::read(&image_path).unwrap();

        for bounds in [
            // Exceeds oriented width (120) — would underflow raw_height - 1 - x if unchecked.
            TileBounds { x: 100, y: 0, width: 64, height: 64 },
            // Exceeds oriented height (240).
            TileBounds { x: 0, y: 200, width: 64, height: 64 },
            // Zero width or height.
            TileBounds { x: 0, y: 0, width: 0, height: 64 },
            TileBounds { x: 0, y: 0, width: 64, height: 0 },
            // Checked addition overflow.
            TileBounds { x: u32::MAX, y: 0, width: 16, height: 16 },
        ] {
            let error = generate_jpeg_tile(&source, bounds)
                .expect_err("out-of-bounds tile request must return an error without panicking");
            assert!(
                error.contains("exceed oriented image dimensions"),
                "unexpected error for {bounds:?}: {error}"
            );
        }
    }

    #[test]
    fn tile_cache_key_changes_with_coordinates() {
        let metadata = SourceMetadata { size_bytes: 42, modified_epoch_nanos: 123 };
        let path = Path::new("C:/images/photo.jpg");
        let first = build_tile_cache_key(
            path,
            &metadata,
            TileRequest {
                source_width: 4_000,
                source_height: 3_000,
                tile_size: 512,
                tile_x: 0,
                tile_y: 1,
            },
        )
        .unwrap();
        let second = build_tile_cache_key(
            path,
            &metadata,
            TileRequest {
                source_width: 4_000,
                source_height: 3_000,
                tile_size: 512,
                tile_x: 1,
                tile_y: 1,
            },
        )
        .unwrap();

        assert_ne!(first, second);
    }

    #[test]
    fn tile_validation_clips_edge_tiles_to_source_bounds() {
        let bounds = validate_tile_request(TileRequest {
            source_width: 1_100,
            source_height: 900,
            tile_size: 512,
            tile_x: 2,
            tile_y: 1,
        })
        .unwrap();

        assert_eq!(bounds, TileBounds { x: 1_024, y: 512, width: 76, height: 388 });
    }

    #[test]
    fn tile_validation_rejects_out_of_bounds_requests() {
        let error = validate_tile_request(TileRequest {
            source_width: 1_100,
            source_height: 900,
            tile_size: 512,
            tile_x: 3,
            tile_y: 1,
        })
        .unwrap_err();

        assert!(error.contains("outside"));
    }

    #[test]
    fn tile_decode_support_includes_jpeg_and_native_detail_formats() {
        assert!(tile_decode_supported_for_path(Path::new("photo.jpg")));
        assert!(tile_decode_supported_for_path(Path::new("photo.jpeg")));
        #[cfg(windows)]
        assert!(tile_decode_supported_for_path(Path::new("photo.heic")));
        #[cfg(not(windows))]
        assert!(!tile_decode_supported_for_path(Path::new("photo.heic")));
        assert!(!tile_decode_supported_for_path(Path::new("photo.png")));
    }

    #[test]
    fn thumbnail_requests_write_and_reuse_cache_file() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("sample.png");
        let cache_dir = dir.path().join("thumbs");

        let image = image::RgbaImage::from_fn(64, 64, |_, _| image::Rgba([255, 0, 0, 255]));
        image.save(&image_path).unwrap();

        let metadata = resolve_source_metadata(&image_path, None, None).unwrap();
        let first = get_or_create_thumbnail(&image_path, &metadata, &cache_dir).unwrap();
        let second = get_or_create_thumbnail(&image_path, &metadata, &cache_dir).unwrap();

        assert!(first.file_path.ends_with(".jpg"));
        assert_eq!(first, second);
        assert!(Path::new(&first.file_path).exists());

        let files: Vec<_> = fs::read_dir(&cache_dir).unwrap().flatten().collect();
        assert_eq!(files.len(), 1);
        assert_eq!(files[0].path().extension().and_then(|ext| ext.to_str()), Some("jpg"));
    }

    #[test]
    fn preview_requests_write_atomically_and_reuse_cache_file() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("sample.jpg");
        let cache_dir = dir.path().join("previews");

        image::RgbImage::from_pixel(3200, 1800, image::Rgb([12, 34, 56]))
            .save(&image_path)
            .unwrap();

        let metadata = resolve_source_metadata(&image_path, None, None).unwrap();
        let first = get_or_create_preview(&image_path, &metadata, &cache_dir, 2048, None).unwrap();
        let second = get_or_create_preview(&image_path, &metadata, &cache_dir, 2048, None).unwrap();

        assert!(first.file_path.ends_with(".jpg"));
        assert_eq!(first, second);
        assert!(Path::new(&first.file_path).exists());
        assert!(fs::read_dir(&cache_dir).unwrap().flatten().all(|entry| entry
            .path()
            .extension()
            .and_then(|ext| ext.to_str())
            != Some("tmp")));
    }

    #[test]
    fn raw_preview_requests_return_stable_placeholder_asset() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("sample.pef");
        let cache_dir = dir.path().join("previews");
        fs::write(&image_path, b"not-a-decodable-raw").unwrap();

        let metadata = resolve_source_metadata(&image_path, None, None).unwrap();
        let first = get_or_create_preview(&image_path, &metadata, &cache_dir, 2048, None).unwrap();
        let second = get_or_create_preview(&image_path, &metadata, &cache_dir, 2048, None).unwrap();

        assert!(first.file_path.ends_with(".svg"));
        assert_eq!(first, second);
        assert_eq!(first.width, Some(PREVIEW_PLACEHOLDER_SIZE));
        assert_eq!(first.height, Some(PREVIEW_PLACEHOLDER_SIZE));

        let decoded = fs::read_to_string(&first.file_path).unwrap();
        assert!(decoded.contains(">PEF<"));
        assert!(decoded.contains("RAW preview unavailable"));
    }

    #[test]
    fn provided_metadata_is_used_when_filesystem_metadata_is_unavailable() {
        let metadata =
            resolve_source_metadata(Path::new("missing-file.jpg"), Some(42), Some("123")).unwrap();

        assert_eq!(metadata.size_bytes, 42);
        assert_eq!(metadata.modified_epoch_nanos, 123_000_000_000);
    }

    #[test]
    fn preview_invalidation_bust_creates_distinct_preview_asset() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("sample.jpg");
        let cache_dir = dir.path().join("previews");

        image::RgbImage::from_pixel(3200, 1800, image::Rgb([12, 34, 56]))
            .save(&image_path)
            .unwrap();

        let metadata = resolve_source_metadata(&image_path, None, None).unwrap();
        let first = get_or_create_preview(&image_path, &metadata, &cache_dir, 2048, None).unwrap();
        let second =
            get_or_create_preview(&image_path, &metadata, &cache_dir, 2048, Some(42)).unwrap();

        assert_ne!(first.cache_key, second.cache_key);
        assert_ne!(first.file_path, second.file_path);
        assert!(Path::new(&second.file_path).exists());
    }

    #[test]
    fn thumbnail_generation_falls_back_to_temp_storage_when_cache_setup_fails() {
        let dir = tempdir().unwrap();
        let temp_fallback_dir = dir.path().join("lightframe-generated-assets");
        let _temp_root_guard = ScopedTempGeneratedAssetRoot::new(temp_fallback_dir.clone());
        let image_path = dir.path().join("sample.png");
        let cache_root_file = dir.path().join("cache-root-is-file");
        let invalid_cache_dir = cache_root_file.join("thumbnails");

        let image = image::RgbaImage::from_fn(64, 64, |_, _| image::Rgba([0, 255, 0, 255]));
        image.save(&image_path).unwrap();
        fs::write(&cache_root_file, b"not-a-directory").unwrap();

        let metadata = resolve_source_metadata(&image_path, None, None).unwrap();
        let asset = get_or_create_thumbnail(&image_path, &metadata, &invalid_cache_dir).unwrap();

        assert!(asset.file_path.ends_with(".jpg"));
        assert!(asset.file_path.contains("lightframe-generated-assets"));
        assert!(Path::new(&asset.file_path).starts_with(&temp_fallback_dir));
        assert!(Path::new(&asset.file_path).exists());
    }

    #[test]
    fn preview_generation_falls_back_to_temp_storage_when_cache_setup_fails() {
        let dir = tempdir().unwrap();
        let temp_fallback_dir = dir.path().join("lightframe-generated-assets");
        let _temp_root_guard = ScopedTempGeneratedAssetRoot::new(temp_fallback_dir.clone());
        let image_path = dir.path().join("sample.jpg");
        let cache_root_file = dir.path().join("cache-root-is-file");
        let invalid_cache_dir = cache_root_file.join("previews");

        image::RgbImage::from_pixel(1024, 768, image::Rgb([12, 34, 56])).save(&image_path).unwrap();
        fs::write(&cache_root_file, b"not-a-directory").unwrap();

        let metadata = resolve_source_metadata(&image_path, None, None).unwrap();
        let asset =
            get_or_create_preview(&image_path, &metadata, &invalid_cache_dir, 2048, None).unwrap();

        assert!(asset.file_path.ends_with(".jpg"));
        assert!(asset.file_path.contains("lightframe-generated-assets"));
        assert!(Path::new(&asset.file_path).starts_with(&temp_fallback_dir));
        assert!(Path::new(&asset.file_path).exists());
    }

    #[test]
    fn clear_generated_cache_all_clears_folder_index_legacy_dirs_and_temp_fallback() {
        let dir = tempdir().unwrap();
        let cache_root = dir.path().join("cache");
        let temp_fallback_dir = dir.path().join("lightframe-generated-assets");
        let _temp_root_guard = ScopedTempGeneratedAssetRoot::new(temp_fallback_dir.clone());

        let thumbnails_dir = cache_root.join("thumbnails");
        fs::create_dir_all(&thumbnails_dir).unwrap();
        fs::write(thumbnails_dir.join(cache_file_name_for_index(1, "jpg")), b"thumb").unwrap();

        let photos_dir = dir.path().join("photos");
        fs::create_dir_all(&photos_dir).unwrap();
        let photo_path = photos_dir.join("one.jpg");
        fs::write(&photo_path, b"jpg").unwrap();
        let index_root = crate::folder_index::index_root(&cache_root);
        crate::folder_index::write_folder_images(
            &index_root,
            &photos_dir,
            &[crate::commands::ImageFile {
                path: photo_path.to_string_lossy().to_string(),
                file_name: "one.jpg".to_string(),
                extension: "jpg".to_string(),
                size_bytes: 3,
                modified_at: Some("100".to_string()),
                created_at: None,
            }],
        )
        .unwrap();

        let legacy_v2 = crate::folder_index::folder_index_root(&cache_root)
            .join("v2")
            .join("ab")
            .join("legacy.json");
        let legacy_v4 = crate::folder_index::folder_index_root(&cache_root)
            .join("v4")
            .join("cd")
            .join("legacy.json");
        fs::create_dir_all(legacy_v2.parent().unwrap()).unwrap();
        fs::create_dir_all(legacy_v4.parent().unwrap()).unwrap();
        fs::write(&legacy_v2, b"v2-bytes").unwrap();
        fs::write(&legacy_v4, b"v4-bytes").unwrap();

        fs::create_dir_all(&temp_fallback_dir).unwrap();
        let temp_asset = temp_fallback_dir.join(cache_file_name_for_index(9, "jpg"));
        let stale_tmp =
            temp_fallback_dir.join(format!("{}.1.tmp", cache_file_name_for_index(10, "jpg")));
        fs::write(&temp_asset, b"fallback-jpg").unwrap();
        fs::write(&stale_tmp, b"stale-tmp").unwrap();

        let before = generated_cache_summary(&cache_root);
        assert!(before.total_file_count >= 5);
        assert!(before
            .buckets
            .iter()
            .any(|bucket| bucket.scope == "folderIndex" && bucket.file_count == 3));
        assert!(before
            .buckets
            .iter()
            .any(|bucket| bucket.scope == "tempFallback" && bucket.file_count == 1));

        let _anim_lock = crate::animation::lock_decoder_cache_for_test();
        let after = clear_generated_cache(&cache_root, GeneratedCacheClearScope::All).unwrap();
        assert_eq!(after.total_file_count, 0);
        assert_eq!(after.total_size_bytes, 0);
        assert!(!legacy_v2.exists());
        assert!(!legacy_v4.exists());
        assert!(!temp_asset.exists());
        assert!(!stale_tmp.exists());
        assert!(crate::folder_index::read_folder_images(&index_root, &photos_dir).is_empty());
    }

    #[test]
    fn cache_asset_bytes_rejects_stale_source_without_temp_fallback_or_stale_hit() {
        let dir = tempdir().unwrap();
        let cache_dir = dir.path().join("thumbnails");
        let temp_fallback_dir = dir.path().join("lightframe-generated-assets");
        let _temp_root_guard = ScopedTempGeneratedAssetRoot::new(temp_fallback_dir.clone());
        let source_path = dir.path().join("source.jpg");
        fs::write(&source_path, b"initial-image-bytes").unwrap();

        let initial_meta = resolve_source_metadata(&source_path, None, None).unwrap();
        let generation =
            CacheGeneration::for_source(&cache_dir, &source_path, &initial_meta).unwrap();
        let cache_hash = "a".repeat(64);

        // Modify source after capturing generation so source validation fails.
        fs::write(&source_path, b"modified-image-bytes-longer").unwrap();

        let err = cache_asset_bytes(
            &generation,
            &cache_dir,
            false,
            &cache_hash,
            GeneratedImageFormat::Jpeg,
            b"stale-bytes",
            Some((16, 16)),
        )
        .unwrap_err();
        assert!(err.contains("source changed"), "unexpected error: {err}");
        assert!(!temp_fallback_dir.exists());

        // Even if a matching cached file already exists, store_generated_asset must reject stale source.
        fs::create_dir_all(&temp_fallback_dir).unwrap();
        let existing_asset =
            generated_asset_path(&temp_fallback_dir, &cache_hash, GeneratedImageFormat::Jpeg);
        fs::write(&existing_asset, b"stale-cached-bytes").unwrap();

        let err = store_generated_asset(
            &generation,
            &temp_fallback_dir,
            &cache_hash,
            GeneratedImageFormat::Jpeg,
            b"stale-bytes",
            Some((16, 16)),
        )
        .unwrap_err();
        assert!(err.contains("source changed"), "unexpected error: {err}");
    }

    #[test]
    fn unsupported_formats_return_stable_placeholder_thumbnail_asset() {
        let dir = tempdir().unwrap();
        let cache_dir = dir.path().join("thumbs");

        for (extension, expected_label) in
            [("heic", "HEIC"), ("heif", "HEIF"), ("avif", "AVIF"), ("svg", "SVG"), ("pef", "PEF")]
        {
            let image_path = dir.path().join(format!("sample.{}", extension));
            fs::write(&image_path, b"not-a-decodable-image").unwrap();

            let metadata = resolve_source_metadata(&image_path, None, None).unwrap();
            let first = get_or_create_thumbnail(&image_path, &metadata, &cache_dir).unwrap();
            let second = get_or_create_thumbnail(&image_path, &metadata, &cache_dir).unwrap();

            assert!(first.file_path.ends_with(".svg"));
            assert_eq!(first, second);

            let decoded = fs::read_to_string(&first.file_path).unwrap();
            assert!(decoded.contains(&format!(">{}<", expected_label)));
        }

        let cached_jpg_files = fs::read_dir(&cache_dir)
            .unwrap()
            .flatten()
            .filter(|entry| entry.path().extension().and_then(|ext| ext.to_str()) == Some("jpg"))
            .count();
        assert_eq!(cached_jpg_files, 0);
    }

    #[cfg(windows)]
    #[test]
    fn cached_thumbnail_lookup_skips_svg_fallbacks_for_native_preferred_formats() {
        let formats = cached_thumbnail_formats(Path::new("sample.heic"), "cache-key");

        assert_eq!(formats, &[GeneratedImageFormat::Jpeg]);
    }

    #[test]
    fn cached_thumbnail_lookup_allows_svg_fallbacks_for_non_native_formats() {
        let formats = cached_thumbnail_formats(Path::new("sample.svg"), "cache-key");

        assert_eq!(formats, &[GeneratedImageFormat::Jpeg, GeneratedImageFormat::Svg]);
    }

    #[cfg(windows)]
    #[test]
    fn cached_preview_lookup_skips_svg_fallbacks_for_native_raw_formats() {
        let formats =
            cached_preview_formats(Path::new("sample.pef"), "cached-preview-native-raw-empty-key");

        assert_eq!(formats, &[GeneratedImageFormat::Jpeg]);
    }

    #[cfg(windows)]
    #[test]
    fn cached_raw_fallbacks_are_reused_after_native_failure() {
        let path = Path::new("sample.pef");
        let failed_key = "cached-raw-fallback-reuse-failed-key";
        let other_key = "cached-raw-fallback-reuse-other-key";
        remember_raw_native_decode_failure(path, failed_key);

        assert_eq!(
            cached_thumbnail_formats(path, failed_key),
            &[GeneratedImageFormat::Jpeg, GeneratedImageFormat::Svg]
        );
        assert_eq!(
            cached_preview_formats(path, failed_key),
            &[GeneratedImageFormat::Jpeg, GeneratedImageFormat::Png, GeneratedImageFormat::Svg]
        );
        assert_eq!(cached_preview_formats(path, other_key), &[GeneratedImageFormat::Jpeg]);
    }

    #[cfg(not(windows))]
    #[test]
    fn cached_preview_lookup_allows_svg_fallbacks_for_raw_formats_without_native_codecs() {
        let formats = cached_preview_formats(Path::new("sample.cr2"), "cache-key");

        assert_eq!(
            formats,
            &[GeneratedImageFormat::Jpeg, GeneratedImageFormat::Png, GeneratedImageFormat::Svg]
        );
    }

    #[test]
    fn fallback_formats_do_not_mask_io_errors() {
        let dir = tempdir().unwrap();
        let cache_dir = dir.path().join("thumbs");
        let missing = dir.path().join("missing.heic");
        let metadata = SourceMetadata { size_bytes: 1, modified_epoch_nanos: 1 };

        let error = get_or_create_thumbnail(&missing, &metadata, &cache_dir).unwrap_err();
        assert!(error.contains("Failed to generate thumbnail"));
    }

    #[test]
    fn supported_decode_formats_still_return_errors_when_corrupt() {
        let dir = tempdir().unwrap();
        let cache_dir = dir.path().join("thumbs");
        let broken_jpg = dir.path().join("broken.jpg");
        fs::write(&broken_jpg, b"not-a-real-jpeg").unwrap();
        let metadata = resolve_source_metadata(&broken_jpg, None, None).unwrap();

        let error = get_or_create_thumbnail(&broken_jpg, &metadata, &cache_dir).unwrap_err();
        assert!(error.contains("Failed to generate thumbnail"));
    }

    #[test]
    fn cleanup_accounts_retained_bytes_and_refuses_failed_scans() {
        let dir = tempdir().unwrap();
        assert_eq!(cleanup_cache_best_effort(&dir.path().join("missing")), None);
        for index in 0..3 {
            let path = dir.path().join(cache_file_name_for_index(index, "jpg"));
            fs::File::create(path).unwrap().set_len(MAX_CACHE_BYTES / 2).unwrap();
        }
        // The files need no raster payload: maintenance accounts allocated file lengths.
        let retained = cleanup_cache_best_effort(dir.path()).unwrap();
        assert_eq!(retained, (1, MAX_CACHE_BYTES / 2));
        assert_eq!(cleanup_cache_best_effort(dir.path()), Some(retained));
    }

    #[test]
    fn cleanup_preserves_non_cache_jpg_and_can_remove_hashed_cache_files() {
        let dir = tempdir().unwrap();
        let cache_dir = dir.path().join("thumbs");
        fs::create_dir_all(&cache_dir).unwrap();

        for i in 0..=MAX_CACHE_ENTRIES {
            let hashed_name = cache_file_name_for_index(i, "jpg");
            fs::write(cache_dir.join(hashed_name), b"1").unwrap();
        }
        fs::write(cache_dir.join("family-photo.jpg"), b"do-not-delete").unwrap();

        let retained = cleanup_cache_best_effort(&cache_dir).unwrap();
        assert_eq!(retained.0, MAX_CACHE_ENTRIES * 9 / 10);
        assert_eq!(retained.1, retained.0 as u64);
        assert_eq!(cleanup_cache_best_effort(&cache_dir), Some(retained));

        let remaining_hashed = fs::read_dir(&cache_dir)
            .unwrap()
            .flatten()
            .filter(|entry| is_generated_cache_filename(&entry.file_name().to_string_lossy()))
            .count();
        assert!(remaining_hashed <= MAX_CACHE_ENTRIES);
        assert!(cache_dir.join("family-photo.jpg").exists());
    }

    #[test]
    fn generated_cache_summary_counts_and_clears_scoped_cache_files() {
        let dir = tempdir().unwrap();
        let cache_root = dir.path();
        let thumbnails_dir = cache_root.join("thumbnails");
        let previews_dir = cache_root.join("previews");
        fs::create_dir_all(&thumbnails_dir).unwrap();
        fs::create_dir_all(&previews_dir).unwrap();

        fs::write(thumbnails_dir.join(cache_file_name_for_index(1, "jpg")), b"thumb").unwrap();
        fs::write(previews_dir.join(cache_file_name_for_index(2, "png")), b"preview").unwrap();
        fs::write(previews_dir.join("family-photo.jpg"), b"do-not-delete").unwrap();

        let summary = generated_cache_summary(cache_root);
        assert_eq!(summary.total_file_count, 2);
        assert_eq!(summary.total_size_bytes, 12);

        let summary =
            clear_generated_cache(cache_root, GeneratedCacheClearScope::Previews).unwrap();
        assert_eq!(summary.total_file_count, 1);
        assert!(thumbnails_dir.join(cache_file_name_for_index(1, "jpg")).exists());
        assert!(!previews_dir.join(cache_file_name_for_index(2, "png")).exists());
        assert!(previews_dir.join("family-photo.jpg").exists());

        let animation_dir = cache_root.join("animation-frames");
        fs::create_dir_all(&animation_dir).unwrap();
        fs::write(animation_dir.join(cache_file_name_for_index(3, "png")), b"anim").unwrap();
        let summary_with_anim = generated_cache_summary(cache_root);
        assert_eq!(summary_with_anim.total_file_count, 2);
        let _anim_lock = crate::animation::lock_decoder_cache_for_test();
        let cleared_anim =
            clear_generated_cache(cache_root, GeneratedCacheClearScope::AnimationFrames).unwrap();
        assert_eq!(cleared_anim.total_file_count, 1);
        assert!(thumbnails_dir.join(cache_file_name_for_index(1, "jpg")).exists());
        assert!(!animation_dir.join(cache_file_name_for_index(3, "png")).exists());
    }

    #[test]
    fn cleanup_refuses_symlinked_cache_root() {
        let dir = tempdir().unwrap();
        let target_dir = dir.path().join("real-photos");
        fs::create_dir_all(&target_dir).unwrap();

        for i in 0..=MAX_CACHE_ENTRIES {
            let hashed_name = cache_file_name_for_index(i, "jpg");
            fs::write(target_dir.join(hashed_name), b"1").unwrap();
        }
        let victim = target_dir.join("vacation.jpg");
        fs::write(&victim, b"original").unwrap();

        let link_path = dir.path().join("thumbs-link");
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&target_dir, &link_path).unwrap();
        }
        #[cfg(windows)]
        {
            if std::os::windows::fs::symlink_dir(&target_dir, &link_path).is_err() {
                return;
            }
        }

        cleanup_cache_best_effort(&link_path);

        assert!(victim.exists());
        let hashed_count = fs::read_dir(&target_dir)
            .unwrap()
            .flatten()
            .filter(|entry| is_generated_cache_filename(&entry.file_name().to_string_lossy()))
            .count();
        assert_eq!(hashed_count, MAX_CACHE_ENTRIES + 1);
    }

    #[cfg(windows)]
    #[test]
    fn redirected_cache_root_guard_rejects_reparse_point_roots() {
        let dir = tempdir().unwrap();
        let target_dir = dir.path().join("target");
        fs::create_dir_all(&target_dir).unwrap();
        let link_path = dir.path().join("cache-link");

        if std::os::windows::fs::symlink_dir(&target_dir, &link_path).is_err() {
            return;
        }

        assert!(is_redirected_cache_root(&link_path));
    }

    #[test]
    fn placeholder_svg_stays_ascii_safe() {
        let svg = placeholder_thumbnail_svg("svg");
        assert!(svg.is_ascii());
        let encoded = base64::engine::general_purpose::STANDARD.encode(svg.as_bytes());
        assert!(!encoded.is_empty());
    }

    #[test]
    fn cache_key_changes_for_same_second_edits_with_subsecond_mtime() {
        let path = Path::new("C:/images/photo.jpg");
        let key_a = build_cache_key(
            path,
            &SourceMetadata { size_bytes: 42, modified_epoch_nanos: 1_700_000_000_000_000_100 },
        );
        let key_b = build_cache_key(
            path,
            &SourceMetadata { size_bytes: 42, modified_epoch_nanos: 1_700_000_000_000_000_900 },
        );
        let preview_key_a = build_preview_cache_key(
            path,
            &SourceMetadata { size_bytes: 42, modified_epoch_nanos: 1_700_000_000_000_000_100 },
            2048,
            None,
        );
        let preview_key_b = build_preview_cache_key(
            path,
            &SourceMetadata { size_bytes: 42, modified_epoch_nanos: 1_700_000_000_000_000_900 },
            2048,
            None,
        );

        assert_ne!(key_a, key_b);
        assert_ne!(preview_key_a, preview_key_b);
    }

    #[test]
    fn test_dynamic_tile_source_cache_limit() {
        let _tile_cache_guard = lock_tile_source_cache_for_test();
        let default_limit = get_tile_source_cache_limit();
        set_tile_source_cache_limit(calculate_tile_cache_limit_for_performance_mode("fast"));
        assert_eq!(get_tile_source_cache_limit(), 256 * 1024 * 1024);
        assert_eq!(image_resource_policy::active_performance_mode(), "balanced");

        set_tile_source_cache_limit(calculate_tile_cache_limit_for_performance_mode("balanced"));
        assert_eq!(get_tile_source_cache_limit(), 128 * 1024 * 1024);
        assert_eq!(image_resource_policy::active_performance_mode(), "balanced");

        set_tile_source_cache_limit(calculate_tile_cache_limit_for_performance_mode("lowMemory"));
        assert_eq!(get_tile_source_cache_limit(), 64 * 1024 * 1024);
        assert_eq!(image_resource_policy::active_performance_mode(), "lowMemory");

        set_tile_source_cache_limit(default_limit);
    }

    #[test]
    fn test_trim_tile_source_cache_drops_cached_bytes() {
        let _tile_cache_guard = lock_tile_source_cache_for_test();
        let cache = JPEG_TILE_SOURCE_CACHE.get_or_init(|| Mutex::new(JpegSourceCache::default()));
        {
            let mut guard = cache.lock().unwrap_or_else(|error| error.into_inner());
            let epoch = guard.epoch;
            let bytes = Arc::new(vec![0u8; 4096]);
            guard.publish(epoch, "trim-test-key".to_string(), &bytes, 1024 * 1024).unwrap();
            assert!(guard.entry.is_some());
        }

        trim_tile_source_cache();

        let guard = cache.lock().unwrap_or_else(|error| error.into_inner());
        assert!(guard.entry.is_none());
    }

    #[test]
    fn test_set_tile_source_cache_limit_evicts_oversized_entry() {
        let _tile_cache_guard = lock_tile_source_cache_for_test();
        let default_limit = get_tile_source_cache_limit();
        let cache = JPEG_TILE_SOURCE_CACHE.get_or_init(|| Mutex::new(JpegSourceCache::default()));
        {
            let mut guard = cache.lock().unwrap_or_else(|error| error.into_inner());
            let epoch = guard.epoch;
            let bytes = Arc::new(vec![0u8; 8192]);
            guard.publish(epoch, "limit-evict-test-key".to_string(), &bytes, 64 * 1024).unwrap();
            assert!(guard.entry.is_some());
        }

        // Keeping the limit >= entry size preserves the cached entry.
        set_tile_source_cache_limit(8192);
        {
            let guard = cache.lock().unwrap_or_else(|error| error.into_inner());
            assert!(guard.entry.is_some());
        }

        // Lowering the limit below the cached entry size immediately evicts it.
        set_tile_source_cache_limit(4096);
        {
            let guard = cache.lock().unwrap_or_else(|error| error.into_inner());
            assert!(guard.entry.is_none());
        }

        set_tile_source_cache_limit(default_limit);
    }

    #[test]
    fn generate_jpeg_tile_supports_grayscale_jpeg_with_unaligned_crop() {
        let width = 64usize;
        let height = 48usize;
        let mut pixels = vec![0u8; width * height];
        for y in 0..height {
            for x in 0..width {
                // Left half dark gray (40), right half light gray (210)
                pixels[y * width + x] = if x < 32 { 40 } else { 210 };
            }
        }
        let jpeg = libjpeg_turbo_rs::compress(
            &pixels,
            width,
            height,
            libjpeg_turbo_rs::PixelFormat::Grayscale,
            98,
            Subsampling::S444,
        )
        .unwrap();

        // Non-MCU-aligned crop straddling the boundary at x=32
        let tile_bytes =
            generate_jpeg_tile(&jpeg, TileBounds { x: 20, y: 10, width: 24, height: 20 }).unwrap();
        let tile = image::load_from_memory(&tile_bytes).unwrap().into_rgb8();
        assert_eq!(tile.dimensions(), (24, 20));
        let left_px = tile.get_pixel(2, 10);
        let right_px = tile.get_pixel(20, 10);
        assert!(left_px[0].abs_diff(40) <= 6, "unexpected left gray pixel: {:?}", left_px);
        assert_eq!(left_px[0], left_px[1]);
        assert_eq!(left_px[1], left_px[2]);
        assert!(right_px[0].abs_diff(210) <= 6, "unexpected right gray pixel: {:?}", right_px);
        assert_eq!(right_px[0], right_px[1]);
        assert_eq!(right_px[1], right_px[2]);
    }

    #[test]
    fn generate_jpeg_tile_supports_cmyk_and_ycck_jpeg_without_rainbow_corruption() {
        // Complement-form CMYK: C=255 (no cyan), M=60, Y=40, K=200 =>
        // expected R = (255*200+127)/255 = 200, G = (60*200+127)/255 = 47, B = (40*200+127)/255 = 31
        let width = 64usize;
        let height = 48usize;
        let pixels = (0..(width * height)).flat_map(|_| [255u8, 60, 40, 200]).collect::<Vec<_>>();
        let cmyk_jpeg = libjpeg_turbo_rs::compress(
            &pixels,
            width,
            height,
            libjpeg_turbo_rs::PixelFormat::Cmyk,
            98,
            Subsampling::S444,
        )
        .unwrap();

        let tile_bytes =
            generate_jpeg_tile(&cmyk_jpeg, TileBounds { x: 12, y: 12, width: 28, height: 24 })
                .unwrap();
        let tile = image::load_from_memory(&tile_bytes).unwrap().into_rgb8();
        assert_eq!(tile.dimensions(), (28, 24));
        let px = tile.get_pixel(14, 12);
        assert!(
            px[0].abs_diff(200) <= 8 && px[1].abs_diff(47) <= 8 && px[2].abs_diff(31) <= 8,
            "CMYK tile color mismatch (expected ~[200, 47, 31], got {:?})",
            px
        );

        // Also verify genuine YCCK JPEG tile decodes cleanly and matches full decode color.
        let ycck_jpeg = test_ycck_jpeg();
        let full = image::load_from_memory(&ycck_jpeg).unwrap().into_rgb8();
        let tile_bytes = generate_jpeg_tile(
            &ycck_jpeg,
            TileBounds { x: 0, y: 0, width: full.width().min(16), height: full.height().min(16) },
        )
        .unwrap();
        let ycck_tile = image::load_from_memory(&tile_bytes).unwrap().into_rgb8();
        assert_eq!(ycck_tile.dimensions(), (full.width().min(16), full.height().min(16)));
        let expected_px = full.get_pixel(4, 4);
        let actual_px = ycck_tile.get_pixel(4, 4);
        assert!(
            actual_px[0].abs_diff(expected_px[0]) <= 12
                && actual_px[1].abs_diff(expected_px[1]) <= 12
                && actual_px[2].abs_diff(expected_px[2]) <= 12,
            "YCCK tile color mismatch: expected {:?}, got {:?}",
            expected_px,
            actual_px
        );
    }

    #[test]
    fn jpeg_tile_to_dynamic_image_rejects_mismatched_lengths_and_unsupported_formats() {
        assert!(jpeg_tile_to_dynamic_image(
            4,
            4,
            libjpeg_turbo_rs::PixelFormat::Rgb,
            vec![0; 4 * 4 * 4]
        )
        .is_err());
        assert!(jpeg_tile_to_dynamic_image(
            4,
            4,
            libjpeg_turbo_rs::PixelFormat::Grayscale,
            vec![0; 4 * 4 - 1]
        )
        .is_err());
        assert!(jpeg_tile_to_dynamic_image(
            4,
            4,
            libjpeg_turbo_rs::PixelFormat::Rgb565,
            vec![0; 4 * 4 * 2]
        )
        .is_err());
    }

    #[test]
    fn cleanup_reaps_old_orphan_tmp_files_and_preserves_fresh_and_unrelated_files() {
        let dir = tempdir().unwrap();
        let cache_dir = dir.path().join("thumbs");
        fs::create_dir_all(&cache_dir).unwrap();

        let old_tmp = cache_dir.join(format!("{}.0.tmp", cache_file_name_for_index(1, "jpg")));
        let fresh_tmp = cache_dir.join(format!("{}.1.tmp", cache_file_name_for_index(2, "jpg")));
        let unrelated_tmp = cache_dir.join("user-notes.tmp");
        let valid_entry = cache_dir.join(cache_file_name_for_index(3, "jpg"));

        fs::write(&old_tmp, b"orphan").unwrap();
        fs::write(&fresh_tmp, b"in-flight").unwrap();
        fs::write(&unrelated_tmp, b"keep-me").unwrap();
        fs::write(&valid_entry, b"valid").unwrap();

        let stale_time = SystemTime::now() - Duration::from_secs(30 * 60);
        fs::OpenOptions::new()
            .write(true)
            .open(&old_tmp)
            .unwrap()
            .set_times(fs::FileTimes::new().set_modified(stale_time).set_accessed(stale_time))
            .unwrap();
        fs::OpenOptions::new()
            .write(true)
            .open(&unrelated_tmp)
            .unwrap()
            .set_times(fs::FileTimes::new().set_modified(stale_time).set_accessed(stale_time))
            .unwrap();

        let retained = cleanup_cache_best_effort(&cache_dir).unwrap();
        assert_eq!(retained, (1, 5));
        assert!(!old_tmp.exists(), "aged orphaned .tmp file should be reaped");
        assert!(fresh_tmp.exists(), "fresh in-flight .tmp file must be preserved");
        assert!(unrelated_tmp.exists(), "unrelated .tmp file must be preserved");
        assert!(valid_entry.exists(), "valid cache entry must remain");
    }

    #[test]
    fn cleanup_lru_preserves_recently_hit_entry_over_older_idle_entries() {
        let dir = tempdir().unwrap();
        let cache_dir = dir.path().join("thumbs");
        fs::create_dir_all(&cache_dir).unwrap();

        let source_a = dir.path().join("a.jpg");
        image::RgbImage::from_pixel(64, 64, image::Rgb([10, 20, 30])).save(&source_a).unwrap();
        let meta_a = resolve_source_metadata(&source_a, None, None).unwrap();
        let asset_a = get_or_create_thumbnail(&source_a, &meta_a, &cache_dir).unwrap();
        let path_a = PathBuf::from(&asset_a.file_path);

        let path_b = cache_dir.join(cache_file_name_for_index(10, "jpg"));
        let path_c = cache_dir.join(cache_file_name_for_index(11, "jpg"));
        fs::write(&path_b, vec![1u8; 4096]).unwrap();
        fs::write(&path_c, vec![2u8; 4096]).unwrap();

        // Make A oldest initially (2 hours ago), B 1 hour ago, C 30 minutes ago.
        let now = SystemTime::now();
        for (path, mins_ago) in [(&path_a, 120u64), (&path_b, 60), (&path_c, 30)] {
            let ts = now - Duration::from_secs(mins_ago * 60);
            fs::OpenOptions::new()
                .write(true)
                .open(path)
                .unwrap()
                .set_times(fs::FileTimes::new().set_modified(ts).set_accessed(ts))
                .unwrap();
        }

        // Hitting A in cache refreshes its activity timestamp because it is older than
        // CACHE_HIT_TOUCH_INTERVAL (5 min).
        let hit_a = get_or_create_thumbnail(&source_a, &meta_a, &cache_dir).unwrap();
        assert_eq!(hit_a.file_path, asset_a.file_path);

        // Enforce a 2-entry cap so 1 entry must be evicted: B (oldest idle) is evicted while
        // A (recently hit) and C survive.
        let retained = cleanup_cache_best_effort_with_limits(
            &cache_dir,
            2,
            1024 * 1024,
            ORPHAN_TEMP_FILE_MAX_AGE,
        )
        .unwrap();
        assert_eq!(retained.0, 1);
        assert!(path_a.exists(), "recently hit entry A should survive LRU eviction");
        assert!(!path_b.exists(), "oldest idle entry B should be evicted first");
    }

    #[cfg(windows)]
    #[test]
    fn cleanup_skips_unremovable_entry_and_still_evicts_remaining_stale_entries() {
        use std::os::windows::fs::OpenOptionsExt;

        let dir = tempdir().unwrap();
        let cache_dir = dir.path().join("thumbs");
        fs::create_dir_all(&cache_dir).unwrap();

        let locked_path = cache_dir.join(cache_file_name_for_index(1, "jpg"));
        let stale_path = cache_dir.join(cache_file_name_for_index(2, "jpg"));
        let newest_path = cache_dir.join(cache_file_name_for_index(3, "jpg"));

        fs::write(&locked_path, vec![0u8; 4096]).unwrap();
        fs::write(&stale_path, vec![1u8; 4096]).unwrap();
        fs::write(&newest_path, vec![2u8; 4096]).unwrap();

        let now = SystemTime::now();
        for (path, secs_ago) in [(&locked_path, 3600u64), (&stale_path, 1800), (&newest_path, 60)] {
            let ts = now - Duration::from_secs(secs_ago);
            fs::OpenOptions::new()
                .write(true)
                .open(path)
                .unwrap()
                .set_times(fs::FileTimes::new().set_modified(ts).set_accessed(ts))
                .unwrap();
        }

        // Hold an open handle with FILE_SHARE_READ (no delete share) so removing locked_path fails.
        let _lock_handle =
            fs::OpenOptions::new().read(true).share_mode(1).open(&locked_path).unwrap();

        let retained = cleanup_cache_best_effort_with_limits(
            &cache_dir,
            2,
            1024 * 1024,
            ORPHAN_TEMP_FILE_MAX_AGE,
        )
        .unwrap();
        assert!(locked_path.exists(), "locked entry remains on disk");
        assert!(!stale_path.exists(), "remaining stale entry must still be evicted");
        assert_eq!(retained.0, 1);
    }

    #[test]
    fn thumbnail_and_preview_cache_hits_do_not_open_source_file() {
        let dir = tempdir().unwrap();
        let source = dir.path().join("photo.jpg");
        image::RgbImage::from_pixel(320, 240, image::Rgb([50, 100, 150])).save(&source).unwrap();
        let metadata = resolve_source_metadata(&source, None, None).unwrap();
        let thumb_root = dir.path().join("thumbs");
        let preview_root = dir.path().join("previews");

        // Warm caches (miss).
        let _ = get_or_create_thumbnail(&source, &metadata, &thumb_root).unwrap();
        let _ = get_or_create_preview(&source, &metadata, &preview_root, 200, None).unwrap();

        // Subsequent cache hits must not call ImageSource::open at all.
        let opens_before = image_resource_policy::SOURCE_OPENS.with(|c| c.get());
        let _ = get_or_create_thumbnail(&source, &metadata, &thumb_root).unwrap();
        let _ = get_or_create_preview(&source, &metadata, &preview_root, 200, None).unwrap();
        let opens_after = image_resource_policy::SOURCE_OPENS.with(|c| c.get());
        assert_eq!(opens_after, opens_before, "cache hits must not open the source file");
    }

    #[test]
    fn non_reduced_jpeg_decode_reads_file_from_disk_once() {
        let dir = tempdir().unwrap();
        let source = dir.path().join("small.jpg");
        image::RgbImage::from_pixel(128, 96, image::Rgb([70, 110, 150])).save(&source).unwrap();

        let opens_before = image_resource_policy::SOURCE_OPENS.with(|c| c.get());
        let reads_before = image_resource_policy::SOURCE_RESERVATIONS.with(|c| c.get());
        let decoded = decode_image_with_orientation_with_preview_limit(
            &source,
            OperationClass::Preview,
            Some(512),
        )
        .unwrap();
        assert_eq!(decoded.dimensions(), (128, 96));
        assert_eq!(
            image_resource_policy::SOURCE_OPENS.with(|c| c.get()) - opens_before,
            1,
            "non-reduced JPEG preview should open source only once"
        );
        assert_eq!(
            image_resource_policy::SOURCE_RESERVATIONS.with(|c| c.get()) - reads_before,
            1,
            "non-reduced JPEG preview should read source bytes only once"
        );
    }

    #[test]
    fn concurrent_tile_source_loads_coalesce_into_single_disk_read() {
        let _tile_cache_guard = lock_tile_source_cache_for_test();
        trim_tile_source_cache();

        let dir = tempdir().unwrap();
        let source = dir.path().join("coalesce.jpg");
        image::RgbImage::from_pixel(256, 256, image::Rgb([30, 90, 180])).save(&source).unwrap();
        let metadata = resolve_source_metadata(&source, None, None).unwrap();
        let tile_root = dir.path().join("tiles");
        fs::create_dir_all(&tile_root).unwrap();

        let thread_count = 6;
        let barrier = Arc::new(std::sync::Barrier::new(thread_count));
        let total_opens = Arc::new(AtomicUsize::new(0));
        let mut handles = Vec::new();
        for _ in 0..thread_count {
            let barrier = Arc::clone(&barrier);
            let total_opens = Arc::clone(&total_opens);
            let source = source.clone();
            let metadata = metadata.clone();
            let tile_root = tile_root.clone();
            handles.push(std::thread::spawn(move || {
                let generation =
                    CacheGeneration::for_source(&tile_root, &source, &metadata).unwrap();
                let before = image_resource_policy::SOURCE_OPENS.with(|c| c.get());
                barrier.wait();
                let bytes = get_cached_jpeg_tile_source(&generation, &source, &metadata).unwrap();
                let after = image_resource_policy::SOURCE_OPENS.with(|c| c.get());
                total_opens.fetch_add(after - before, Ordering::Relaxed);
                bytes
            }));
        }

        let results: Vec<Arc<Vec<u8>>> =
            handles.into_iter().map(|handle| handle.join().unwrap()).collect();
        for bytes in &results[1..] {
            assert!(Arc::ptr_eq(&results[0], bytes), "coalesced waiters should share the same Arc");
        }
        assert_eq!(
            total_opens.load(Ordering::Relaxed),
            1,
            "concurrent tile source loads must coalesce to a single file open"
        );
    }

    #[test]
    fn clearing_unrelated_tile_root_does_not_invalidate_other_roots_tile_load() {
        let _tile_cache_guard = lock_tile_source_cache_for_test();
        let dir_a = tempdir().unwrap();
        let dir_b = tempdir().unwrap();
        let root_a = dir_a.path().join("tiles");
        let root_b = dir_b.path().join("tiles");
        fs::create_dir_all(&root_a).unwrap();
        fs::create_dir_all(&root_b).unwrap();

        let key_a = cache_root_key(&root_a);
        let key_b = cache_root_key(&root_b);
        let mut cache = JpegSourceCache::default();
        let epoch = cache.epoch;
        let root_epoch_a = cache.root_epoch(&key_a);

        // Clearing an unrelated tile root B must NOT invalidate root A's in-flight publish.
        cache.invalidate_root(&key_b);
        assert!(cache
            .publish_for_root(
                epoch,
                Some(&key_a),
                root_epoch_a,
                "a-key".to_string(),
                &Arc::new(vec![1, 2, 3]),
                1024,
            )
            .is_ok());

        // Clearing root A itself MUST reject a stale publish for root A.
        cache.invalidate_root(&key_a);
        assert!(cache
            .publish_for_root(
                epoch,
                Some(&key_a),
                root_epoch_a,
                "a-stale".to_string(),
                &Arc::new(vec![4, 5, 6]),
                1024,
            )
            .is_err());

        // Distinct cache roots use distinct in-flight keys even when their epochs and source_key match.
        let in_flight_key_a: InFlightTileKey = (epoch, key_a, 0, "same-source".to_string());
        let in_flight_key_b: InFlightTileKey = (epoch, key_b, 0, "same-source".to_string());
        assert_ne!(in_flight_key_a, in_flight_key_b);
        let slot_a: InFlightTileSlot = Arc::new((Mutex::new(None), Condvar::new()));
        let slot_b: InFlightTileSlot = Arc::new((Mutex::new(None), Condvar::new()));
        cache.in_flight.insert(in_flight_key_a.clone(), Arc::clone(&slot_a));
        cache.in_flight.insert(in_flight_key_b.clone(), Arc::clone(&slot_b));
        assert_eq!(cache.in_flight.len(), 2);
        assert!(!Arc::ptr_eq(
            &cache.in_flight[&in_flight_key_a],
            &cache.in_flight[&in_flight_key_b]
        ));
    }

    #[test]
    fn cached_asset_and_touch_reject_redirected_roots_and_symlinked_entries() {
        let dir = tempdir().unwrap();
        let cache_dir = dir.path().join("thumbs");
        let outside_dir = dir.path().join("outside");
        fs::create_dir_all(&cache_dir).unwrap();
        fs::create_dir_all(&outside_dir).unwrap();

        let outside_file = outside_dir.join("target.jpg");
        image::RgbImage::from_pixel(16, 16, image::Rgb([10, 20, 30])).save(&outside_file).unwrap();
        let old_time = SystemTime::now() - Duration::from_secs(3600);
        fs::OpenOptions::new()
            .write(true)
            .open(&outside_file)
            .unwrap()
            .set_times(fs::FileTimes::new().set_modified(old_time).set_accessed(old_time))
            .unwrap();
        let original_modified = fs::metadata(&outside_file).unwrap().modified().unwrap();

        // Direct traversal path outside cache_dir is unconditionally rejected on all platforms.
        assert!(validate_cached_file_in_root(&cache_dir, &outside_file).is_none());
        touch_cache_file_best_effort(&cache_dir, &outside_file, SystemTime::now());
        assert_eq!(fs::metadata(&outside_file).unwrap().modified().unwrap(), original_modified);

        // Symlinked cache entry inside cache_dir must neither be served nor touched.
        let hash = "a".repeat(64);
        let symlink_entry = cache_dir.join(format!("{hash}.jpg"));
        #[cfg(unix)]
        let file_link_ok = std::os::unix::fs::symlink(&outside_file, &symlink_entry).is_ok();
        #[cfg(windows)]
        let file_link_ok =
            std::os::windows::fs::symlink_file(&outside_file, &symlink_entry).is_ok();
        if file_link_ok {
            assert!(validate_cached_file_in_root(&cache_dir, &symlink_entry).is_none());
            assert!(cached_asset_from_disk(&cache_dir, &hash, &[GeneratedImageFormat::Jpeg], None)
                .is_none());
            touch_cache_file_best_effort(&cache_dir, &symlink_entry, SystemTime::now());
            assert_eq!(fs::metadata(&outside_file).unwrap().modified().unwrap(), original_modified);
        }

        // Symlinked cache root must never be served.
        let valid_in_outside = outside_dir.join(format!("{hash}.jpg"));
        image::RgbImage::from_pixel(16, 16, image::Rgb([30, 40, 50]))
            .save(&valid_in_outside)
            .unwrap();
        let symlink_root = dir.path().join("thumbs-link");
        #[cfg(unix)]
        let dir_link_ok = std::os::unix::fs::symlink(&outside_dir, &symlink_root).is_ok();
        #[cfg(windows)]
        let dir_link_ok = std::os::windows::fs::symlink_dir(&outside_dir, &symlink_root).is_ok();
        if dir_link_ok {
            assert!(cached_asset_from_disk(
                &symlink_root,
                &hash,
                &[GeneratedImageFormat::Jpeg],
                None
            )
            .is_none());
        }

        // Verify the wrapper helper writes and reuses cached PNG assets cleanly.
        let src_png = dir.path().join("wrapper-src.png");
        image::RgbImage::from_pixel(8, 8, image::Rgb([1, 2, 3])).save(&src_png).unwrap();
        let png_bytes = fs::read(&src_png).unwrap();
        let png_cache = dir.path().join("png-cache");
        let asset = get_or_create_cached_png_asset(&src_png, &png_cache, "wrap-k", || {
            Ok((png_bytes.clone(), Some((8, 8))))
        })
        .unwrap();
        assert!(Path::new(&asset.file_path).is_file());
    }
}
