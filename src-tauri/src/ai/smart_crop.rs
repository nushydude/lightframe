//! CPU-only AI Smart Crop Suggestions pipeline.
//!
//! Uses LightFrame's local YuNet CPU face detector when installed to frame portraits
//! and group shots with natural rule-of-thirds headroom (~35% vertical eye-line) while
//! keeping detected faces unclipped. When YuNet is not installed or no faces are found,
//! seamlessly falls back to a pure-Rust Sobel-gradient + local luminance contrast
//! saliency centroid over a downsampled grayscale grid (zero downloads required).

use super::faces::{
    apply_nms, unletterbox_to_normalized, YuNetFaceDetector, DEFAULT_FACE_NMS_IOU_THRESHOLD,
    DEFAULT_FACE_SCORE_THRESHOLD,
};
use super::job_manager::{recommended_intra_op_threads, AiJobHandle};
use super::model_manager::{face_model_file_path, is_face_detection_ready, runtime_file_path};
use super::similarity::{
    load_bounded_preview, should_retain_session_cache, AI_ANALYSIS_PREVIEW_MAX_DIM,
};
use super::SmartCropSuggestion;
use crate::authority::{run_captured, Operation};
use crate::thumbnails::oriented_image_dimensions;
use image::imageops::FilterType;
use image::DynamicImage;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

const SALIENCY_MAX_DIM: u32 = 96;
const HEADROOM_EYE_LINE: f32 = 0.35;
const MIN_CROP_DIM: f32 = 0.05;
const FREE_SUBJECT_SCALE: f32 = 0.85;
const FACE_FREE_PADDING_FACTOR: f32 = 1.25;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct NormalizedBox {
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct FocalAnchor {
    pub cx: f32,
    pub cy: f32,
    pub union_box: Option<NormalizedBox>,
    pub strategy: &'static str,
}

/// Computes a face-aware focal anchor from normalized `[0.0, 1.0]` face bounding boxes.
/// Returns `None` if no valid finite face boxes are provided.
pub fn compute_face_anchor(faces: &[NormalizedBox]) -> Option<FocalAnchor> {
    let mut min_x = f32::INFINITY;
    let mut min_y = f32::INFINITY;
    let mut max_x = f32::NEG_INFINITY;
    let mut max_y = f32::NEG_INFINITY;

    for face in faces {
        if !face.x.is_finite()
            || !face.y.is_finite()
            || !face.width.is_finite()
            || !face.height.is_finite()
            || face.width <= 0.0
            || face.height <= 0.0
        {
            continue;
        }
        let x1 = face.x.clamp(0.0, 1.0);
        let y1 = face.y.clamp(0.0, 1.0);
        let x2 = (face.x + face.width).clamp(0.0, 1.0);
        let y2 = (face.y + face.height).clamp(0.0, 1.0);
        if x2 <= x1 || y2 <= y1 {
            continue;
        }
        min_x = min_x.min(x1);
        min_y = min_y.min(y1);
        max_x = max_x.max(x2);
        max_y = max_y.max(y2);
    }

    if !min_x.is_finite() || !min_y.is_finite() || max_x <= min_x || max_y <= min_y {
        return None;
    }

    let union_box =
        NormalizedBox { x: min_x, y: min_y, width: max_x - min_x, height: max_y - min_y };
    Some(FocalAnchor {
        cx: ((min_x + max_x) * 0.5).clamp(0.0, 1.0),
        cy: ((min_y + max_y) * 0.5).clamp(0.0, 1.0),
        union_box: Some(union_box),
        strategy: "face",
    })
}

/// Pure-Rust Sobel-gradient + local luminance contrast saliency centroid over a lightweight
/// downsampled grayscale grid (`<= 96px` max dimension).
/// Returns `None` if cancelled via `cancelled`.
pub fn compute_saliency_anchor(
    image: &DynamicImage,
    cancelled: Option<&AtomicBool>,
) -> Option<FocalAnchor> {
    if cancelled.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
        return None;
    }

    let src_w = image.width();
    let src_h = image.height();
    if src_w == 0 || src_h == 0 {
        return Some(FocalAnchor { cx: 0.5, cy: 0.5, union_box: None, strategy: "saliency" });
    }

    let max_side = src_w.max(src_h);
    let (grid_w, grid_h) = if max_side > SALIENCY_MAX_DIM {
        let scale = SALIENCY_MAX_DIM as f32 / max_side as f32;
        (
            ((src_w as f32 * scale).round() as u32).clamp(1, SALIENCY_MAX_DIM),
            ((src_h as f32 * scale).round() as u32).clamp(1, SALIENCY_MAX_DIM),
        )
    } else {
        (src_w, src_h)
    };

    let gray = image.resize_exact(grid_w, grid_h, FilterType::Triangle).into_luma8();
    let w = gray.width() as usize;
    let h = gray.height() as usize;
    if w < 3 || h < 3 {
        return Some(FocalAnchor { cx: 0.5, cy: 0.5, union_box: None, strategy: "saliency" });
    }

    let raw = gray.as_raw();
    let total_pixels = (w * h) as f32;
    let mean_luma = raw.iter().map(|&p| f32::from(p)).sum::<f32>() / total_pixels;

    let mut sum_w = 0.0_f64;
    let mut sum_wx = 0.0_f64;
    let mut sum_wy = 0.0_f64;

    for y in 1..(h - 1) {
        if cancelled.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
            return None;
        }
        let row_above = (y - 1) * w;
        let row_curr = y * w;
        let row_below = (y + 1) * w;
        let ny = (y as f64 + 0.5) / h as f64;

        for x in 1..(w - 1) {
            let tl = f32::from(raw[row_above + x - 1]);
            let tc = f32::from(raw[row_above + x]);
            let tr = f32::from(raw[row_above + x + 1]);
            let ml = f32::from(raw[row_curr + x - 1]);
            let mc = f32::from(raw[row_curr + x]);
            let mr = f32::from(raw[row_curr + x + 1]);
            let bl = f32::from(raw[row_below + x - 1]);
            let bc = f32::from(raw[row_below + x]);
            let br = f32::from(raw[row_below + x + 1]);

            let gx = -tl + tr - 2.0 * ml + 2.0 * mr - bl + br;
            let gy = -tl - 2.0 * tc - tr + bl + 2.0 * bc + br;
            let grad = (gx * gx + gy * gy).sqrt() / 1020.0;
            let contrast = (mc - mean_luma).abs() / 255.0;

            let combined = 0.7 * grad + 0.3 * contrast;
            let energy = f64::from(combined * combined);
            if energy.is_finite() && energy > 1e-6 {
                let nx = (x as f64 + 0.5) / w as f64;
                sum_w += energy;
                sum_wx += energy * nx;
                sum_wy += energy * ny;
            }
        }
    }

    let (cx, cy) = if sum_w.is_finite() && sum_w > 1e-6 {
        ((sum_wx / sum_w).clamp(0.0, 1.0) as f32, (sum_wy / sum_w).clamp(0.0, 1.0) as f32)
    } else {
        (0.5, 0.5)
    };

    Some(FocalAnchor { cx, cy, union_box: None, strategy: "saliency" })
}

