//! Offline, CPU-only, cancellable local OCR ("Copy text from image") using
//! Windows native `Windows.Media.Ocr`.

use super::job_manager::AiJobHandle;
use crate::authority::Operation;
use crate::image_resource_policy::{self, OperationClass};
use image::imageops::FilterType;
use image::{DynamicImage, GenericImageView, ImageDecoder, ImageReader};
use std::io;
use std::path::{Path, PathBuf};

#[cfg_attr(not(windows), allow(dead_code))]
pub const MAX_OCR_IMAGE_DIMENSION: u32 = 4096;
#[cfg_attr(not(windows), allow(dead_code))]
const CLIPBOARD_RETRY_ATTEMPTS: usize = 6;
#[cfg_attr(not(windows), allow(dead_code))]
const CLIPBOARD_RETRY_BASE_DELAY_MS: u64 = 25;

/// Executes a clipboard copy operation with bounded linear backoff retry to survive transient
/// Windows clipboard contention (`OpenClipboard` held briefly by another process), while
/// aborting immediately on cooperative cancellation.
#[cfg_attr(not(windows), allow(dead_code))]
pub(crate) fn copy_with_bounded_retry<E: std::fmt::Display>(
    max_attempts: usize,
    base_delay: std::time::Duration,
    is_cancelled: impl Fn() -> bool,
    mut attempt_copy: impl FnMut() -> Result<(), E>,
) -> Result<(), String> {
    let attempts = max_attempts.max(1);
    let mut last_error = String::new();
    for attempt in 0..attempts {
        if is_cancelled() {
            return Err("AI_JOB_CANCELLED".to_string());
        }
        match attempt_copy() {
            Ok(()) => return Ok(()),
            Err(err) => {
                last_error = err.to_string();
                if attempt + 1 < attempts {
                    let delay = base_delay.saturating_mul((attempt + 1) as u32);
                    if !delay.is_zero() {
                        std::thread::sleep(delay);
                    }
                }
            }
        }
    }
    Err(last_error)
}

/// Decodes a bounded JPEG buffer (from RAW preview or Windows WIC) under `image_resource_policy`.
#[cfg_attr(not(windows), allow(dead_code))]
fn decode_bounded_jpeg_bytes_for_ocr(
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
        .map_err(|e| format!("Failed to inspect {context_label} for OCR: {e}"))?;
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
        .map_err(|e| format!("Failed to decode {context_label} for OCR: {e}"))?;
    let orientation = container_orientation.unwrap_or(exif_orientation);
    image.apply_orientation(orientation);
    Ok(image)
}

