//! CPU-only One-Click Subject Cutout (Background Removal) pipeline using Apache-2.0
//! U²-Net-p (`u2netp.onnx`, fixed 320x320 ImageNet-normalized RGB NCHW) via `ort`
//! (`load-dynamic`). Writes a non-destructive transparent RGBA PNG next to the source photo.

use super::clip_tokenizer::{file_fingerprint, FileFingerprint};
use super::job_manager::{recommended_intra_op_threads, AiJobHandle};
use super::model_manager::{cutout_model_file_path, runtime_file_path};
use super::similarity::{
    current_ai_cache_generation, ensure_ort_environment, return_cached_session,
    should_retain_session_cache, take_cached_session, SessionCacheEntry,
};
use crate::atomic_file::build_unique_sibling_path;
use crate::authority::{path_key, run_captured, Operation};
use crate::image_resource_policy::{self, OperationClass};
use image::codecs::png::PngEncoder;
use image::imageops::FilterType;
use image::{
    DynamicImage, ExtendedColorType, GrayImage, ImageDecoder, ImageEncoder, ImageReader, RgbaImage,
};
use std::fs::{self, OpenOptions};
use std::io::{self, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

pub const U2NETP_INPUT_SIZE: u32 = 320;
pub const U2NETP_TENSOR_LEN: usize =
    3 * (U2NETP_INPUT_SIZE as usize) * (U2NETP_INPUT_SIZE as usize);

const IMAGENET_MEAN: [f32; 3] = [0.485, 0.456, 0.406];
const IMAGENET_STD: [f32; 3] = [0.229, 0.224, 0.225];
const MAX_CUTOUT_UNIQUE_ATTEMPTS: usize = 10_000;
const MAX_CUTOUT_NATIVE_PREVIEW_DIM: u32 = 4096;

static CUTOUT_ENGINE_CACHE: OnceLock<Mutex<Option<SessionCacheEntry<U2NetpCutoutEngine>>>> =
    OnceLock::new();

fn cutout_engine_cache() -> &'static Mutex<Option<SessionCacheEntry<U2NetpCutoutEngine>>> {
    CUTOUT_ENGINE_CACHE.get_or_init(|| Mutex::new(None))
}

pub fn clear_cached_cutout_engine() {
    if let Ok(mut guard) = cutout_engine_cache().lock() {
        *guard = None;
    }
}

/// Preprocesses an image into a `[1, 3, 320, 320]` ImageNet-normalized RGB `f32` NCHW tensor
/// matching U²-Net-p inference expectations.
pub fn preprocess_u2netp_image(image: &DynamicImage) -> Option<Vec<f32>> {
    if image.width() == 0 || image.height() == 0 {
        return None;
    }

    let resized =
        image.resize_exact(U2NETP_INPUT_SIZE, U2NETP_INPUT_SIZE, FilterType::Triangle).into_rgb8();
    let plane_size = (U2NETP_INPUT_SIZE as usize) * (U2NETP_INPUT_SIZE as usize);
    let mut tensor = vec![0.0_f32; U2NETP_TENSOR_LEN];

    let (r_plane, rest) = tensor.split_at_mut(plane_size);
    let (g_plane, b_plane) = rest.split_at_mut(plane_size);

    for (idx, pixel) in resized.as_raw().as_chunks::<3>().0.iter().enumerate() {
        r_plane[idx] = (f32::from(pixel[0]) / 255.0 - IMAGENET_MEAN[0]) / IMAGENET_STD[0];
        g_plane[idx] = (f32::from(pixel[1]) / 255.0 - IMAGENET_MEAN[1]) / IMAGENET_STD[1];
        b_plane[idx] = (f32::from(pixel[2]) / 255.0 - IMAGENET_MEAN[2]) / IMAGENET_STD[2];
    }

    Some(tensor)
}

/// Min-max normalizes a raw U²-Net-p primary matte (`[1, 1, H, W]`) into an 8-bit grayscale mask.
/// Safely handles non-finite (`NaN`/`Inf`) elements and constant tensors.
pub fn normalize_u2netp_matte(raw_matte: &[f32], width: u32, height: u32) -> Option<GrayImage> {
    let pixel_count = (width as usize).checked_mul(height as usize)?;
    if pixel_count == 0 || raw_matte.len() < pixel_count {
        return None;
    }

    let slice = &raw_matte[..pixel_count];
    let mut min_val = f32::INFINITY;
    let mut max_val = f32::NEG_INFINITY;
    for &value in slice {
        if value.is_finite() {
            if value < min_val {
                min_val = value;
            }
            if value > max_val {
                max_val = value;
            }
        }
    }

    let mut out = vec![0_u8; pixel_count];
    if !min_val.is_finite() || !max_val.is_finite() {
        return GrayImage::from_raw(width, height, out);
    }

    let range = max_val - min_val;
    if !range.is_finite() || range <= 1e-6 {
        let constant = (max_val.clamp(0.0, 1.0) * 255.0).round() as u8;
        for (dst, &value) in out.iter_mut().zip(slice.iter()) {
            *dst = if value.is_finite() { constant } else { 0 };
        }
        return GrayImage::from_raw(width, height, out);
    }

    let inv_range = 1.0 / range;
    for (dst, &value) in out.iter_mut().zip(slice.iter()) {
        if value.is_finite() {
            let normalized = ((value - min_val) * inv_range).clamp(0.0, 1.0);
            *dst = (normalized * 255.0).round() as u8;
        } else {
            *dst = 0;
        }
    }

    GrayImage::from_raw(width, height, out)
}

