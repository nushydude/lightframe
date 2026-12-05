//! Offline, CPU-only, cancellable local OCR ("Copy text from image") using
//! Windows native `Windows.Media.Ocr`.

use super::job_manager::AiJobHandle;
use image::imageops::FilterType;
use image::{DynamicImage, GenericImageView};
use std::path::PathBuf;

#[cfg_attr(not(windows), allow(dead_code))]
pub const MAX_OCR_IMAGE_DIMENSION: u32 = 4096;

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

pub fn run_extract_text_job(target_path: PathBuf, handle: AiJobHandle) {
    if handle.is_cancelled() {
        handle.finish_cancelled(Some("Text extraction cancelled".to_string()));
        return;
    }

    #[cfg(windows)]
    {
        run_extract_text_windows(target_path, handle);
    }

    #[cfg(not(windows))]
    {
        let _ = target_path;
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
fn run_extract_text_windows(target_path: PathBuf, handle: AiJobHandle) {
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
        let decoded = match image::open(&target_path) {
            Ok(img) => img,
            Err(err) => {
                handle.finish_failed(format!("Failed to decode image for OCR: {err}"));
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
        let mut clipboard = match arboard::Clipboard::new() {
            Ok(clipboard) => clipboard,
            Err(err) => {
                handle.finish_failed(format!("Failed to access clipboard: {err}"));
                return;
            }
        };
        if let Err(err) = clipboard.set_text(formatted.clone()) {
            handle.finish_failed(format!("Failed to copy extracted text to clipboard: {err}"));
            return;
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
            .try_start_job(AiJobKind::ExtractText, "Preparing text extraction", 1, None, None, None)
            .expect("job should start");
        let job_id = handle.job_id().to_string();
        assert!(manager.cancel_job(&job_id));

        run_extract_text_job(PathBuf::from("nonexistent.png"), handle);

        assert!(!manager.has_active_job());
        let jobs = manager.list_jobs();
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].status, AiJobStatus::Cancelled);
        assert_eq!(jobs[0].kind, AiJobKind::ExtractText);
        assert!(jobs[0].extracted_text.is_none());
    }
}