/// Decodes an image for OCR within LightFrame's `image_resource_policy`, applying EXIF
/// orientation and supporting bounded RAW embedded previews and Windows native (WIC) formats.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn decode_image_for_ocr(source_path: &Path) -> Result<DynamicImage, String> {
    let operation = OperationClass::Crop;

    if crate::raw_preview::is_bounded_raw(source_path) {
        let (bytes, container_orientation) =
            crate::raw_preview::embedded_preview(source_path, operation)?;
        return decode_bounded_jpeg_bytes_for_ocr(
            &bytes,
            operation,
            container_orientation,
            "RAW preview",
        );
    }

    if crate::native_codecs::should_prefer_native_preview(source_path) {
        match crate::native_codecs::generate_preview_jpeg(source_path, MAX_OCR_IMAGE_DIMENSION) {
            Ok(bytes) => {
                return decode_bounded_jpeg_bytes_for_ocr(&bytes, operation, None, "native image");
            }
            Err(crate::native_codecs::NativeError::Policy(policy_err)) => {
                return Err(format!("Image exceeds safe OCR memory limits: {policy_err}"));
            }
            Err(crate::native_codecs::NativeError::Codec(_)) => {
                // Fall through to Rust image decoder below.
            }
        }
    }

    let source = image_resource_policy::ImageSource::open(source_path, operation)
        .map_err(|e| format!("Failed to open image for OCR: {e}"))?;
    let mut decoder = match image_resource_policy::decoder_for_source(&source, operation) {
        Ok(decoder) => decoder,
        Err(err) => {
            // Only fall back to Windows native WIC for unsupported codec formats, never for
            // policy, limits, I/O, or corrupt decoding errors.
            if matches!(err, image::ImageError::Unsupported(_)) {
                match crate::native_codecs::generate_preview_jpeg(
                    source_path,
                    MAX_OCR_IMAGE_DIMENSION,
                ) {
                    Ok(bytes) => {
                        return decode_bounded_jpeg_bytes_for_ocr(
                            &bytes,
                            operation,
                            None,
                            "native image",
                        );
                    }
                    Err(crate::native_codecs::NativeError::Policy(policy_err)) => {
                        return Err(format!("Image exceeds safe OCR memory limits: {policy_err}"));
                    }
                    Err(crate::native_codecs::NativeError::Codec(_)) => {}
                }
            }
            return Err(format!("Failed to inspect image for OCR: {err}"));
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
    .map_err(|e| format!("Image exceeds safe OCR memory limits: {e}"))?;
    let orientation = decoder
        .orientation()
        .map_err(|e| format!("Failed to read EXIF orientation for OCR: {e}"))?;
    let mut image = DynamicImage::from_decoder(decoder)
        .map_err(|e| format!("Failed to decode image for OCR: {e}"))?;
    image.apply_orientation(orientation);
    Ok(image)
}

/// Prepares an image for `Windows.Media.Ocr`: downscales proportionally with
/// `FilterType::Triangle` only if width or height exceeds `max_dimension`
/// (preserving aspect ratio and clamping dimensions to `>= 1`), then converts
/// RGBA8 pixels into BGRA8 (`[B, G, R, A]`) byte order.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn prepare_ocr_bitmap(image: &DynamicImage, max_dimension: u32) -> (u32, u32, Vec<u8>) {
    let max_dim = max_dimension.max(1);
    let (width, height) = image.dimensions();

    let rgba = if width > max_dim || height > max_dim {
        let scale = (max_dim as f64 / width as f64).min(max_dim as f64 / height as f64);
        let target_w = ((width as f64 * scale).round() as u32).clamp(1, max_dim);
        let target_h = ((height as f64 * scale).round() as u32).clamp(1, max_dim);
        image.resize_exact(target_w, target_h, FilterType::Triangle).to_rgba8()
    } else {
        image.to_rgba8()
    };

    let out_w = rgba.width();
    let out_h = rgba.height();
    let mut bgra = rgba.into_raw();
    for pixel in bgra.as_chunks_mut::<4>().0 {
        pixel.swap(0, 2);
    }

    (out_w, out_h, bgra)
}

/// Trims each recognized line, drops blank lines, and joins them with `\n`.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn format_ocr_lines<S: AsRef<str>>(lines: &[S]) -> String {
    lines
        .iter()
        .map(|line| line.as_ref().trim())
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}

/// Formats a concise user-facing summary message for an OCR result.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn summarize_ocr_result(text: &str) -> String {
    if text.is_empty() {
        return "No text found in image".to_string();
    }
    match text.lines().count() {
        0 => "No text found in image".to_string(),
        1 => "Copied 1 line of text".to_string(),
        count => format!("Copied {count} lines of text"),
    }
}

pub fn run_extract_text_job(
    target_path: PathBuf,
    operation: Option<Operation>,
    handle: AiJobHandle,
) {
    if handle.is_cancelled() {
        handle.finish_cancelled(Some("Text extraction cancelled".to_string()));
        return;
    }

    #[cfg(windows)]
    {
        run_extract_text_windows(target_path, operation, handle);
    }

    #[cfg(not(windows))]
    {
        let _ = (target_path, operation);
        handle.finish_failed("Local OCR is only available on Windows.");
    }
}

#[cfg(windows)]
struct WinRtApartmentGuard {
    should_uninitialize: bool,
}