/// Upscales `matte` to match `rgba`'s dimensions, composites the alpha channel onto `rgba`,
/// and clears RGB channels to `0` wherever resulting alpha is `0` for clean PNG compression.
pub fn apply_matte_to_rgba(rgba: &mut RgbaImage, matte: &GrayImage) {
    let width = rgba.width();
    let height = rgba.height();
    if width == 0 || height == 0 || matte.width() == 0 || matte.height() == 0 {
        return;
    }

    let resized_storage;
    let aligned_matte: &GrayImage = if matte.width() == width && matte.height() == height {
        matte
    } else {
        resized_storage = image::imageops::resize(matte, width, height, FilterType::Triangle);
        &resized_storage
    };

    for (rgba_px, &mask_alpha) in
        rgba.as_mut().as_chunks_mut::<4>().0.iter_mut().zip(aligned_matte.as_raw().iter())
    {
        let combined_alpha = ((u16::from(rgba_px[3]) * u16::from(mask_alpha) + 127) / 255) as u8;
        rgba_px[3] = combined_alpha;
        if combined_alpha == 0 {
            rgba_px[0] = 0;
            rgba_px[1] = 0;
            rgba_px[2] = 0;
        }
    }
}

const MAX_CUTOUT_NAME_UTF16_UNITS: usize = 255;
const MAX_CUTOUT_NAME_UTF8_BYTES: usize = 255;

fn build_cutout_candidate_path(source_path: &Path, attempt: usize) -> Result<PathBuf, String> {
    let parent = source_path
        .parent()
        .ok_or_else(|| "Source image path must have a parent directory".to_string())?;
    let stem = source_path
        .file_stem()
        .and_then(|value| value.to_str())
        .filter(|value| !value.is_empty())
        .ok_or_else(|| "Source image file name is invalid".to_string())?;
    let suffix =
        if attempt <= 1 { "_cutout.png".to_string() } else { format!("_cutout_{attempt}.png") };
    let suffix_utf16 = suffix.encode_utf16().count();
    let suffix_utf8 = suffix.len();
    let file_name = if stem.encode_utf16().count() + suffix_utf16 <= MAX_CUTOUT_NAME_UTF16_UNITS
        && stem.len() + suffix_utf8 <= MAX_CUTOUT_NAME_UTF8_BYTES
    {
        format!("{stem}{suffix}")
    } else {
        let hash_part = format!("-{}", crate::atomic_file::short_stem_hash(stem));
        let max_stem_utf16 =
            MAX_CUTOUT_NAME_UTF16_UNITS.saturating_sub(suffix_utf16 + hash_part.len());
        let max_stem_utf8 =
            MAX_CUTOUT_NAME_UTF8_BYTES.saturating_sub(suffix_utf8 + hash_part.len());
        let prefix = crate::atomic_file::truncate_to_limits(stem, max_stem_utf16, max_stem_utf8);
        format!("{prefix}{hash_part}{suffix}")
    };
    Ok(parent.join(file_name))
}

/// Computes the next non-existing `<stem>_cutout.png` (or `_cutout_2.png`, `_cutout_3.png`, …)
/// sibling path without ever colliding with `source_path` or any existing file.
pub fn next_unique_cutout_path(source_path: &Path) -> Result<PathBuf, String> {
    let source_key = path_key(source_path);
    for attempt in 1..=MAX_CUTOUT_UNIQUE_ATTEMPTS {
        let candidate = build_cutout_candidate_path(source_path, attempt)?;
        if path_key(&candidate) == source_key {
            continue;
        }
        if !candidate.exists() {
            return Ok(candidate);
        }
    }
    Err("Could not find an available filename for the subject cutout PNG.".to_string())
}

/// Non-destructive publication fallback for filesystems without hard-link support (e.g. FAT32/exFAT).
/// Never overwrites an existing `candidate`: returns `io::ErrorKind::AlreadyExists` on collision
/// while preserving `temp_path` so the caller can advance to the next `_cutout_N.png` suffix.
fn publish_without_hard_link(temp_path: &Path, candidate: &Path) -> io::Result<()> {
    #[cfg(windows)]
    {
        use windows::core::PCWSTR;
        use windows::Win32::Foundation::{ERROR_ALREADY_EXISTS, ERROR_FILE_EXISTS};
        use windows::Win32::Storage::FileSystem::{MoveFileExW, MOVE_FILE_FLAGS};

        let src_wide =
            crate::atomic_file::encode_windows_api_path(temp_path).map_err(io::Error::other)?;
        let dst_wide =
            crate::atomic_file::encode_windows_api_path(candidate).map_err(io::Error::other)?;

        // SAFETY: Both pointers are valid null-terminated UTF-16 buffers alive across the call.
        // Passing flags=0 (without MOVEFILE_REPLACE_EXISTING) fails atomically with
        // ERROR_ALREADY_EXISTS / ERROR_FILE_EXISTS if `candidate` exists.
        match unsafe {
            MoveFileExW(PCWSTR(src_wide.as_ptr()), PCWSTR(dst_wide.as_ptr()), MOVE_FILE_FLAGS(0))
        } {
            Ok(()) => Ok(()),
            Err(win_err) => {
                let hr = win_err.code();
                if hr == ERROR_FILE_EXISTS.to_hresult() || hr == ERROR_ALREADY_EXISTS.to_hresult() {
                    Err(io::Error::new(io::ErrorKind::AlreadyExists, win_err.to_string()))
                } else {
                    Err(io::Error::other(win_err.to_string()))
                }
            }
        }
    }

    #[cfg(not(windows))]
    {
        // Atomically reserve `candidate` with O_CREAT | O_EXCL so an existing file can never
        // be overwritten, then copy bytes from `temp_path`, sync, and remove `temp_path`.
        let mut dst_file = OpenOptions::new().write(true).create_new(true).open(candidate)?;
        let copy_res = (|| -> io::Result<()> {
            let mut src_file = fs::File::open(temp_path)?;
            io::copy(&mut src_file, &mut dst_file)?;
            dst_file.sync_all()
        })();
        drop(dst_file);
        if let Err(err) = copy_res {
            let _ = fs::remove_file(candidate);
            return Err(err);
        }
        let _ = fs::remove_file(temp_path);
        Ok(())
    }
}

