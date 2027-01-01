//! Pure-Rust thumbnail sharpness (Laplacian variance) and perceptual dHash analysis.
use crate::image_resource_policy::{self, ImageSource, OperationClass, PolicyLimits};
use crate::native_codecs;
use crate::path_normalization::normalize_path_for_key;
use crate::thumbnails::{self, SourceMetadata};
use image::imageops::FilterType;
use image::metadata::Orientation;
use image::{DynamicImage, ImageDecoder, ImageReader};
use serde::Serialize;
use std::collections::HashMap;
use std::fs;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::time::UNIX_EPOCH;

pub(crate) const MAX_METRICS_BATCH_SIZE: usize = 64;
const ANALYSIS_THUMBNAIL_SIZE: u32 = 160;
const THUMBNAIL_CACHE_VERSION: &str = "thumb-v4";

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ThumbnailMetricsResult {
    pub path: String,
    pub sharpness_score: f32,
    pub dhash: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct ThumbnailMetricsFailure {
    pub path: String,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ThumbnailMetricsBatchReport {
    pub results: Vec<ThumbnailMetricsResult>,
    pub failures: Vec<ThumbnailMetricsFailure>,
}

/// Computes Laplacian variance over grayscale luminance, skipping a 1 px border.
/// Returns `0.0` for images smaller than 3x3.
pub fn compute_sharpness_score(image: &DynamicImage) -> f32 {
    let gray = image.to_luma8();
    let (width, height) = gray.dimensions();
    if width < 3 || height < 3 {
        return 0.0;
    }

    let raw = gray.as_raw();
    let stride = width as usize;
    let mut sum = 0.0_f64;
    let mut sum_sq = 0.0_f64;
    let mut count = 0u64;

    for y in 1..(height as usize - 1) {
        let row = y * stride;
        let prev_row = (y - 1) * stride;
        let next_row = (y + 1) * stride;
        for x in 1..(stride - 1) {
            let center = f64::from(raw[row + x]);
            let lap = f64::from(raw[row + x - 1])
                + f64::from(raw[row + x + 1])
                + f64::from(raw[prev_row + x])
                + f64::from(raw[next_row + x])
                - 4.0 * center;
            sum += lap;
            sum_sq += lap * lap;
            count += 1;
        }
    }

    if count == 0 {
        return 0.0;
    }
    let n = count as f64;
    let mean = sum / n;
    let variance = (sum_sq / n - mean * mean).max(0.0);
    variance as f32
}

/// Computes a 64-bit horizontal gradient perceptual hash (dHash) on a 9x8 grayscale downsample,
/// encoded as a 16-character lowercase hexadecimal string.
pub fn compute_dhash(image: &DynamicImage) -> String {
    let small = image.resize_exact(9, 8, FilterType::Triangle).to_luma8();
    let mut hash = 0u64;
    for y in 0..8u32 {
        for x in 0..8u32 {
            let left = small.get_pixel(x, y)[0];
            let right = small.get_pixel(x + 1, y)[0];
            if left > right {
                hash |= 1u64 << (y * 8 + x);
            }
        }
    }
    format!("{hash:016x}")
}

pub fn analyze_image(path: String, image: &DynamicImage) -> ThumbnailMetricsResult {
    ThumbnailMetricsResult {
        path,
        sharpness_score: compute_sharpness_score(image),
        dhash: compute_dhash(image),
    }
}

fn normalized_ext(path: &Path) -> Option<String> {
    path.extension().and_then(|ext| ext.to_str()).map(|ext| ext.to_ascii_lowercase())
}

fn is_jpeg_path(path: &Path) -> bool {
    matches!(normalized_ext(path).as_deref(), Some("jpg" | "jpeg"))
}

fn source_metadata_from_fs(meta: &fs::Metadata) -> SourceMetadata {
    let modified_epoch_nanos = meta
        .modified()
        .ok()
        .and_then(|m| m.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    SourceMetadata { size_bytes: meta.len(), modified_epoch_nanos }
}

/// Normalize a batch image path while canonicalizing each unique parent folder at most once
/// for ordinary direct-child files (falling back to `normalize_path_for_key` for symlinks,
/// reparse points, or potential Windows 8.3 short filenames).
fn normalized_path_for_batch(
    path: &Path,
    is_ordinary_file: bool,
    parent_cache: &mut HashMap<PathBuf, String>,
) -> String {
    if is_ordinary_file {
        if let (Some(parent), Some(file_name)) = (path.parent(), path.file_name()) {
            let file_name_str = file_name.to_string_lossy();
            let may_be_windows_short_name = cfg!(windows) && file_name_str.contains('~');
            if !may_be_windows_short_name && !file_name_str.is_empty() {
                let parent_key = parent_cache
                    .entry(parent.to_path_buf())
                    .or_insert_with(|| normalize_path_for_key(parent));
                let normalized_child = file_name_str.replace('\\', "/");
                let child =
                    if cfg!(windows) { normalized_child.to_lowercase() } else { normalized_child };
                return if parent_key.ends_with('/') {
                    format!("{parent_key}{child}")
                } else {
                    format!("{parent_key}/{child}")
                };
            }
        }
    }
    normalize_path_for_key(path)
}

fn build_batch_thumbnail_cache_key(
    path: &Path,
    metadata: &SourceMetadata,
    is_ordinary_file: bool,
    parent_cache: &mut HashMap<PathBuf, String>,
) -> String {
    let normalized = normalized_path_for_batch(path, is_ordinary_file, parent_cache);
    let mut parts = vec![
        THUMBNAIL_CACHE_VERSION.to_string(),
        normalized,
        metadata.modified_epoch_nanos.to_string(),
        metadata.size_bytes.to_string(),
    ];
    if crate::raw_preview::is_raf(path) {
        parts.push("raf-embedded-v1".into());
    } else if crate::raw_preview::is_bounded_raw(path) {
        parts.push("nef-tiff-embedded-v1".into());
    }
    parts.join("|")
}

fn policy_limits_for_thumbnail() -> image::Limits {
    let policy = PolicyLimits::for_active_operation(OperationClass::Thumbnail);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(policy.max_dimension);
    limits.max_image_height = Some(policy.max_dimension);
    limits.max_alloc = Some(policy.max_working_bytes);
    limits
}

fn decode_jpeg_bytes_bounded(
    bytes: &[u8],
    container_orientation: Option<Orientation>,
) -> Result<DynamicImage, String> {
    crate::media_executor::checkpoint()?;
    let encoded_len = bytes.len() as u64;
    image_resource_policy::validate_decoder_input_reservation(
        encoded_len,
        OperationClass::Thumbnail,
    )
    .map_err(|error| {
        image_resource_policy::record_rejection(OperationClass::Thumbnail);
        error.to_string()
    })?;

    if let Some(reduced) = try_decode_reduced_jpeg_bytes(bytes, container_orientation)? {
        return Ok(reduced);
    }

    let mut reader = ImageReader::with_format(Cursor::new(bytes), image::ImageFormat::Jpeg);
    reader.limits(policy_limits_for_thumbnail());
    let mut decoder =
        reader.into_decoder().map_err(|error| format!("Failed to decode JPEG: {error}"))?;
    let (width, height) = decoder.dimensions();
    let decoder_bytes = decoder.total_bytes();
    image_resource_policy::validate_decoder_memory_with_source(
        width,
        height,
        decoder_bytes,
        encoded_len,
        OperationClass::Thumbnail,
    )
    .map_err(|error| {
        image_resource_policy::record_rejection(OperationClass::Thumbnail);
        error.to_string()
    })?;
    let orientation = container_orientation.unwrap_or(
        decoder.orientation().map_err(|error| format!("Failed to read orientation: {error}"))?,
    );
    crate::media_executor::checkpoint()?;
    let mut image = DynamicImage::from_decoder(decoder)
        .map_err(|error| format!("Failed to decode JPEG pixels: {error}"))?;
    image.apply_orientation(orientation);
    Ok(image)
}

fn select_jpeg_scale_factor(width: u32, height: u32, target_max: u32) -> Option<u32> {
    let source_max = u64::from(width.max(height));
    let requested = u64::from(target_max.max(1));
    for factor in [8u64, 4, 2] {
        if source_max.div_ceil(factor) >= requested {
            return Some(factor as u32);
        }
    }
    None
}

fn try_decode_reduced_jpeg_bytes(
    bytes: &[u8],
    container_orientation: Option<Orientation>,
) -> Result<Option<DynamicImage>, String> {
    let mut reader = ImageReader::with_format(Cursor::new(bytes), image::ImageFormat::Jpeg);
    reader.limits(policy_limits_for_thumbnail());
    let Ok(mut meta_decoder) = reader.into_decoder() else {
        return Ok(None);
    };
    let (ori_width, ori_height) = meta_decoder.dimensions();
    let Ok(exif_orientation) = meta_decoder.orientation() else {
        return Ok(None);
    };
    let orientation = container_orientation.unwrap_or(exif_orientation);
    image_resource_policy::validate_dimensions(
        ori_width,
        ori_height,
        &PolicyLimits::for_active_operation(OperationClass::Thumbnail),
    )
    .map_err(|error| {
        image_resource_policy::record_rejection(OperationClass::Thumbnail);
        error.to_string()
    })?;

    let Ok(mut decoder) = libjpeg_turbo_rs::Decoder::new(bytes) else {
        return Ok(None);
    };
    let header = decoder.header();
    let source_width = u32::from(header.width);
    let source_height = u32::from(header.height);
    if source_width != ori_width
        || source_height != ori_height
        || header.is_progressive
        || header.is_lossless
        || header.precision != 8
    {
        return Ok(None);
    }

    let Some(factor) =
        select_jpeg_scale_factor(source_width, source_height, ANALYSIS_THUMBNAIL_SIZE)
    else {
        return Ok(None);
    };

    let (pixel_format, bytes_per_pixel) = match decoder.jpeg_color_space() {
        libjpeg_turbo_rs::ColorSpace::Grayscale => (libjpeg_turbo_rs::PixelFormat::Grayscale, 1),
        libjpeg_turbo_rs::ColorSpace::Rgb | libjpeg_turbo_rs::ColorSpace::YCbCr => {
            (libjpeg_turbo_rs::PixelFormat::Rgb, 3)
        }
        _ => return Ok(None),
    };
    let decoded_width = source_width.div_ceil(factor);
    let decoded_height = source_height.div_ceil(factor);
    let component_sampling: Vec<image_resource_policy::JpegComponentSampling> = header
        .components
        .iter()
        .map(|component| image_resource_policy::JpegComponentSampling {
            horizontal: component.horizontal_sampling,
            vertical: component.vertical_sampling,
        })
        .collect();
    image_resource_policy::validate_scaled_decoder_memory(
        (source_width, source_height),
        (decoded_width, decoded_height),
        bytes.len() as u64,
        bytes_per_pixel,
        factor,
        &component_sampling,
        OperationClass::Thumbnail,
    )
    .map_err(|error| {
        image_resource_policy::record_rejection(OperationClass::Thumbnail);
        error.to_string()
    })?;

    let Ok(scale) = libjpeg_turbo_rs::ScalingFactor::try_new(1, factor) else {
        return Ok(None);
    };
    decoder.set_scale(scale);
    decoder.set_output_format(pixel_format);
    crate::media_executor::checkpoint()?;
    let Ok(decoded) = decoder.decode_image() else {
        return Ok(None);
    };
    let Ok(w) = u32::try_from(decoded.width) else {
        return Ok(None);
    };
    let Ok(h) = u32::try_from(decoded.height) else {
        return Ok(None);
    };
    let image = match decoded.pixel_format {
        libjpeg_turbo_rs::PixelFormat::Grayscale => {
            image::GrayImage::from_raw(w, h, decoded.data).map(DynamicImage::ImageLuma8)
        }
        libjpeg_turbo_rs::PixelFormat::Rgb => {
            image::RgbImage::from_raw(w, h, decoded.data).map(DynamicImage::ImageRgb8)
        }
        _ => None,
    };
    let Some(mut image) = image else {
        return Ok(None);
    };
    image.apply_orientation(orientation);
    Ok(Some(image))
}

fn decode_cached_thumbnail_file(cached_jpg: &Path) -> Result<DynamicImage, String> {
    crate::media_executor::checkpoint()?;
    let source = ImageSource::open(cached_jpg, OperationClass::Thumbnail).map_err(|error| {
        image_resource_policy::record_rejection(OperationClass::Thumbnail);
        error.to_string()
    })?;
    let mut decoder = image_resource_policy::decoder_for_source(&source, OperationClass::Thumbnail)
        .map_err(|error| format!("Failed to decode cached thumbnail: {error}"))?;
    let (width, height) = decoder.dimensions();
    let decoder_bytes = decoder.total_bytes();
    image_resource_policy::validate_decoder_memory_with_source(
        width,
        height,
        decoder_bytes,
        source.encoded_len(),
        OperationClass::Thumbnail,
    )
    .map_err(|error| {
        image_resource_policy::record_rejection(OperationClass::Thumbnail);
        error.to_string()
    })?;
    let orientation = decoder
        .orientation()
        .map_err(|error| format!("Failed to read cached thumbnail orientation: {error}"))?;
    let mut image = DynamicImage::from_decoder(decoder)
        .map_err(|error| format!("Failed to decode cached thumbnail pixels: {error}"))?;
    image.apply_orientation(orientation);
    Ok(image)
}

/// Decodes a bounded thumbnail directly in memory without writing a thumbnail to disk and
/// re-decoding it. Returns `Ok(None)` for intentionally non-raster formats (e.g., SVG).
fn decode_in_memory_thumbnail(path: &Path) -> Result<Option<DynamicImage>, String> {
    crate::media_executor::checkpoint()?;
    if normalized_ext(path).as_deref() == Some("svg") {
        return Ok(None);
    }

    if native_codecs::should_prefer_native_thumbnail(path) {
        match native_codecs::generate_thumbnail_jpeg(path, ANALYSIS_THUMBNAIL_SIZE) {
            Ok(jpeg_bytes) => {
                let image = decode_jpeg_bytes_bounded(&jpeg_bytes, None)?;
                return Ok(Some(image));
            }
            Err(native_codecs::NativeError::Policy(error)) => {
                image_resource_policy::record_rejection(OperationClass::Thumbnail);
                return Err(error.to_string());
            }
            Err(error) => {
                crate::logging::warn!(
                    "image_analysis",
                    "Windows native thumbnail decode failed for '{}': {}. Falling back to Rust decode.",
                    crate::logging::redact_path(path),
                    error
                );
            }
        }
    }

    if crate::raw_preview::is_bounded_raw(path) {
        let (bytes, container_orientation) =
            crate::raw_preview::embedded_preview(path, OperationClass::Thumbnail)?;
        let decoded = decode_jpeg_bytes_bounded(&bytes, container_orientation)?;
        return Ok(Some(decoded.thumbnail(ANALYSIS_THUMBNAIL_SIZE, ANALYSIS_THUMBNAIL_SIZE)));
    }

    let source = ImageSource::open(path, OperationClass::Thumbnail).map_err(|error| {
        image_resource_policy::record_rejection(OperationClass::Thumbnail);
        error.to_string()
    })?;

    if is_jpeg_path(path) {
        let bytes = source.read_bytes().map_err(|error| {
            image_resource_policy::record_rejection(OperationClass::Thumbnail);
            error.to_string()
        })?;
        drop(source);
        let decoded = decode_jpeg_bytes_bounded(&bytes, None)?;
        return Ok(Some(decoded.thumbnail(ANALYSIS_THUMBNAIL_SIZE, ANALYSIS_THUMBNAIL_SIZE)));
    }

    let mut decoder = image_resource_policy::decoder_for_source(&source, OperationClass::Thumbnail)
        .map_err(|error| format!("Failed to open image decoder: {error}"))?;
    let (width, height) = decoder.dimensions();
    let decoder_bytes = decoder.total_bytes();
    image_resource_policy::validate_decoder_memory_with_source(
        width,
        height,
        decoder_bytes,
        source.encoded_len(),
        OperationClass::Thumbnail,
    )
    .map_err(|error| {
        image_resource_policy::record_rejection(OperationClass::Thumbnail);
        error.to_string()
    })?;
    let orientation = decoder
        .orientation()
        .map_err(|error| format!("Failed to read image orientation: {error}"))?;
    crate::media_executor::checkpoint()?;
    let mut decoded = DynamicImage::from_decoder(decoder)
        .map_err(|error| format!("Failed to decode image pixels: {error}"))?;
    decoded.apply_orientation(orientation);
    Ok(Some(decoded.thumbnail(ANALYSIS_THUMBNAIL_SIZE, ANALYSIS_THUMBNAIL_SIZE)))
}

fn load_thumbnail_for_analysis(
    path: &Path,
    thumbnail_cache_dir: &Path,
    parent_cache: &mut HashMap<PathBuf, String>,
) -> Result<Option<DynamicImage>, String> {
    crate::media_executor::checkpoint()?;
    if normalized_ext(path).as_deref() == Some("svg") {
        return Ok(None);
    }

    let symlink_meta = fs::symlink_metadata(path)
        .map_err(|error| format!("Failed to stat source image: {error}"))?;
    let is_ordinary_file =
        crate::authority::ordinary_entry(&symlink_meta) && symlink_meta.is_file();
    let metadata = if is_ordinary_file {
        source_metadata_from_fs(&symlink_meta)
    } else {
        thumbnails::resolve_source_metadata(path, None, None)?
    };

    let cache_key =
        build_batch_thumbnail_cache_key(path, &metadata, is_ordinary_file, parent_cache);
    let cache_hash = thumbnails::hash_cache_key(&cache_key);

    // Fast path: reuse an already-cached JPEG thumbnail directly without opening the source image,
    // strictly validating containment inside a non-redirected thumbnail cache root.
    let cached_jpg = thumbnail_cache_dir.join(format!("{cache_hash}.jpg"));
    let cached_svg = thumbnail_cache_dir.join(format!("{cache_hash}.svg"));
    if thumbnails::validate_cached_file_in_root(thumbnail_cache_dir, &cached_jpg).is_some() {
        match decode_cached_thumbnail_file(&cached_jpg) {
            Ok(image) => return Ok(Some(image)),
            Err(error) if error == "Media request canceled" => return Err(error),
            Err(error) => {
                crate::logging::warn!(
                    "image_analysis",
                    "Cached thumbnail decode failed for '{}': {}. Falling back to in-memory decode.",
                    crate::logging::redact_path(path),
                    error
                );
            }
        }
    } else if thumbnails::validate_cached_file_in_root(thumbnail_cache_dir, &cached_svg).is_some() {
        // Known non-raster placeholder thumbnail.
        return Ok(None);
    }

    // Cache miss: decode a bounded thumbnail directly in memory (no disk write + re-decode).
    decode_in_memory_thumbnail(path)
}

/// Computes sharpness and dHash for up to `MAX_METRICS_BATCH_SIZE` paths, returning both
/// successful metrics and structured per-item failure diagnostics while logging failures.
pub(crate) fn compute_thumbnail_metrics_batch_with_report(
    paths: Vec<PathBuf>,
    thumbnail_cache_dir: &Path,
) -> Result<ThumbnailMetricsBatchReport, String> {
    let mut results = Vec::new();
    let mut failures = Vec::new();
    let mut parent_cache = HashMap::new();

    for path in paths.into_iter().take(MAX_METRICS_BATCH_SIZE) {
        crate::media_executor::checkpoint()?;
        match load_thumbnail_for_analysis(&path, thumbnail_cache_dir, &mut parent_cache) {
            Ok(Some(thumb_image)) => {
                results.push(analyze_image(path.to_string_lossy().into_owned(), &thumb_image));
            }
            Ok(None) => {}
            Err(error) if error == "Media request canceled" => return Err(error),
            Err(reason) => {
                let failure =
                    ThumbnailMetricsFailure { path: path.to_string_lossy().into_owned(), reason };
                crate::logging::warn!(
                    "image_analysis",
                    "Skipping thumbnail metrics for '{}': {}",
                    crate::logging::redact_path(Path::new(&failure.path)),
                    failure.reason
                );
                failures.push(failure);
            }
        }
    }

    Ok(ThumbnailMetricsBatchReport { results, failures })
}

/// Computes sharpness and dHash for up to `MAX_METRICS_BATCH_SIZE` paths using cached thumbnails
/// directly or bounded in-memory thumbnail decoding on cache miss. Non-raster placeholder SVGs
/// are skipped, and per-item decode/stat failures are logged cleanly without aborting the batch.
pub(crate) fn compute_thumbnail_metrics_batch(
    paths: Vec<PathBuf>,
    thumbnail_cache_dir: &Path,
) -> Result<Vec<ThumbnailMetricsResult>, String> {
    let report = compute_thumbnail_metrics_batch_with_report(paths, thumbnail_cache_dir)?;
    if !report.failures.is_empty() {
        crate::logging::warn!(
            "image_analysis",
            "Thumbnail metrics batch completed with {} succeeded and {} skipped due to errors.",
            report.results.len(),
            report.failures.len()
        );
    }
    Ok(report.results)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media_executor::{MediaExecutor, MediaRequest, Priority};
    use image::{GrayImage, Luma, Rgb, RgbImage};

    #[test]
    fn sharpness_is_zero_for_tiny_and_flat_images_and_high_for_edges() {
        let tiny = DynamicImage::ImageLuma8(GrayImage::from_pixel(2, 2, Luma([128])));
        assert_eq!(compute_sharpness_score(&tiny), 0.0);

        let flat = DynamicImage::ImageLuma8(GrayImage::from_pixel(32, 32, Luma([100])));
        assert_eq!(compute_sharpness_score(&flat), 0.0);

        let mut checkerboard = GrayImage::new(32, 32);
        for y in 0..32 {
            for x in 0..32 {
                let value = if (x + y) % 2 == 0 { 255 } else { 0 };
                checkerboard.put_pixel(x, y, Luma([value]));
            }
        }
        let sharp = compute_sharpness_score(&DynamicImage::ImageLuma8(checkerboard));
        assert!(sharp > 10_000.0, "expected high Laplacian variance, got {sharp}");
    }

    #[test]
    fn dhash_is_16_char_hex_and_distinguishes_opposite_gradients() {
        let mut left_bright = GrayImage::new(36, 32);
        let mut right_bright = GrayImage::new(36, 32);
        for y in 0..32 {
            for x in 0..36 {
                let v = ((x * 255) / 35) as u8;
                left_bright.put_pixel(x, y, Luma([255 - v]));
                right_bright.put_pixel(x, y, Luma([v]));
            }
        }
        let h_left = compute_dhash(&DynamicImage::ImageLuma8(left_bright));
        let h_right = compute_dhash(&DynamicImage::ImageLuma8(right_bright));

        assert_eq!(h_left.len(), 16);
        assert_eq!(h_right.len(), 16);
        assert_eq!(h_left, "ffffffffffffffff");
        assert_eq!(h_right, "0000000000000000");
    }

    #[test]
    fn batch_metrics_reads_cached_thumbnails_and_respects_batch_cap() {
        let dir = tempfile::tempdir().unwrap();
        let cache_dir = dir.path().join("thumbs");
        let img_path = dir.path().join("shot.png");
        let mut rgb = RgbImage::new(64, 64);
        for y in 0..64 {
            for x in 0..64 {
                rgb.put_pixel(x, y, Rgb([(x * 4) as u8, (y * 4) as u8, 128]));
            }
        }
        rgb.save(&img_path).unwrap();

        let results = compute_thumbnail_metrics_batch(vec![img_path.clone()], &cache_dir).unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].path, img_path.to_string_lossy());
        assert_eq!(results[0].dhash.len(), 16);
        assert!(results[0].sharpness_score >= 0.0);

        // Passing more than MAX_METRICS_BATCH_SIZE paths caps output at MAX_METRICS_BATCH_SIZE.
        let many = vec![img_path; MAX_METRICS_BATCH_SIZE + 5];
        let capped = compute_thumbnail_metrics_batch(many, &cache_dir).unwrap();
        assert_eq!(capped.len(), MAX_METRICS_BATCH_SIZE);
    }

    #[test]
    fn batch_metrics_cache_miss_computes_in_memory_without_disk_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let cache_dir = dir.path().join("empty-thumbs");
        let img_path = dir.path().join("photo.jpg");
        let mut rgb = RgbImage::new(400, 300);
        for y in 0..300 {
            for x in 0..400 {
                let v = ((x * 255) / 399) as u8;
                rgb.put_pixel(x, y, Rgb([255 - v, v, 128]));
            }
        }
        rgb.save(&img_path).unwrap();

        let results = compute_thumbnail_metrics_batch(vec![img_path.clone()], &cache_dir).unwrap();
        assert_eq!(results.len(), 1);
        assert_eq!(results[0].dhash.len(), 16);
        // No thumbnail file was written to disk just to be immediately re-decoded.
        assert!(!cache_dir.exists());
    }

    #[test]
    fn batch_metrics_cache_key_matches_thumbnails_and_reuses_cached_jpg_directly() {
        let dir = tempfile::tempdir().unwrap();
        let cache_dir = dir.path().join("thumbs");
        fs::create_dir_all(&cache_dir).unwrap();

        // Source image is a corrupt PNG file with valid filesystem metadata so we can verify
        // the cache hit reads ONLY the cached thumbnail JPEG and never decodes the source.
        let img_path = dir.path().join("cached_photo.png");
        fs::write(&img_path, b"not-a-valid-png-payload").unwrap();

        let meta = thumbnails::resolve_source_metadata(&img_path, None, None).unwrap();
        let expected_key = thumbnails::build_cache_key(&img_path, &meta);
        let mut parent_cache = HashMap::new();
        let fast_key = build_batch_thumbnail_cache_key(&img_path, &meta, true, &mut parent_cache);
        assert_eq!(fast_key, expected_key);

        let hash = thumbnails::hash_cache_key(&expected_key);
        let cached_jpg = cache_dir.join(format!("{hash}.jpg"));
        let mut gradient = RgbImage::new(64, 64);
        for y in 0..64 {
            for x in 0..64 {
                let v = ((x * 255) / 63) as u8;
                gradient.put_pixel(x, y, Rgb([255 - v, 255 - v, 255 - v]));
            }
        }
        gradient.save(&cached_jpg).unwrap();

        let report =
            compute_thumbnail_metrics_batch_with_report(vec![img_path.clone()], &cache_dir)
                .unwrap();
        assert!(report.failures.is_empty());
        assert_eq!(report.results.len(), 1);
        assert_eq!(report.results[0].dhash, "ffffffffffffffff");
    }

    #[test]
    fn batch_metrics_logs_and_reports_per_item_errors_without_aborting_valid_items() {
        let dir = tempfile::tempdir().unwrap();
        let log_dir = dir.path().join("logs");
        let _log_guard = crate::logging::install_test_logger(&log_dir, crate::logging::Level::Warn);
        let cache_dir = dir.path().join("thumbs");

        let valid_path = dir.path().join("valid.png");
        RgbImage::from_pixel(32, 32, Rgb([10, 120, 220])).save(&valid_path).unwrap();

        let corrupt_path = dir.path().join("corrupt.png");
        fs::write(&corrupt_path, b"corrupt-bytes").unwrap();

        let missing_path = dir.path().join("missing.jpg");

        let svg_path = dir.path().join("vector.svg");
        fs::write(&svg_path, b"<svg xmlns='http://www.w3.org/2000/svg'/>").unwrap();

        let report = compute_thumbnail_metrics_batch_with_report(
            vec![valid_path.clone(), corrupt_path.clone(), missing_path.clone(), svg_path],
            &cache_dir,
        )
        .unwrap();

        assert_eq!(report.results.len(), 1);
        assert_eq!(report.results[0].path, valid_path.to_string_lossy());
        assert_eq!(report.failures.len(), 2);
        assert!(report.failures.iter().any(|f| f.path == corrupt_path.to_string_lossy()));
        assert!(report.failures.iter().any(|f| f.path == missing_path.to_string_lossy()));

        let log_contents = fs::read_to_string(log_dir.join("lightframe.log")).unwrap();
        assert!(log_contents.contains("[WARN] [image_analysis]"));
        assert!(log_contents.contains("Skipping thumbnail metrics"));
        // Redaction invariant: raw filenames must never appear in the log.
        assert!(!log_contents.contains("corrupt.png"));
        assert!(!log_contents.contains("missing.jpg"));
    }

    #[tokio::test]
    async fn batch_metrics_respects_media_executor_cancellation() {
        let dir = tempfile::tempdir().unwrap();
        let cache_dir = dir.path().join("thumbs");
        let img_path = dir.path().join("shot.png");
        RgbImage::from_pixel(32, 32, Rgb([50, 100, 150])).save(&img_path).unwrap();

        let executor = MediaExecutor::new(2);
        let run_paths = vec![img_path.clone()];
        let run_cache = cache_dir.clone();
        let ok = executor
            .execute(None, Priority::BackgroundPreload, None, move || {
                compute_thumbnail_metrics_batch(run_paths, &run_cache)
            })
            .await
            .unwrap();
        assert_eq!(ok.len(), 1);

        executor.cancel("metrics-cancel-1");
        let cancel_paths = vec![img_path];
        let cancel_cache = cache_dir;
        let err = executor
            .execute(
                Some(MediaRequest {
                    request_id: "metrics-cancel-1".into(),
                    generation_token: None,
                    priority: Priority::BackgroundPreload,
                }),
                Priority::BackgroundPreload,
                None,
                move || compute_thumbnail_metrics_batch(cancel_paths, &cancel_cache),
            )
            .await
            .unwrap_err();
        assert_eq!(err, "Media request canceled");

        executor.shutdown();
    }

    #[test]
    fn policy_limits_for_thumbnail_honors_low_memory_mode() {
        let balanced = policy_limits_for_thumbnail();
        let expected_balanced = PolicyLimits::for_operation(OperationClass::Thumbnail);
        assert_eq!(balanced.max_alloc, Some(expected_balanced.max_working_bytes));

        image_resource_policy::with_performance_mode_for_test("lowMemory", || {
            let low_mem = policy_limits_for_thumbnail();
            assert_eq!(low_mem.max_alloc, Some(expected_balanced.max_working_bytes / 2));
        });
    }

    #[test]
    fn batch_metrics_refuses_symlinked_cached_jpg_and_falls_back_to_source() {
        let dir = tempfile::tempdir().unwrap();
        let cache_dir = dir.path().join("thumbs");
        fs::create_dir_all(&cache_dir).unwrap();

        // Authorized source image has a right-bright gradient -> dHash "0000000000000000".
        let source_path = dir.path().join("authorized.png");
        let mut right_bright = RgbImage::new(64, 64);
        for y in 0..64 {
            for x in 0..64 {
                let v = ((x * 255) / 63) as u8;
                right_bright.put_pixel(x, y, Rgb([v, v, v]));
            }
        }
        right_bright.save(&source_path).unwrap();

        // Outside target image has a left-bright gradient -> dHash "ffffffffffffffff".
        let outside_dir = tempfile::tempdir().unwrap();
        let outside_jpg = outside_dir.path().join("secret.jpg");
        let mut left_bright = RgbImage::new(64, 64);
        for y in 0..64 {
            for x in 0..64 {
                let v = ((x * 255) / 63) as u8;
                left_bright.put_pixel(x, y, Rgb([255 - v, 255 - v, 255 - v]));
            }
        }
        left_bright.save(&outside_jpg).unwrap();

        let meta = thumbnails::resolve_source_metadata(&source_path, None, None).unwrap();
        let hash = thumbnails::hash_cache_key(&thumbnails::build_cache_key(&source_path, &meta));
        let symlink_cached_jpg = cache_dir.join(format!("{hash}.jpg"));

        #[cfg(unix)]
        let symlink_created = std::os::unix::fs::symlink(&outside_jpg, &symlink_cached_jpg).is_ok();
        #[cfg(windows)]
        let symlink_created =
            std::os::windows::fs::symlink_file(&outside_jpg, &symlink_cached_jpg).is_ok();

        if !symlink_created {
            return;
        }

        let report =
            compute_thumbnail_metrics_batch_with_report(vec![source_path], &cache_dir).unwrap();
        assert!(report.failures.is_empty());
        assert_eq!(report.results.len(), 1);
        assert_eq!(
            report.results[0].dhash, "0000000000000000",
            "must ignore symlinked cached thumbnail and fall back to decoding authorized source"
        );
    }
}