#[cfg(windows)]
impl WinRtApartmentGuard {
    fn init_multithreaded() -> Result<Self, String> {
        use windows::Win32::Foundation::RPC_E_CHANGED_MODE;
        use windows::Win32::System::WinRT::{RoInitialize, RO_INIT_MULTITHREADED};

        // SAFETY: Initializing the WinRT multithreaded apartment on this dedicated
        // worker thread. `RoUninitialize` is only called on drop when `RoInitialize`
        // succeeded (S_OK or S_FALSE).
        match unsafe { RoInitialize(RO_INIT_MULTITHREADED) } {
            Ok(()) => Ok(Self { should_uninitialize: true }),
            Err(err) if err.code() == RPC_E_CHANGED_MODE => Ok(Self { should_uninitialize: false }),
            Err(err) => Err(format!("Failed to initialize Windows Runtime for OCR: {err}")),
        }
    }
}

#[cfg(windows)]
impl Drop for WinRtApartmentGuard {
    fn drop(&mut self) {
        if self.should_uninitialize {
            use windows::Win32::System::WinRT::RoUninitialize;
            // SAFETY: Paired with a successful `RoInitialize` call on the same thread.
            unsafe {
                RoUninitialize();
            }
        }
    }
}

#[cfg(windows)]
fn run_extract_text_windows(
    target_path: PathBuf,
    operation: Option<Operation>,
    handle: AiJobHandle,
) {
    use std::time::Duration;
    use windows::Graphics::Imaging::{BitmapPixelFormat, SoftwareBitmap};
    use windows::Media::Ocr::OcrEngine;
    use windows::Storage::Streams::DataWriter;

    const ASYNC_STATUS_COMPLETED: i32 = 1;
    const ASYNC_STATUS_CANCELED: i32 = 2;
    const ASYNC_STATUS_ERROR: i32 = 3;

    let _winrt_guard = match WinRtApartmentGuard::init_multithreaded() {
        Ok(guard) => guard,
        Err(err) => {
            handle.finish_failed(err);
            return;
        }
    };

    let engine = match OcrEngine::TryCreateFromUserProfileLanguages() {
        Ok(engine) => engine,
        Err(err) => {
            handle.finish_failed(format!(
                "Windows OCR is unavailable for your installed language packs ({err}). Install a Windows language pack with OCR support in Windows Settings."
            ));
            return;
        }
    };

    let max_dim = OcrEngine::MaxImageDimension()
        .unwrap_or(MAX_OCR_IMAGE_DIMENSION)
        .min(MAX_OCR_IMAGE_DIMENSION);

    if handle.is_cancelled() {
        handle.finish_cancelled(Some("Text extraction cancelled".to_string()));
        return;
    }

    let (width, height, bgra) = {
        handle.update_progress("Reading image", 0, 1, None);
        let decoded = match crate::authority::run_captured(operation, || {
            decode_image_for_ocr(&target_path)
        }) {
            Ok(img) => img,
            Err(err) => {
                handle.finish_failed(err);
                return;
            }
        };

        if handle.is_cancelled() {
            handle.finish_cancelled(Some("Text extraction cancelled".to_string()));
            return;
        }

        handle.update_progress("Preparing image", 0, 1, None);
        prepare_ocr_bitmap(&decoded, max_dim)
    };

    if handle.is_cancelled() {
        handle.finish_cancelled(Some("Text extraction cancelled".to_string()));
        return;
    }

    let bitmap = {
        let result = (|| -> windows::core::Result<SoftwareBitmap> {
            let writer = DataWriter::new()?;
            writer.WriteBytes(&bgra)?;
            let buffer = writer.DetachBuffer()?;
            SoftwareBitmap::CreateCopyFromBuffer(
                &buffer,
                BitmapPixelFormat::Bgra8,
                width as i32,
                height as i32,
            )
        })();
        drop(bgra);
        match result {
            Ok(bmp) => bmp,
            Err(err) => {
                handle.finish_failed(format!("Failed to prepare OCR bitmap: {err}"));
                return;
            }
        }
    };

    if handle.is_cancelled() {
        handle.finish_cancelled(Some("Text extraction cancelled".to_string()));
        return;
    }

    handle.update_progress("Recognizing text", 0, 1, None);
    let op = match engine.RecognizeAsync(&bitmap) {
        Ok(op) => op,
        Err(err) => {
            handle.finish_failed(format!("Failed to start Windows OCR: {err}"));
            return;
        }
    };

    loop {
        if handle.is_cancelled() {
            let _ = op.Cancel();
            handle.finish_cancelled(Some("Text extraction cancelled".to_string()));
            return;
        }

        match op.Status().map(|status| status.0) {
            Ok(ASYNC_STATUS_COMPLETED) => break,
            Ok(ASYNC_STATUS_CANCELED) => {
                handle.finish_cancelled(Some("Text extraction cancelled".to_string()));
                return;
            }
            Ok(ASYNC_STATUS_ERROR) => {
                let err_msg = op
                    .ErrorCode()
                    .map(|hr| windows::core::Error::from(hr).to_string())
                    .unwrap_or_else(|e| e.to_string());
                handle.finish_failed(format!("Windows OCR failed: {err_msg}"));
                return;
            }
            Ok(_) => {
                std::thread::sleep(Duration::from_millis(15));
            }
            Err(err) => {
                handle.finish_failed(format!("Failed to poll Windows OCR status: {err}"));
                return;
            }
        }
    }

    if handle.is_cancelled() {
        handle.finish_cancelled(Some("Text extraction cancelled".to_string()));
        return;
    }

    let lines = match (|| -> windows::core::Result<Vec<String>> {
        let result = op.GetResults()?;
        let ocr_lines = result.Lines()?;
        let mut collected = Vec::new();
        for line in ocr_lines {
            collected.push(line.Text()?.to_string_lossy());
        }
        Ok(collected)
    })() {
        Ok(lines) => lines,
        Err(err) => {
            handle.finish_failed(format!("Failed to read Windows OCR results: {err}"));
            return;
        }
    };

    let formatted = format_ocr_lines(&lines);

    if handle.is_cancelled() {
        handle.finish_cancelled(Some("Text extraction cancelled".to_string()));
        return;
    }

    if !formatted.is_empty() {
        let copy_res = copy_with_bounded_retry(
            CLIPBOARD_RETRY_ATTEMPTS,
            Duration::from_millis(CLIPBOARD_RETRY_BASE_DELAY_MS),
            || handle.is_cancelled(),
            || -> Result<(), String> {
                let mut clipboard = arboard::Clipboard::new()
                    .map_err(|err| format!("Failed to access clipboard: {err}"))?;
                clipboard
                    .set_text(formatted.clone())
                    .map_err(|err| format!("Failed to copy extracted text to clipboard: {err}"))
            },
        );
        match copy_res {
            Ok(()) => {}
            Err(err) if err == "AI_JOB_CANCELLED" => {
                handle.finish_cancelled(Some("Text extraction cancelled".to_string()));
                return;
            }
            Err(err) => {
                handle.finish_failed(err);
                return;
            }
        }
    }

    let summary = summarize_ocr_result(&formatted);
    handle.complete_with_text(summary, formatted);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::job_manager::AiJobManager;
    use crate::ai::{AiJobKind, AiJobStatus};
    use image::{Rgba, RgbaImage};

    #[test]
    fn prepare_ocr_bitmap_converts_rgba_to_bgra_without_resizing_within_bounds() {
        let mut img = RgbaImage::new(2, 1);
        img.put_pixel(0, 0, Rgba([10, 20, 30, 255]));
        img.put_pixel(1, 0, Rgba([100, 150, 200, 128]));

        let (w, h, bgra) = prepare_ocr_bitmap(&DynamicImage::ImageRgba8(img), 100);
        assert_eq!((w, h), (2, 1));
        assert_eq!(bgra, vec![30, 20, 10, 255, 200, 150, 100, 128]);
    }

    #[test]
    fn prepare_ocr_bitmap_downscales_preserving_aspect_ratio() {
        let img = DynamicImage::ImageRgba8(RgbaImage::new(400, 200));
        let (w, h, bgra) = prepare_ocr_bitmap(&img, 100);
        assert_eq!((w, h), (100, 50));
        assert_eq!(bgra.len(), (100 * 50 * 4) as usize);

        let tall = DynamicImage::ImageRgba8(RgbaImage::new(20, 400));
        let (tw, th, _) = prepare_ocr_bitmap(&tall, 100);
        assert_eq!((tw, th), (5, 100));
    }

    #[test]
    fn format_ocr_lines_trims_drops_blanks_and_joins() {
        let lines = vec!["  Hello world  ", "", "   ", "\tSecond line\r\n", "Third"];
        assert_eq!(format_ocr_lines(&lines), "Hello world\nSecond line\nThird");

        let empty: Vec<&str> = vec!["   ", "\t"];
        assert_eq!(format_ocr_lines(&empty), "");
    }

    #[test]
    fn summarize_ocr_result_formats_counts() {
        assert_eq!(summarize_ocr_result(""), "No text found in image");
        assert_eq!(summarize_ocr_result("Single line"), "Copied 1 line of text");
        assert_eq!(summarize_ocr_result("Line 1\nLine 2\nLine 3"), "Copied 3 lines of text");
    }

    #[test]
    fn pre_cancelled_extract_text_job_finishes_cancelled() {
        let manager = AiJobManager::default();
        let handle = manager
            .try_start_job(
                AiJobKind::ExtractText,
                "Preparing text extraction",
                1,
                None,
                None,
                None,
                None,
            )
            .expect("job should start");
        let job_id = handle.job_id().to_string();
        assert!(manager.cancel_job(&job_id));

        run_extract_text_job(PathBuf::from("nonexistent.png"), None, handle);

        assert!(!manager.has_active_job());
        let jobs = manager.list_jobs();
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].status, AiJobStatus::Cancelled);
        assert_eq!(jobs[0].kind, AiJobKind::ExtractText);
        assert!(jobs[0].extracted_text.is_none());
    }

    #[test]
    fn decode_image_for_ocr_applies_exif_orientation() {
        use image::codecs::jpeg::JpegEncoder;
        use image::{ExtendedColorType, Rgb, RgbImage};
        use tempfile::tempdir;

        // Create a 16x8 landscape image with a red left half and blue right half.
        let mut img = RgbImage::new(16, 8);
        for y in 0..8 {
            for x in 0..16 {
                let pixel = if x < 8 { Rgb([240, 20, 20]) } else { Rgb([20, 20, 240]) };
                img.put_pixel(x, y, pixel);
            }
        }

        let mut jpeg_bytes = Vec::new();
        JpegEncoder::new_with_quality(&mut jpeg_bytes, 95)
            .encode(img.as_raw(), 16, 8, ExtendedColorType::Rgb8)
            .expect("encode jpeg");

        // Inject minimal APP1 EXIF segment with Orientation = 6 (Rotate 90 CW).
        // After 90 CW rotation, 16x8 becomes 8x16, and the red left half becomes the top half.
        let exif_app1: &[u8] = &[
            0xFF, 0xE1, // APP1 marker
            0x00, 0x22, // length = 34 bytes (including these 2 bytes)
            b'E', b'x', b'i', b'f', 0x00, 0x00, // Exif\0\0
            b'M', b'M', // Big-endian TIFF
            0x00, 0x2A, // TIFF magic 42
            0x00, 0x00, 0x00, 0x08, // IFD0 offset = 8
            0x00, 0x01, // 1 IFD entry
            0x01, 0x12, // Tag 0x0112 = Orientation
            0x00, 0x03, // Type SHORT
            0x00, 0x00, 0x00, 0x01, // Count 1
            0x00, 0x06, 0x00, 0x00, // Value 6 (Rotate 90 CW)
            0x00, 0x00, 0x00, 0x00, // Next IFD offset = 0
        ];
        assert_eq!(&jpeg_bytes[0..2], &[0xFF, 0xD8]);
        let mut oriented_jpeg = Vec::with_capacity(jpeg_bytes.len() + exif_app1.len());
        oriented_jpeg.extend_from_slice(&jpeg_bytes[0..2]);
        oriented_jpeg.extend_from_slice(exif_app1);
        oriented_jpeg.extend_from_slice(&jpeg_bytes[2..]);

        let dir = tempdir().unwrap();
        let path = dir.path().join("rotated.jpg");
        std::fs::write(&path, &oriented_jpeg).unwrap();

        let decoded = decode_image_for_ocr(&path).expect("should decode oriented JPEG");
        assert_eq!(decoded.dimensions(), (8, 16));
        let top_px = decoded.to_rgb8().get_pixel(4, 2).0;
        let bottom_px = decoded.to_rgb8().get_pixel(4, 13).0;
        assert!(top_px[0] > 180 && top_px[2] < 80, "expected red top half, got {top_px:?}");
        assert!(
            bottom_px[2] > 180 && bottom_px[0] < 80,
            "expected blue bottom half, got {bottom_px:?}"
        );
    }

    #[test]
    fn decode_image_for_ocr_rejects_policy_violating_dimensions() {
        use tempfile::tempdir;

        // Minimal PNG signature + IHDR claiming 50000x50000 RGB8 (well above Crop policy limits).
        let mut png = Vec::new();
        png.extend_from_slice(&[137, 80, 78, 71, 13, 10, 26, 10]); // PNG signature
        png.extend_from_slice(&13u32.to_be_bytes()); // IHDR length
        let mut ihdr = Vec::with_capacity(17);
        ihdr.extend_from_slice(b"IHDR");
        ihdr.extend_from_slice(&50_000u32.to_be_bytes()); // width
        ihdr.extend_from_slice(&50_000u32.to_be_bytes()); // height
        ihdr.extend_from_slice(&[8, 2, 0, 0, 0]); // 8-bit RGB
        let crc = crc32_ieee(&ihdr);
        png.extend_from_slice(&ihdr);
        png.extend_from_slice(&crc.to_be_bytes());
        png.extend_from_slice(&0u32.to_be_bytes());
        png.extend_from_slice(b"IEND");
        png.extend_from_slice(&crc32_ieee(b"IEND").to_be_bytes());

        let dir = tempdir().unwrap();
        let path = dir.path().join("bomb.png");
        std::fs::write(&path, &png).unwrap();

        let err = decode_image_for_ocr(&path).expect_err("oversized image must be rejected");
        assert!(
            err.contains("limits") || err.contains("dimension") || err.contains("exceeds"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn decode_bounded_jpeg_bytes_for_ocr_prefers_container_orientation_over_embedded_exif() {
        use image::codecs::jpeg::JpegEncoder;
        use image::{ExtendedColorType, Rgb, RgbImage};

        let img = RgbImage::from_pixel(16, 8, Rgb([200, 100, 50]));
        let mut jpeg_bytes = Vec::new();
        JpegEncoder::new_with_quality(&mut jpeg_bytes, 90)
            .encode(img.as_raw(), 16, 8, ExtendedColorType::Rgb8)
            .expect("encode jpeg");

        // Embed EXIF Orientation = 6 (90 CW) inside the JPEG bytes.
        let exif_app1: &[u8] = &[
            0xFF, 0xE1, 0x00, 0x22, b'E', b'x', b'i', b'f', 0x00, 0x00, b'M', b'M', 0x00, 0x2A,
            0x00, 0x00, 0x00, 0x08, 0x00, 0x01, 0x01, 0x12, 0x00, 0x03, 0x00, 0x00, 0x00, 0x01,
            0x00, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        ];
        let mut embedded = Vec::with_capacity(jpeg_bytes.len() + exif_app1.len());
        embedded.extend_from_slice(&jpeg_bytes[0..2]);
        embedded.extend_from_slice(exif_app1);
        embedded.extend_from_slice(&jpeg_bytes[2..]);

        // Container IFD0 Orientation = 1 (NoTransforms) must take precedence over stale embedded EXIF 6.
        let decoded = decode_bounded_jpeg_bytes_for_ocr(
            &embedded,
            OperationClass::Crop,
            Some(image::metadata::Orientation::NoTransforms),
            "RAW preview",
        )
        .expect("should decode with container orientation precedence");
        assert_eq!(decoded.dimensions(), (16, 8));
    }

    #[test]
    fn decode_image_for_ocr_rejects_crop_dimension_limit_without_wic_fallback() {
        use image::{ExtendedColorType, ImageEncoder};
        use tempfile::tempdir;

        // 40_000 x 16 valid PNG: exceeds OperationClass::Crop max_dimension (32_768)
        // but is within OperationClass::Preview max_dimension (65_535).
        // Must be rejected cleanly without falling through to Windows WIC.
        let dir = tempdir().unwrap();
        let path = dir.path().join("wide_crop_limit.png");
        let file = std::fs::File::create(&path).unwrap();
        let pixels = vec![128u8; 40_000 * 16];
        image::codecs::png::PngEncoder::new(file)
            .write_image(&pixels, 40_000, 16, ExtendedColorType::L8)
            .expect("encode wide png");

        let err = decode_image_for_ocr(&path)
            .expect_err("40000x16 PNG must be rejected by Crop policy without WIC fallback");
        assert!(
            err.contains("limits") || err.contains("dimension") || err.contains("exceeds"),
            "unexpected error: {err}"
        );
    }

    #[test]
    fn copy_with_bounded_retry_recovers_from_transient_busy_and_honors_cancellation() {
        use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
        use std::time::Duration;

        // Succeeds after 2 transient clipboard-busy errors.
        let attempts = AtomicUsize::new(0);
        let ok = copy_with_bounded_retry(
            5,
            Duration::ZERO,
            || false,
            || {
                let n = attempts.fetch_add(1, Ordering::SeqCst);
                if n < 2 {
                    Err("ClipboardOccupied")
                } else {
                    Ok(())
                }
            },
        );
        assert!(ok.is_ok());
        assert_eq!(attempts.load(Ordering::SeqCst), 3);

        // Exhausts bounded retries cleanly.
        let exhausted_attempts = AtomicUsize::new(0);
        let err = copy_with_bounded_retry(
            3,
            Duration::ZERO,
            || false,
            || {
                exhausted_attempts.fetch_add(1, Ordering::SeqCst);
                Err::<(), _>("ClipboardOccupied")
            },
        )
        .expect_err("should fail after max attempts");
        assert_eq!(exhausted_attempts.load(Ordering::SeqCst), 3);
        assert_eq!(err, "ClipboardOccupied");

        // Stops immediately when cancelled.
        let cancel = AtomicBool::new(true);
        let cancel_attempts = AtomicUsize::new(0);
        let cancel_err = copy_with_bounded_retry(
            5,
            Duration::ZERO,
            || cancel.load(Ordering::SeqCst),
            || {
                cancel_attempts.fetch_add(1, Ordering::SeqCst);
                Ok::<(), &str>(())
            },
        )
        .expect_err("cancelled retry must abort immediately");
        assert_eq!(cancel_err, "AI_JOB_CANCELLED");
        assert_eq!(cancel_attempts.load(Ordering::SeqCst), 0);
    }

    fn crc32_ieee(data: &[u8]) -> u32 {
        let mut crc = 0xFFFF_FFFFu32;
        for &byte in data {
            crc ^= u32::from(byte);
            for _ in 0..8 {
                if crc & 1 != 0 {
                    crc = (crc >> 1) ^ 0xEDB8_8320;
                } else {
                    crc >>= 1;
                }
            }
        }
        !crc
    }
}