/// Encodes `rgba` as PNG into a unique temporary sibling file and atomically publishes it to
/// the first available `<stem>_cutout.png` (or `_cutout_N.png`) path without ever overwriting
/// existing files or the source image.
pub fn write_rgba_png_nondestructive(
    source_path: &Path,
    rgba: &RgbaImage,
) -> Result<PathBuf, String> {
    let initial_candidate = next_unique_cutout_path(source_path)?;
    let (temp_path, temp_file) = loop {
        let candidate = build_unique_sibling_path(&initial_candidate, "lightframe-cutout")?;
        match OpenOptions::new().write(true).create_new(true).open(&candidate) {
            Ok(file) => break (candidate, file),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(format!("Failed to create temporary cutout PNG file: {err}")),
        }
    };

    let encode_result = (|| -> Result<(), String> {
        let mut writer = BufWriter::new(temp_file);
        PngEncoder::new(&mut writer)
            .write_image(rgba.as_raw(), rgba.width(), rgba.height(), ExtendedColorType::Rgba8)
            .map_err(|e| format!("Failed to encode cutout PNG: {e}"))?;
        writer.flush().map_err(|e| format!("Failed to flush cutout PNG: {e}"))?;
        let file = writer
            .into_inner()
            .map_err(|e| format!("Failed to finalize cutout PNG buffer: {}", e.error()))?;
        file.sync_all().map_err(|e| format!("Failed to sync cutout PNG to disk: {e}"))
    })();

    if let Err(err) = encode_result {
        let _ = fs::remove_file(&temp_path);
        return Err(err);
    }

    let source_key = path_key(source_path);
    for attempt in 1..=MAX_CUTOUT_UNIQUE_ATTEMPTS {
        let candidate = match build_cutout_candidate_path(source_path, attempt) {
            Ok(path) => path,
            Err(err) => {
                let _ = fs::remove_file(&temp_path);
                return Err(err);
            }
        };
        if path_key(&candidate) == source_key {
            continue;
        }
        match fs::hard_link(&temp_path, &candidate) {
            Ok(()) => {
                let _ = fs::remove_file(&temp_path);
                return Ok(candidate);
            }
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(_) => {
                // Fallback for filesystems without hard-link support (e.g. FAT32/exFAT).
                match publish_without_hard_link(&temp_path, &candidate) {
                    Ok(()) => return Ok(candidate),
                    Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
                    Err(err) => {
                        let _ = fs::remove_file(&temp_path);
                        return Err(format!(
                            "Failed to save cutout PNG '{}': {err}",
                            candidate.display()
                        ));
                    }
                }
            }
        }
    }

    let _ = fs::remove_file(&temp_path);
    Err("Could not find an available filename for the subject cutout PNG.".to_string())
}

fn decode_bounded_jpeg_bytes_for_cutout(
    bytes: &[u8],
    operation: OperationClass,
    container_orientation: Option<image::metadata::Orientation>,
    context_label: &str,
) -> Result<DynamicImage, String> {
    image_resource_policy::validate_decoder_input_reservation(bytes.len() as u64, operation)
        .map_err(|e| e.to_string())?;
    let mut reader = ImageReader::with_format(io::Cursor::new(bytes), image::ImageFormat::Jpeg);
    let policy = image_resource_policy::PolicyLimits::for_operation(operation);
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(policy.max_dimension);
    limits.max_image_height = Some(policy.max_dimension);
    limits.max_alloc = Some(policy.max_working_bytes);
    reader.limits(limits);
    let mut decoder = reader
        .into_decoder()
        .map_err(|e| format!("Failed to inspect {context_label} for cutout: {e}"))?;
    let (width, height) = decoder.dimensions();
    image_resource_policy::validate_decoder_memory_with_source(
        width,
        height,
        decoder.total_bytes(),
        bytes.len() as u64,
        operation,
    )
    .map_err(|e| e.to_string())?;
    let exif_orientation =
        decoder.orientation().unwrap_or(image::metadata::Orientation::NoTransforms);
    let mut image = DynamicImage::from_decoder(decoder)
        .map_err(|e| format!("Failed to decode {context_label} for cutout: {e}"))?;
    let orientation = container_orientation.unwrap_or(exif_orientation);
    image.apply_orientation(orientation);
    Ok(image)
}