fn safe_clamp(value: f32, lo: f32, hi: f32) -> f32 {
    if !value.is_finite() {
        return lo;
    }
    if lo <= hi {
        value.clamp(lo, hi)
    } else {
        lo
    }
}

/// Computes a single clamped `SmartCropSuggestion` preserving exact pixel-space aspect ratio
/// (`(width * img_w) / (height * img_h) ≈ target_ratio`) when `target_ratio` is `Some`.
pub fn compute_crop_for_preset(
    img_w: u32,
    img_h: u32,
    anchor: &FocalAnchor,
    preset: &str,
    label: &str,
    target_ratio: Option<f32>,
) -> SmartCropSuggestion {
    let iw = img_w.max(1) as f32;
    let ih = img_h.max(1) as f32;
    let img_aspect = iw / ih;

    let (norm_w, norm_h) = match target_ratio {
        Some(ratio) if ratio.is_finite() && ratio > 0.0 => {
            if img_aspect >= ratio {
                let w = (ratio / img_aspect).clamp(MIN_CROP_DIM, 1.0);
                (w, 1.0_f32)
            } else {
                let h = (img_aspect / ratio).clamp(MIN_CROP_DIM, 1.0);
                (1.0_f32, h)
            }
        }
        _ => {
            let mut w = FREE_SUBJECT_SCALE;
            let mut h = FREE_SUBJECT_SCALE;
            if let Some(u) = anchor.union_box {
                w = w.max((u.width * FACE_FREE_PADDING_FACTOR).min(1.0));
                h = h.max((u.height * FACE_FREE_PADDING_FACTOR).min(1.0));
            }
            (w.clamp(MIN_CROP_DIM, 1.0), h.clamp(MIN_CROP_DIM, 1.0))
        }
    };

    let max_x = (1.0 - norm_w).max(0.0);
    let max_y = (1.0 - norm_h).max(0.0);

    let mut x = safe_clamp(anchor.cx - norm_w * 0.5, 0.0, max_x);
    let eye_line = if anchor.strategy == "face" { HEADROOM_EYE_LINE } else { 0.5 };
    let mut y = safe_clamp(anchor.cy - norm_h * eye_line, 0.0, max_y);

    // Keep detected faces unclipped inside the crop rect whenever they fit.
    if let Some(u) = anchor.union_box {
        if u.width <= norm_w {
            let min_allowed_x = (u.x + u.width - norm_w).max(0.0);
            let max_allowed_x = u.x.min(max_x);
            if min_allowed_x <= max_allowed_x {
                x = safe_clamp(x, min_allowed_x, max_allowed_x);
            }
        }
        if u.height <= norm_h {
            let min_allowed_y = (u.y + u.height - norm_h).max(0.0);
            let max_allowed_y = u.y.min(max_y);
            if min_allowed_y <= max_allowed_y {
                y = safe_clamp(y, min_allowed_y, max_allowed_y);
            }
        }
    }

    x = safe_clamp(x, 0.0, max_x);
    y = safe_clamp(y, 0.0, max_y);
    let width = safe_clamp(norm_w, MIN_CROP_DIM.min(1.0 - x), 1.0 - x);
    let height = safe_clamp(norm_h, MIN_CROP_DIM.min(1.0 - y), 1.0 - y);

    SmartCropSuggestion {
        preset: preset.to_string(),
        label: label.to_string(),
        x,
        y,
        width,
        height,
        strategy: anchor.strategy.to_string(),
    }
}