/// Decodes a source image within LightFrame's resource policy limits, applying EXIF
/// orientation and supporting bounded RAW embedded previews and Windows native (WIC) formats.
fn decode_source_image_for_cutout(source_path: &Path) -> Result<DynamicImage, String> {
    let operation = OperationClass::Crop;

    if crate::raw_preview::is_bounded_raw(source_path) {
        let (bytes, container_orientation) =
            crate::raw_preview::embedded_preview(source_path, operation)?;
        return decode_bounded_jpeg_bytes_for_cutout(
            &bytes,
            operation,
            container_orientation,
            "RAW preview",
        );
    }

    if crate::native_codecs::should_prefer_native_preview(source_path) {
        match crate::native_codecs::generate_preview_jpeg(
            source_path,
            MAX_CUTOUT_NATIVE_PREVIEW_DIM,
        ) {
            Ok(bytes) => {
                return decode_bounded_jpeg_bytes_for_cutout(
                    &bytes,
                    operation,
                    None,
                    "native image",
                );
            }
            Err(crate::native_codecs::NativeError::Policy(policy_err)) => {
                return Err(format!(
                    "Source image exceeds safe cutout memory limits: {policy_err}"
                ));
            }
            Err(crate::native_codecs::NativeError::Codec(_)) => {
                // Fall through to Rust image decoder below.
            }
        }
    }

    let source = image_resource_policy::ImageSource::open(source_path, operation)
        .map_err(|e| format!("Failed to open source image for cutout: {e}"))?;
    let mut decoder = match image_resource_policy::decoder_for_source(&source, operation) {
        Ok(decoder) => decoder,
        Err(err) => {
            // Only fall back to Windows native WIC for unsupported codec formats, never for
            // policy, limits, I/O, or corrupt decoding errors.
            if matches!(err, image::ImageError::Unsupported(_)) {
                match crate::native_codecs::generate_preview_jpeg(
                    source_path,
                    MAX_CUTOUT_NATIVE_PREVIEW_DIM,
                ) {
                    Ok(bytes) => {
                        return decode_bounded_jpeg_bytes_for_cutout(
                            &bytes,
                            operation,
                            None,
                            "native image",
                        );
                    }
                    Err(crate::native_codecs::NativeError::Policy(policy_err)) => {
                        return Err(format!(
                            "Source image exceeds safe cutout memory limits: {policy_err}"
                        ));
                    }
                    Err(crate::native_codecs::NativeError::Codec(_)) => {}
                }
            }
            return Err(format!("Failed to inspect source image for cutout: {err}"));
        }
    };
    let (width, height) = decoder.dimensions();
    let decoder_bytes = decoder.total_bytes();
    image_resource_policy::validate_decoder_memory_with_source(
        width,
        height,
        decoder_bytes,
        source.encoded_len(),
        operation,
    )
    .map_err(|e| format!("Source image exceeds safe cutout memory limits: {e}"))?;
    let orientation = decoder
        .orientation()
        .map_err(|e| format!("Failed to read EXIF orientation for cutout: {e}"))?;
    let mut image = DynamicImage::from_decoder(decoder)
        .map_err(|e| format!("Failed to decode source image for cutout: {e}"))?;
    image.apply_orientation(orientation);
    Ok(image)
}

pub struct U2NetpCutoutEngine {
    session: ort::session::Session,
    input_name: String,
    output_index: usize,
    fingerprint: Option<FileFingerprint>,
    intra_op_threads: usize,
    cache_generation: u64,
}

impl U2NetpCutoutEngine {
    pub fn load_cpu(
        runtime_path: &Path,
        model_path: &Path,
        intra_op_threads: usize,
    ) -> Result<Self, String> {
        let threads = intra_op_threads.max(1);
        let generation = current_ai_cache_generation();
        let fingerprint = file_fingerprint(model_path).ok();

        if let Some(fp) = fingerprint.as_ref() {
            if let Some(cached) =
                take_cached_session(cutout_engine_cache(), fp, threads, generation)
            {
                return Ok(cached);
            }
        }

        let env = ensure_ort_environment(runtime_path)?;
        let session = ort::session::Session::builder(&env)
            .map_err(|e| format!("Failed to create ONNX session builder: {e}"))?
            .with_intra_threads(threads)
            .map_err(|e| format!("Failed to configure ONNX intra-op threads: {e}"))?
            .with_inter_threads(1)
            .map_err(|e| format!("Failed to configure ONNX inter-op threads: {e}"))?
            .with_memory_pattern(false)
            .map_err(|e| format!("Failed to configure ONNX memory pattern: {e}"))?
            .with_config_entry("session.intra_op.allow_spinning", "0")
            .map_err(|e| format!("Failed to configure ONNX thread spinning: {e}"))?
            .commit_from_file(model_path)
            .map_err(|e| {
                format!("Failed to load U2-Net-p cutout model '{}': {e}", model_path.display())
            })?;

        let input_name = session
            .inputs()
            .first()
            .map(|input| input.name().to_string())
            .unwrap_or_else(|| "input.1".to_string());

        if session.outputs().is_empty() {
            return Err("U2-Net-p cutout model has no output tensors".to_string());
        }

        Ok(Self {
            session,
            input_name,
            output_index: 0,
            fingerprint,
            intra_op_threads: threads,
            cache_generation: generation,
        })
    }

    pub fn release(self, retain_in_cache: bool) {
        if retain_in_cache {
            if let Some(fp) = self.fingerprint.clone() {
                let threads = self.intra_op_threads;
                let generation = self.cache_generation;
                return_cached_session(cutout_engine_cache(), fp, threads, generation, self);
                return;
            }
        }
        drop(self);
    }

    pub fn predict_matte(
        &mut self,
        image: &DynamicImage,
        handle: &AiJobHandle,
    ) -> Result<GrayImage, String> {
        if handle.is_cancelled() {
            return Err("AI_JOB_CANCELLED".to_string());
        }

        let tensor_data = preprocess_u2netp_image(image)
            .ok_or_else(|| "Image has invalid zero dimensions".to_string())?;

        let input_tensor = ort::value::Tensor::from_array((
            [1_usize, 3, U2NETP_INPUT_SIZE as usize, U2NETP_INPUT_SIZE as usize],
            tensor_data,
        ))
        .map_err(|e| format!("Failed to build U2-Net-p input tensor: {e}"))?;

        let run_options = Arc::new(
            ort::session::RunOptions::new()
                .map_err(|e| format!("Failed to create ONNX RunOptions: {e}"))?,
        );
        let run_options_for_cancel = Arc::clone(&run_options);
        handle.set_terminate_hook(Box::new(move || {
            let _ = run_options_for_cancel.terminate();
        }));

        let run_result = self.session.run_with_options(
            ort::inputs![self.input_name.as_str() => input_tensor],
            &*run_options,
        );
        handle.clear_terminate_hook();

        let outputs = match run_result {
            Ok(outputs) => outputs,
            Err(_) if handle.is_cancelled() => return Err("AI_JOB_CANCELLED".to_string()),
            Err(err) => return Err(format!("U2-Net-p ONNX inference failed: {err}")),
        };

        let (_, matte_data) = outputs[self.output_index]
            .try_extract_tensor::<f32>()
            .map_err(|e| format!("Failed to extract U2-Net-p matte tensor: {e}"))?;

        normalize_u2netp_matte(matte_data, U2NETP_INPUT_SIZE, U2NETP_INPUT_SIZE)
            .ok_or_else(|| "U2-Net-p matte output had unexpected dimensions".to_string())
    }
}

/// Writes the cutout PNG inside a scoped `Authority::Operation` read lease while checking
/// cooperative cancellation so revoked sessions or cancelled jobs never write to disk.
pub fn write_cutout_with_authority(
    source_path: &Path,
    rgba: &RgbaImage,
    operation: Option<Operation>,
    handle: &AiJobHandle,
) -> Result<PathBuf, String> {
    if handle.is_cancelled() {
        return Err("AI_JOB_CANCELLED".to_string());
    }
    run_captured(operation, || {
        if handle.is_cancelled() {
            return Err("AI_JOB_CANCELLED".to_string());
        }
        write_rgba_png_nondestructive(source_path, rgba)
    })
}