/// Generates clamped smart-crop suggestions for `"1:1"`, `"4:3"`, `"3:2"`, `"16:9"`, and `"free"`.
pub fn generate_smart_crop_suggestions(
    img_w: u32,
    img_h: u32,
    anchor: &FocalAnchor,
) -> Vec<SmartCropSuggestion> {
    const PRESETS: [(&str, &str, Option<f32>); 5] = [
        ("1:1", "1:1", Some(1.0)),
        ("4:3", "4:3", Some(4.0 / 3.0)),
        ("3:2", "3:2", Some(3.0 / 2.0)),
        ("16:9", "16:9", Some(16.0 / 9.0)),
        ("free", "Subject", None),
    ];

    PRESETS
        .iter()
        .map(|&(preset, label, ratio)| {
            compute_crop_for_preset(img_w, img_h, anchor, preset, label, ratio)
        })
        .collect()
}

/// Runs the CPU Smart Crop Suggestions job on the worker thread.
pub fn run_suggest_smart_crops_job(
    app_cache_dir: &Path,
    target_path: PathBuf,
    performance_mode: &str,
    operation: Option<Operation>,
    handle: AiJobHandle,
) {
    if handle.is_cancelled() {
        handle.finish_cancelled(Some("Smart crop cancelled.".to_string()));
        return;
    }

    handle.update_progress(
        "Loading image",
        0,
        1,
        Some("Loading preview for smart crop…".to_string()),
    );

    let preview_cache_dir = app_cache_dir.join("previews");
    let (preview_image, source_dimensions) = match run_captured(operation, || {
        let preview =
            load_bounded_preview(&target_path, &preview_cache_dir, AI_ANALYSIS_PREVIEW_MAX_DIM)?;
        let exact_dims =
            oriented_image_dimensions(&target_path).unwrap_or((preview.width(), preview.height()));
        Ok((preview, exact_dims))
    }) {
        Ok(res) => res,
        Err(err) => {
            handle.finish_failed(format!("Could not decode image for smart crop: {err}"));
            return;
        }
    };

    if handle.is_cancelled() {
        drop(preview_image);
        handle.finish_cancelled(Some("Smart crop cancelled.".to_string()));
        return;
    }

    let (img_w, img_h) = source_dimensions;
    let mut face_anchor: Option<FocalAnchor> = None;

    if is_face_detection_ready(app_cache_dir) {
        let runtime_path = runtime_file_path(app_cache_dir);
        let face_model_path = face_model_file_path(app_cache_dir);
        let intra_op_threads = recommended_intra_op_threads(performance_mode);
        let retain_session = should_retain_session_cache(performance_mode);

        handle.update_progress(
            "Detecting faces",
            0,
            1,
            Some("Checking for faces with YuNet…".to_string()),
        );

        if let Ok(mut detector) =
            YuNetFaceDetector::load_cpu(&runtime_path, &face_model_path, intra_op_threads)
        {
            let detect_result =
                detector.detect_faces(&preview_image, DEFAULT_FACE_SCORE_THRESHOLD, &handle);
            detector.release(retain_session);

            match detect_result {
                Ok((raw_detections, transform)) => {
                    let kept = apply_nms(raw_detections, DEFAULT_FACE_NMS_IOU_THRESHOLD);
                    let boxes: Vec<NormalizedBox> = kept
                        .iter()
                        .filter_map(|det| unletterbox_to_normalized(det, &transform))
                        .map(|(x, y, width, height)| NormalizedBox { x, y, width, height })
                        .collect();
                    face_anchor = compute_face_anchor(&boxes);
                }
                Err(err) if err == "AI_JOB_CANCELLED" => {
                    drop(preview_image);
                    handle.finish_cancelled(Some("Smart crop cancelled.".to_string()));
                    return;
                }
                Err(_) => {
                    // Fall back seamlessly to pure-Rust saliency if face inference fails.
                }
            }
        }
    }

    let cancel_flag = handle.cancel_flag();
    let anchor = if let Some(anchor) = face_anchor {
        anchor
    } else {
        handle.update_progress(
            "Analyzing composition",
            0,
            1,
            Some("Computing saliency focal point…".to_string()),
        );
        match compute_saliency_anchor(&preview_image, Some(&cancel_flag)) {
            Some(anchor) => anchor,
            None => {
                drop(preview_image);
                handle.finish_cancelled(Some("Smart crop cancelled.".to_string()));
                return;
            }
        }
    };

    drop(preview_image);

    if handle.is_cancelled() {
        handle.finish_cancelled(Some("Smart crop cancelled.".to_string()));
        return;
    }

    let suggestions = generate_smart_crop_suggestions(img_w, img_h, &anchor);
    let summary = if anchor.strategy == "face" {
        "Smart crop ready (face-aware)".to_string()
    } else {
        "Smart crop ready (saliency)".to_string()
    };
    handle.finish_completed_smart_crops(suggestions, Some(summary));
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{GrayImage, Luma};

    fn assert_valid_bounds(s: &SmartCropSuggestion) {
        assert!(s.x.is_finite() && s.y.is_finite() && s.width.is_finite() && s.height.is_finite());
        assert!(s.x >= 0.0 && s.x <= 1.0, "x out of bounds: {}", s.x);
        assert!(s.y >= 0.0 && s.y <= 1.0, "y out of bounds: {}", s.y);
        assert!(s.width > 0.0 && s.width <= 1.0, "width out of bounds: {}", s.width);
        assert!(s.height > 0.0 && s.height <= 1.0, "height out of bounds: {}", s.height);
        assert!(s.x + s.width <= 1.0 + 1e-6, "x + width exceeded 1.0: {} + {}", s.x, s.width);
        assert!(s.y + s.height <= 1.0 + 1e-6, "y + height exceeded 1.0: {} + {}", s.y, s.height);
    }

    #[test]
    fn face_headroom_framing_places_face_near_eye_line_and_keeps_unclipped() {
        // Portrait 1000x1600 image with a single face centered horizontally at x=0.5, y=0.45.
        let face = NormalizedBox { x: 0.40, y: 0.35, width: 0.20, height: 0.20 };
        let anchor = compute_face_anchor(&[face]).expect("face anchor should exist");
        assert_eq!(anchor.strategy, "face");
        assert!((anchor.cx - 0.50).abs() < 1e-5);
        assert!((anchor.cy - 0.45).abs() < 1e-5);

        let suggestions = generate_smart_crop_suggestions(1000, 1600, &anchor);
        let square = suggestions.iter().find(|s| s.preset == "1:1").unwrap();
        assert_valid_bounds(square);
        assert_eq!(square.strategy, "face");
        // In a 1000x1600 image, 1:1 crop has norm_w = 1.0, norm_h = 1000/1600 = 0.625.
        // With ~35% eye-line: y ≈ 0.45 - 0.625 * 0.35 = 0.23125.
        assert!((square.width - 1.0).abs() < 1e-5);
        assert!((square.height - 0.625).abs() < 1e-5);
        assert!((square.y - 0.23125).abs() < 1e-4, "got y={}", square.y);
        // Face remains completely unclipped inside the crop rect.
        assert!(square.y <= face.y + 1e-5);
        assert!(square.y + square.height >= face.y + face.height - 1e-5);
    }

    #[test]
    fn multi_face_union_framing_keeps_all_faces_unclipped() {
        // Landscape 1600x1000 with two faces on the right half.
        let face_a = NormalizedBox { x: 0.55, y: 0.20, width: 0.12, height: 0.20 };
        let face_b = NormalizedBox { x: 0.78, y: 0.25, width: 0.12, height: 0.20 };
        let anchor = compute_face_anchor(&[face_a, face_b]).expect("union anchor");
        let union = anchor.union_box.unwrap();
        assert!((union.x - 0.55).abs() < 1e-5);
        assert!((union.width - 0.35).abs() < 1e-5);

        let suggestions = generate_smart_crop_suggestions(1600, 1000, &anchor);
        let square = suggestions.iter().find(|s| s.preset == "1:1").unwrap();
        assert_valid_bounds(square);
        // 1:1 on 1600x1000 -> norm_w = 0.625, norm_h = 1.0, easily fits 0.35-wide union.
        assert!(square.x <= face_a.x + 1e-5, "left face clipped: x={}", square.x);
        assert!(
            square.x + square.width >= face_b.x + face_b.width - 1e-5,
            "right face clipped: right={}",
            square.x + square.width
        );
    }

    #[test]
    fn synthetic_off_center_saliency_detects_high_contrast_subject() {
        // 160x100 flat dark gray image with a bright checkerboard patch in the top-right quadrant.
        let mut gray = GrayImage::new(160, 100);
        for y in 0..100 {
            for x in 0..160 {
                let value = if (110..150).contains(&x) && (10..40).contains(&y) {
                    if (x + y) % 2 == 0 {
                        255
                    } else {
                        20
                    }
                } else {
                    100
                };
                gray.put_pixel(x, y, Luma([value]));
            }
        }
        let img = DynamicImage::ImageLuma8(gray);
        let anchor = compute_saliency_anchor(&img, None).expect("saliency should succeed");
        assert_eq!(anchor.strategy, "saliency");
        // Expected centroid near x ≈ 130/160 = 0.8125, y ≈ 25/100 = 0.25.
        assert!(anchor.cx > 0.65, "expected off-center right cx, got {}", anchor.cx);
        assert!(anchor.cy < 0.45, "expected upper cy, got {}", anchor.cy);

        let suggestions = generate_smart_crop_suggestions(160, 100, &anchor);
        let square = suggestions.iter().find(|s| s.preset == "1:1").unwrap();
        assert_valid_bounds(square);
        // Square crop should shift to the right side of the landscape frame.
        assert!(square.x > 0.25, "expected right-shifted square crop, got x={}", square.x);
    }

    #[test]
    fn aspect_ratio_accuracy_across_landscape_portrait_and_square_images() {
        let anchor = FocalAnchor { cx: 0.72, cy: 0.31, union_box: None, strategy: "saliency" };
        let dimensions = [(1920_u32, 1080_u32), (1080_u32, 1920_u32), (1000_u32, 1000_u32)];
        let expected_ratios =
            [("1:1", 1.0_f32), ("4:3", 4.0 / 3.0), ("3:2", 3.0 / 2.0), ("16:9", 16.0 / 9.0)];

        for (w, h) in dimensions {
            let suggestions = generate_smart_crop_suggestions(w, h, &anchor);
            assert_eq!(suggestions.len(), 5);
            for suggestion in &suggestions {
                assert_valid_bounds(suggestion);
                if let Some(&(_, expected_ratio)) =
                    expected_ratios.iter().find(|&&(p, _)| p == suggestion.preset)
                {
                    let actual_ratio =
                        (suggestion.width * w as f32) / (suggestion.height * h as f32);
                    assert!(
                        (actual_ratio - expected_ratio).abs() < 1e-3,
                        "dim=({w}x{h}) preset={} expected ratio {expected_ratio}, got {actual_ratio}",
                        suggestion.preset
                    );
                }
            }
        }
    }

    #[test]
    fn extreme_corner_anchors_clamp_cleanly_within_unit_bounds() {
        let corners = [(0.0_f32, 0.0_f32), (1.0, 1.0), (-0.5, 1.8), (f32::NAN, f32::INFINITY)];
        for (cx, cy) in corners {
            let anchor = FocalAnchor {
                cx,
                cy,
                union_box: Some(NormalizedBox { x: 0.92, y: 0.92, width: 0.08, height: 0.08 }),
                strategy: "face",
            };
            let suggestions = generate_smart_crop_suggestions(1600, 900, &anchor);
            for s in &suggestions {
                assert_valid_bounds(s);
            }
        }
    }

    #[test]
    fn saliency_anchor_respects_cooperative_cancellation() {
        let gray = GrayImage::new(64, 64);
        let img = DynamicImage::ImageLuma8(gray);
        let cancel = AtomicBool::new(true);
        assert!(compute_saliency_anchor(&img, Some(&cancel)).is_none());
    }
}