/// Runs the full CPU Subject Cutout pipeline on the worker thread.
pub fn run_remove_background_job(
    app_cache_dir: &Path,
    target_path: PathBuf,
    performance_mode: &str,
    operation: Option<Operation>,
    handle: AiJobHandle,
) {
    let runtime_path = runtime_file_path(app_cache_dir);
    let model_path = cutout_model_file_path(app_cache_dir);

    if !runtime_path.is_file() || !model_path.is_file() {
        handle.finish_failed("AI_MODEL_NOT_INSTALLED");
        return;
    }

    if handle.is_cancelled() {
        handle.finish_cancelled(Some("Subject cutout cancelled.".to_string()));
        return;
    }

    handle.update_progress(
        "Decoding image",
        0,
        4,
        Some("Reading photo with EXIF orientation…".to_string()),
    );
    let decoded =
        match run_captured(operation.clone(), || decode_source_image_for_cutout(&target_path)) {
            Ok(image) => image,
            Err(err) => {
                handle.finish_failed(err);
                return;
            }
        };

    if handle.is_cancelled() {
        drop(decoded);
        handle.finish_cancelled(Some("Subject cutout cancelled.".to_string()));
        return;
    }

    handle.update_progress(
        "Loading subject cutout model",
        1,
        4,
        Some("Loading U²-Net-p CPU model…".to_string()),
    );
    let intra_op_threads = recommended_intra_op_threads(performance_mode);
    let retain_session = should_retain_session_cache(performance_mode);
    let mut engine =
        match U2NetpCutoutEngine::load_cpu(&runtime_path, &model_path, intra_op_threads) {
            Ok(engine) => engine,
            Err(err) => {
                drop(decoded);
                handle.finish_failed(err);
                return;
            }
        };

    if handle.is_cancelled() {
        engine.release(retain_session);
        drop(decoded);
        handle.finish_cancelled(Some("Subject cutout cancelled.".to_string()));
        return;
    }

    handle.update_progress(
        "Removing background",
        2,
        4,
        Some("Computing subject alpha matte on CPU…".to_string()),
    );
    let matte = match engine.predict_matte(&decoded, &handle) {
        Ok(matte) => matte,
        Err(err) if err == "AI_JOB_CANCELLED" => {
            engine.release(retain_session);
            drop(decoded);
            handle.finish_cancelled(Some("Subject cutout cancelled.".to_string()));
            return;
        }
        Err(err) => {
            engine.release(retain_session);
            drop(decoded);
            handle.finish_failed(err);
            return;
        }
    };
    engine.release(retain_session);

    if handle.is_cancelled() {
        drop(matte);
        drop(decoded);
        handle.finish_cancelled(Some("Subject cutout cancelled.".to_string()));
        return;
    }

    handle.update_progress(
        "Saving transparent PNG",
        3,
        4,
        Some("Compositing alpha channel and writing PNG…".to_string()),
    );
    let mut rgba = decoded.into_rgba8();
    apply_matte_to_rgba(&mut rgba, &matte);
    drop(matte);

    if handle.is_cancelled() {
        drop(rgba);
        handle.finish_cancelled(Some("Subject cutout cancelled.".to_string()));
        return;
    }

    let saved_path = match write_cutout_with_authority(&target_path, &rgba, operation, &handle) {
        Ok(path) => path,
        Err(err) if err == "AI_JOB_CANCELLED" => {
            drop(rgba);
            handle.finish_cancelled(Some("Subject cutout cancelled.".to_string()));
            return;
        }
        Err(err) => {
            drop(rgba);
            handle.finish_failed(err);
            return;
        }
    };
    drop(rgba);

    let file_name =
        saved_path.file_name().and_then(|value| value.to_str()).unwrap_or("cutout.png").to_string();
    let saved_path_str = saved_path.to_string_lossy().into_owned();
    handle.finish_completed_cutout(saved_path_str, Some(format!("Saved cutout as {file_name}")));
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::job_manager::AiJobManager;
    use crate::ai::{AiJobKind, AiJobStatus};
    use image::{Luma, Rgb, RgbImage, Rgba};
    use tempfile::tempdir;

    #[test]
    fn preprocess_u2netp_normalizes_with_imagenet_mean_and_std() {
        let mut img = RgbImage::new(4, 4);
        for pixel in img.pixels_mut() {
            *pixel = Rgb([255, 128, 0]);
        }
        let tensor =
            preprocess_u2netp_image(&DynamicImage::ImageRgb8(img)).expect("should preprocess");
        assert_eq!(tensor.len(), U2NETP_TENSOR_LEN);

        let plane = (U2NETP_INPUT_SIZE * U2NETP_INPUT_SIZE) as usize;
        let expected_r = (1.0 - IMAGENET_MEAN[0]) / IMAGENET_STD[0];
        let expected_g = (128.0 / 255.0 - IMAGENET_MEAN[1]) / IMAGENET_STD[1];
        let expected_b = (0.0 - IMAGENET_MEAN[2]) / IMAGENET_STD[2];

        assert!((tensor[0] - expected_r).abs() < 1e-4);
        assert!((tensor[plane] - expected_g).abs() < 1e-4);
        assert!((tensor[2 * plane] - expected_b).abs() < 1e-4);
    }

    #[test]
    fn normalize_u2netp_matte_handles_normal_constant_and_non_finite_values() {
        // Normal range [0.2, 0.8] -> [0, 128, 255, 0]
        let normal = normalize_u2netp_matte(&[0.2, 0.5, 0.8, 0.2], 2, 2).unwrap();
        assert_eq!(normal.get_pixel(0, 0).0[0], 0);
        assert!((i16::from(normal.get_pixel(1, 0).0[0]) - 128).abs() <= 1);
        assert_eq!(normal.get_pixel(0, 1).0[0], 255);
        assert_eq!(normal.get_pixel(1, 1).0[0], 0);

        // Constant zero tensor -> all 0
        let const_zero = normalize_u2netp_matte(&[0.0, 0.0, 0.0, 0.0], 2, 2).unwrap();
        assert!(const_zero.as_raw().iter().all(|&v| v == 0));

        // Constant one tensor -> all 255
        let const_one = normalize_u2netp_matte(&[1.0, 1.0, 1.0, 1.0], 2, 2).unwrap();
        assert!(const_one.as_raw().iter().all(|&v| v == 255));

        // Mixed NaN / Inf with finite values -> non-finite mapped to 0, finite min-max normalized
        let mixed = normalize_u2netp_matte(&[f32::NAN, 0.25, f32::INFINITY, 0.75], 2, 2).unwrap();
        assert_eq!(mixed.get_pixel(0, 0).0[0], 0);
        assert_eq!(mixed.get_pixel(1, 0).0[0], 0);
        assert_eq!(mixed.get_pixel(0, 1).0[0], 0);
        assert_eq!(mixed.get_pixel(1, 1).0[0], 255);

        // All non-finite -> all 0
        let all_nan =
            normalize_u2netp_matte(&[f32::NAN, f32::NEG_INFINITY, f32::INFINITY, f32::NAN], 2, 2)
                .unwrap();
        assert!(all_nan.as_raw().iter().all(|&v| v == 0));

        // Too-short slice -> None
        assert!(normalize_u2netp_matte(&[0.1, 0.2], 2, 2).is_none());
    }

    #[test]
    fn apply_matte_to_rgba_composites_alpha_and_clears_rgb_when_transparent() {
        let mut rgba = RgbaImage::from_pixel(4, 2, Rgba([200, 120, 40, 255]));
        // Set one pixel with partial source alpha to verify multiplicative preservation.
        rgba.put_pixel(3, 1, Rgba([100, 150, 200, 128]));

        // 2x1 matte: left half 0 (transparent), right half 255 (opaque).
        let mut matte = GrayImage::new(2, 1);
        matte.put_pixel(0, 0, Luma([0]));
        matte.put_pixel(1, 0, Luma([255]));

        apply_matte_to_rgba(&mut rgba, &matte);

        // Leftmost pixels must have alpha 0 and RGB zeroed out for clean PNG compression.
        assert_eq!(*rgba.get_pixel(0, 0), Rgba([0, 0, 0, 0]));
        assert_eq!(*rgba.get_pixel(0, 1), Rgba([0, 0, 0, 0]));

        // Rightmost opaque pixel preserves RGB and full alpha.
        assert_eq!(*rgba.get_pixel(3, 0), Rgba([200, 120, 40, 255]));
        // Rightmost partially transparent pixel preserves source alpha.
        assert_eq!(*rgba.get_pixel(3, 1), Rgba([100, 150, 200, 128]));
    }

    #[test]
    fn next_unique_cutout_path_and_atomic_write_are_nondestructive() {
        let dir = tempdir().unwrap();
        let source = dir.path().join("portrait.jpg");
        fs::write(&source, b"original-jpeg-bytes").unwrap();

        let rgba = RgbaImage::from_pixel(2, 2, Rgba([10, 20, 30, 180]));

        let first = write_rgba_png_nondestructive(&source, &rgba).expect("first write");
        assert_eq!(first, dir.path().join("portrait_cutout.png"));
        assert!(first.is_file());

        let second = write_rgba_png_nondestructive(&source, &rgba).expect("second write");
        assert_eq!(second, dir.path().join("portrait_cutout_2.png"));
        assert!(second.is_file());

        let third = next_unique_cutout_path(&source).expect("third candidate");
        assert_eq!(third, dir.path().join("portrait_cutout_3.png"));

        // Source file must remain completely untouched.
        assert_eq!(fs::read(&source).unwrap(), b"original-jpeg-bytes");

        // Written file must decode as a valid RGBA PNG with exact pixel values.
        let decoded = image::open(&first).expect("should decode cutout PNG").into_rgba8();
        assert_eq!(decoded.dimensions(), (2, 2));
        assert_eq!(*decoded.get_pixel(0, 0), Rgba([10, 20, 30, 180]));
    }

    #[test]
    fn run_remove_background_job_respects_cancellation_before_work() {
        let dir = tempdir().unwrap();
        let cache_dir = dir.path().join("cache");
        fs::create_dir_all(crate::ai::model_manager::ai_models_dir(&cache_dir)).unwrap();
        fs::write(runtime_file_path(&cache_dir), b"fake-runtime").unwrap();
        fs::write(cutout_model_file_path(&cache_dir), b"fake-model").unwrap();

        let source = dir.path().join("sample.png");
        let img = RgbaImage::from_pixel(4, 4, Rgba([10, 20, 30, 255]));
        img.save(&source).unwrap();

        let manager = AiJobManager::default();
        let handle = manager
            .try_start_job(
                AiJobKind::RemoveBackground,
                "Preparing subject cutout",
                4,
                Some("sess-1".into()),
                Some(source.to_string_lossy().into_owned()),
                None,
                None,
            )
            .expect("job should start");
        let job_id = handle.job_id().to_string();
        assert!(manager.cancel_job(&job_id));

        run_remove_background_job(&cache_dir, source, "balanced", None, handle);

        let jobs = manager.list_jobs();
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].status, AiJobStatus::Cancelled);
        assert!(!dir.path().join("sample_cutout.png").exists());
    }

    #[test]
    fn revoked_authority_session_and_cancellation_block_cutout_disk_write() {
        use crate::authority::Authority;

        let dir = tempdir().unwrap();
        let source = dir.path().join("portrait.png");
        let img = RgbaImage::from_pixel(4, 4, Rgba([10, 20, 30, 255]));
        img.save(&source).unwrap();

        let authority = Authority::default();
        let snapshot = authority.open("main", &source, false).expect("open session");
        let image_id = snapshot.selected_image_id.expect("selected image id");
        let op = Operation {
            authority: authority.clone(),
            window: "main".to_string(),
            session_id: snapshot.session_id.clone(),
            image_ids: vec![image_id],
            write: true,
            sidecars: false,
            destination: None,
            editor: None,
        };

        // Revoke window/session before the disk write phase.
        authority.revoke_window("main");

        let manager = AiJobManager::default();
        let handle = manager
            .try_start_job(
                AiJobKind::RemoveBackground,
                "Saving transparent PNG",
                4,
                Some(snapshot.session_id),
                Some(source.to_string_lossy().into_owned()),
                None,
                None,
            )
            .expect("job should start");

        let err = write_cutout_with_authority(&source, &img, Some(op), &handle)
            .expect_err("revoked session must block cutout write");
        assert_eq!(err, "AUTHORITY_SESSION_EXPIRED");
        assert!(!dir.path().join("portrait_cutout.png").exists());

        // Also verify cancellation blocks disk write even without authority revocation.
        let job_id = handle.job_id().to_string();
        assert!(manager.cancel_job(&job_id));
        let cancel_err = write_cutout_with_authority(&source, &img, None, &handle)
            .expect_err("cancelled job must block cutout write");
        assert_eq!(cancel_err, "AI_JOB_CANCELLED");
        assert!(!dir.path().join("portrait_cutout.png").exists());
        handle.finish_cancelled(None);
    }

    #[test]
    fn publish_without_hard_link_refuses_to_overwrite_existing_file_and_preserves_temp() {
        let dir = tempdir().unwrap();
        let temp_path = dir.path().join("temp.cutout.png");
        let existing = dir.path().join("portrait_cutout.png");
        let free_slot = dir.path().join("portrait_cutout_2.png");

        fs::write(&temp_path, b"new-cutout-bytes").unwrap();
        fs::write(&existing, b"existing-precious-file").unwrap();

        let err = publish_without_hard_link(&temp_path, &existing)
            .expect_err("must refuse overwriting existing file on FAT32/exFAT fallback");
        assert_eq!(err.kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(fs::read(&existing).unwrap(), b"existing-precious-file");
        assert!(temp_path.exists(), "temp file must remain available for the next candidate slot");

        publish_without_hard_link(&temp_path, &free_slot)
            .expect("should publish cleanly to next available slot");
        assert_eq!(fs::read(&free_slot).unwrap(), b"new-cutout-bytes");
        assert!(!temp_path.exists());
    }

    #[test]
    fn decode_source_image_for_cutout_rejects_crop_policy_limit_without_wic_fallback() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("too_wide_for_crop.png");
        let file = fs::File::create(&path).unwrap();
        let pixels = vec![128u8; 40_000 * 16];
        PngEncoder::new(file)
            .write_image(&pixels, 40_000, 16, ExtendedColorType::L8)
            .expect("encode wide png");

        let err = decode_source_image_for_cutout(&path)
            .expect_err("40000x16 PNG must be rejected by Crop resource policy");
        assert!(
            err.contains("limits") || err.contains("dimension") || err.contains("exceeds"),
            "unexpected error: {err}"
        );
    }

    #[cfg(windows)]
    #[test]
    fn publish_without_hard_link_handles_long_windows_paths_over_260_chars() {
        use std::os::windows::ffi::OsStrExt;

        let dir = tempdir().unwrap();
        let mut deep_dir = dir.path().to_path_buf();
        // Build nested directories so child file paths comfortably exceed 260 UTF-16 code units.
        for segment in 0..8 {
            deep_dir.push(format!("long_cutout_directory_segment_{segment:02}_abcdefghij"));
        }
        let deep_verbatim = PathBuf::from(format!("\\\\?\\{}", deep_dir.display()));
        fs::create_dir_all(&deep_verbatim).expect("create long nested directory");

        let temp_path = deep_dir.join("temp.cutout.png");
        let existing = deep_dir.join("portrait_cutout.png");
        let free_slot = deep_dir.join("portrait_cutout_2.png");
        assert!(
            existing.as_os_str().encode_wide().count() > 260,
            "expected >260 UTF-16 code units, got {}",
            existing.as_os_str().encode_wide().count()
        );

        let temp_verbatim = PathBuf::from(format!("\\\\?\\{}", temp_path.display()));
        let existing_verbatim = PathBuf::from(format!("\\\\?\\{}", existing.display()));
        let free_verbatim = PathBuf::from(format!("\\\\?\\{}", free_slot.display()));
        fs::write(&temp_verbatim, b"long-path-cutout-bytes").unwrap();
        fs::write(&existing_verbatim, b"long-path-existing-bytes").unwrap();

        let err = publish_without_hard_link(&temp_path, &existing)
            .expect_err("long-path collision must return AlreadyExists without overwriting");
        assert_eq!(err.kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(fs::read(&existing_verbatim).unwrap(), b"long-path-existing-bytes");
        assert!(temp_verbatim.exists());

        publish_without_hard_link(&temp_path, &free_slot)
            .expect("long-path publication to free slot must succeed");
        assert_eq!(fs::read(&free_verbatim).unwrap(), b"long-path-cutout-bytes");
        assert!(!temp_verbatim.exists());

        let _ = fs::remove_dir_all(PathBuf::from(format!("\\\\?\\{}", dir.path().display())));
    }

    #[test]
    fn build_cutout_candidate_path_clamps_long_stems_and_writes_cleanly() {
        let dir = tempdir().unwrap();
        let long_stem_a = format!(
            "{}_tail_alpha",
            "ComfyUI_cutout_prompt_".repeat(12).chars().take(239).collect::<String>()
        );
        let long_stem_b = format!(
            "{}_tail_beta!",
            "ComfyUI_cutout_prompt_".repeat(12).chars().take(239).collect::<String>()
        );
        assert_eq!(long_stem_a.len(), 250);
        assert_eq!(long_stem_b.len(), 250);

        let source_a = dir.path().join(format!("{long_stem_a}.jpg"));
        let source_b = dir.path().join(format!("{long_stem_b}.jpg"));
        fs::write(&source_a, b"img-a").unwrap();

        let cand_a = build_cutout_candidate_path(&source_a, 1).unwrap();
        let cand_b = build_cutout_candidate_path(&source_b, 1).unwrap();
        let cand_a_2 = build_cutout_candidate_path(&source_a, 2).unwrap();

        let name_a = cand_a.file_name().unwrap().to_str().unwrap();
        let name_b = cand_b.file_name().unwrap().to_str().unwrap();
        let name_a_2 = cand_a_2.file_name().unwrap().to_str().unwrap();

        assert!(name_a.encode_utf16().count() <= MAX_CUTOUT_NAME_UTF16_UNITS);
        assert!(name_a.len() <= MAX_CUTOUT_NAME_UTF8_BYTES);
        assert!(name_a.ends_with("_cutout.png"));
        assert!(name_a_2.encode_utf16().count() <= MAX_CUTOUT_NAME_UTF16_UNITS);
        assert!(name_a_2.len() <= MAX_CUTOUT_NAME_UTF8_BYTES);
        assert!(name_a_2.ends_with("_cutout_2.png"));
        assert_ne!(name_a, name_b);

        // Surrogate-pair emoji stem stays within UTF-16 and UTF-8 limits.
        let emoji_source = dir.path().join(format!("{}.jpg", "📷".repeat(125)));
        let emoji_cand = build_cutout_candidate_path(&emoji_source, 1).unwrap();
        let emoji_name = emoji_cand.file_name().unwrap().to_str().unwrap();
        assert!(emoji_name.encode_utf16().count() <= MAX_CUTOUT_NAME_UTF16_UNITS);
        assert!(emoji_name.len() <= MAX_CUTOUT_NAME_UTF8_BYTES);
        assert!(emoji_name.ends_with("_cutout.png"));

        let rgba = RgbaImage::from_pixel(2, 2, Rgba([10, 20, 30, 255]));
        let written = write_rgba_png_nondestructive(&source_a, &rgba).unwrap();
        assert!(written.is_file());
        assert!(written.file_name().unwrap().to_str().unwrap().ends_with("_cutout.png"));
    }
}
