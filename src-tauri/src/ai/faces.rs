//! CPU-only Face Detection & Face-Aware Sharpness pipeline using OpenCV Zoo's
//! YuNet ONNX model (`face_detection_yunet_2023mar.onnx`, fixed 640x640 BGR NCHW)
//! via `ort` (`load-dynamic`) combined with Laplacian variance sharpness scoring
//! (`crate::image_analysis::compute_sharpness_score`) over each detected face ROI.

use super::clip_tokenizer::{file_fingerprint, FileFingerprint};
use super::job_manager::{recommended_intra_op_threads, AiJobHandle};
use super::model_manager::{face_model_file_path, runtime_file_path};
use super::similarity::{
    current_ai_cache_generation, ensure_ort_environment, load_bounded_preview,
    return_cached_session, should_retain_session_cache, take_cached_session, SessionCacheEntry,
    AI_ANALYSIS_PREVIEW_MAX_DIM,
};
use super::{DetectedFace, ImageFaceAnalysis};
use crate::authority::{run_captured, Operation};
use crate::image_analysis::compute_sharpness_score;
use image::imageops::FilterType;
use image::DynamicImage;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

pub const YUNET_INPUT_SIZE: u32 = 640;
pub const DEFAULT_FACE_SCORE_THRESHOLD: f32 = 0.60;
pub const DEFAULT_FACE_NMS_IOU_THRESHOLD: f32 = 0.30;
const MIN_FACE_CROP_DIM: u32 = 3;

static FACE_DETECTOR_CACHE: OnceLock<Mutex<Option<SessionCacheEntry<YuNetFaceDetector>>>> =
    OnceLock::new();

fn face_detector_cache() -> &'static Mutex<Option<SessionCacheEntry<YuNetFaceDetector>>> {
    FACE_DETECTOR_CACHE.get_or_init(|| Mutex::new(None))
}

pub fn clear_cached_face_detector() {
    if let Ok(mut guard) = face_detector_cache().lock() {
        *guard = None;
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LetterboxTransform {
    pub input_width: u32,
    pub input_height: u32,
    pub src_width: u32,
    pub src_height: u32,
    pub scale: f32,
    pub pad_x: u32,
    pub pad_y: u32,
    pub resized_width: u32,
    pub resized_height: u32,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct RawFaceDetection {
    pub x1: f32,
    pub y1: f32,
    pub x2: f32,
    pub y2: f32,
    pub confidence: f32,
}

/// Letterboxes an image into `[1, 3, input_height, input_width]` BGR `f32` NCHW tensor
/// with pixel values in `[0.0, 255.0]` (matching OpenCV YuNet preprocessing) and returns
/// both the tensor buffer and the inverse coordinate transform.
pub fn preprocess_yunet_image(
    image: &DynamicImage,
    input_width: u32,
    input_height: u32,
) -> Option<(Vec<f32>, LetterboxTransform)> {
    let src_width = image.width();
    let src_height = image.height();
    if src_width == 0 || src_height == 0 || input_width == 0 || input_height == 0 {
        return None;
    }

    let scale =
        (input_width as f32 / src_width as f32).min(input_height as f32 / src_height as f32);
    if !scale.is_finite() || scale <= 0.0 {
        return None;
    }

    let resized_width = ((src_width as f32 * scale).round() as u32).clamp(1, input_width);
    let resized_height = ((src_height as f32 * scale).round() as u32).clamp(1, input_height);
    let pad_x = (input_width - resized_width) / 2;
    let pad_y = (input_height - resized_height) / 2;

    let resized =
        image.resize_exact(resized_width, resized_height, FilterType::Triangle).into_rgb8();
    let plane_size = (input_width as usize) * (input_height as usize);
    let mut tensor = vec![0.0_f32; 3 * plane_size];

    let (b_plane, rest) = tensor.split_at_mut(plane_size);
    let (g_plane, r_plane) = rest.split_at_mut(plane_size);

    let in_w = input_width as usize;
    let res_w = resized_width as usize;
    let res_h = resized_height as usize;
    let px_off = pad_x as usize;
    let py_off = pad_y as usize;
    let raw = resized.as_raw();

    for y in 0..res_h {
        let dst_row = (py_off + y) * in_w + px_off;
        let src_row = y * res_w * 3;
        for x in 0..res_w {
            let src_idx = src_row + x * 3;
            let dst_idx = dst_row + x;
            // OpenCV YuNet expects BGR channel order in [0.0, 255.0].
            b_plane[dst_idx] = f32::from(raw[src_idx + 2]);
            g_plane[dst_idx] = f32::from(raw[src_idx + 1]);
            r_plane[dst_idx] = f32::from(raw[src_idx]);
        }
    }

    let transform = LetterboxTransform {
        input_width,
        input_height,
        src_width,
        src_height,
        scale,
        pad_x,
        pad_y,
        resized_width,
        resized_height,
    };
    Some((tensor, transform))
}

/// Decodes YuNet multi-scale outputs for a single stride (`8`, `16`, or `32`) into raw
/// input-space detections `(x1, y1, x2, y2, confidence)`.
pub fn decode_yunet_stride(
    cls: &[f32],
    obj: &[f32],
    bbox: &[f32],
    stride: usize,
    input_size: (u32, u32),
    score_threshold: f32,
    out: &mut Vec<RawFaceDetection>,
) {
    if stride == 0 {
        return;
    }
    let (input_width, input_height) = input_size;
    let cols = (input_width as usize) / stride;
    let rows = (input_height as usize) / stride;
    let cells = cols.saturating_mul(rows);
    if cells == 0 || cls.len() < cells || obj.len() < cells || bbox.len() < cells * 4 {
        return;
    }

    let stride_f = stride as f32;
    let threshold =
        if score_threshold.is_finite() { score_threshold.clamp(0.0, 1.0) } else { 0.60 };

    for row in 0..rows {
        let row_offset = row * cols;
        for col in 0..cols {
            let idx = row_offset + col;
            let cls_val = cls[idx];
            let obj_val = obj[idx];
            if !cls_val.is_finite() || !obj_val.is_finite() {
                continue;
            }
            let score = (cls_val.clamp(0.0, 1.0) * obj_val.clamp(0.0, 1.0)).sqrt();
            if !score.is_finite() || score < threshold {
                continue;
            }

            let base = idx * 4;
            let dx = bbox[base];
            let dy = bbox[base + 1];
            let dw = bbox[base + 2];
            let dh = bbox[base + 3];
            if !dx.is_finite() || !dy.is_finite() || !dw.is_finite() || !dh.is_finite() {
                continue;
            }

            let cx = (col as f32 + dx) * stride_f;
            let cy = (row as f32 + dy) * stride_f;
            let w = dw.exp() * stride_f;
            let h = dh.exp() * stride_f;
            if !cx.is_finite()
                || !cy.is_finite()
                || !w.is_finite()
                || !h.is_finite()
                || w <= 0.0
                || h <= 0.0
            {
                continue;
            }

            let x1 = cx - w * 0.5;
            let y1 = cy - h * 0.5;
            let x2 = cx + w * 0.5;
            let y2 = cy + h * 0.5;
            if !x1.is_finite() || !y1.is_finite() || !x2.is_finite() || !y2.is_finite() {
                continue;
            }

            out.push(RawFaceDetection { x1, y1, x2, y2, confidence: score });
        }
    }
}

/// Computes Intersection-over-Union (IoU) between two axis-aligned bounding boxes.
pub fn compute_iou(a: &RawFaceDetection, b: &RawFaceDetection) -> f32 {
    let inter_x1 = a.x1.max(b.x1);
    let inter_y1 = a.y1.max(b.y1);
    let inter_x2 = a.x2.min(b.x2);
    let inter_y2 = a.y2.min(b.y2);

    let inter_w = (inter_x2 - inter_x1).max(0.0);
    let inter_h = (inter_y2 - inter_y1).max(0.0);
    let inter_area = inter_w * inter_h;
    if inter_area <= 0.0 {
        return 0.0;
    }

    let area_a = (a.x2 - a.x1).max(0.0) * (a.y2 - a.y1).max(0.0);
    let area_b = (b.x2 - b.x1).max(0.0) * (b.y2 - b.y1).max(0.0);
    let union_area = area_a + area_b - inter_area;
    if !union_area.is_finite() || union_area <= 1e-9 {
        return 0.0;
    }

    (inter_area / union_area).clamp(0.0, 1.0)
}

/// Deterministic greedy Non-Maximum Suppression sorted descending by confidence with
/// coordinate tie-breaks.
pub fn apply_nms(
    mut detections: Vec<RawFaceDetection>,
    iou_threshold: f32,
) -> Vec<RawFaceDetection> {
    detections.retain(|det| {
        det.confidence.is_finite()
            && det.x1.is_finite()
            && det.y1.is_finite()
            && det.x2.is_finite()
            && det.y2.is_finite()
            && det.x2 > det.x1
            && det.y2 > det.y1
    });

    detections.sort_by(|left, right| {
        right
            .confidence
            .total_cmp(&left.confidence)
            .then_with(|| left.x1.total_cmp(&right.x1))
            .then_with(|| left.y1.total_cmp(&right.y1))
            .then_with(|| left.x2.total_cmp(&right.x2))
            .then_with(|| left.y2.total_cmp(&right.y2))
    });

    let threshold = if iou_threshold.is_finite() { iou_threshold.clamp(0.0, 1.0) } else { 0.30 };
    let mut kept: Vec<RawFaceDetection> = Vec::new();
    for candidate in detections {
        if kept.iter().all(|existing| compute_iou(existing, &candidate) <= threshold) {
            kept.push(candidate);
        }
    }
    kept
}

/// Maps a letterboxed input-space detection back to normalized `[0.0, 1.0]` coordinates
/// in the original image frame using exact `f64` letterboxed content extents (`resized_width`
/// and `resized_height`) to avoid floating-point scale rounding drift on non-integer aspect ratios.
/// Returns `None` if the mapped box collapses to zero area.
pub fn unletterbox_to_normalized(
    det: &RawFaceDetection,
    transform: &LetterboxTransform,
) -> Option<(f32, f32, f32, f32)> {
    if transform.src_width == 0
        || transform.src_height == 0
        || transform.resized_width == 0
        || transform.resized_height == 0
        || !transform.scale.is_finite()
        || transform.scale <= 0.0
    {
        return None;
    }

    let res_w = f64::from(transform.resized_width);
    let res_h = f64::from(transform.resized_height);
    let pad_x = f64::from(transform.pad_x);
    let pad_y = f64::from(transform.pad_y);

    let x1 = ((f64::from(det.x1) - pad_x) / res_w).clamp(0.0, 1.0) as f32;
    let y1 = ((f64::from(det.y1) - pad_y) / res_h).clamp(0.0, 1.0) as f32;
    let x2 = ((f64::from(det.x2) - pad_x) / res_w).clamp(0.0, 1.0) as f32;
    let y2 = ((f64::from(det.y2) - pad_y) / res_h).clamp(0.0, 1.0) as f32;

    let width = x2 - x1;
    let height = y2 - y1;
    if !width.is_finite() || !height.is_finite() || width <= 1e-4 || height <= 1e-4 {
        return None;
    }

    Some((x1, y1, width, height))
}

/// Crops a normalized `[0.0, 1.0]` face bounding box from `image` and computes its
/// Laplacian variance sharpness score. Returns `0.0` for crops smaller than 3x3 pixels.
pub fn compute_face_roi_sharpness(
    image: &DynamicImage,
    x: f32,
    y: f32,
    width: f32,
    height: f32,
) -> f32 {
    let img_w = image.width();
    let img_h = image.height();
    if img_w < MIN_FACE_CROP_DIM || img_h < MIN_FACE_CROP_DIM {
        return 0.0;
    }

    let x1 = (x.clamp(0.0, 1.0) * img_w as f32).floor().clamp(0.0, img_w as f32) as u32;
    let y1 = (y.clamp(0.0, 1.0) * img_h as f32).floor().clamp(0.0, img_h as f32) as u32;
    let x2 = ((x + width).clamp(0.0, 1.0) * img_w as f32).ceil().clamp(0.0, img_w as f32) as u32;
    let y2 = ((y + height).clamp(0.0, 1.0) * img_h as f32).ceil().clamp(0.0, img_h as f32) as u32;

    let crop_w = x2.saturating_sub(x1);
    let crop_h = y2.saturating_sub(y1);
    if crop_w < MIN_FACE_CROP_DIM || crop_h < MIN_FACE_CROP_DIM {
        return 0.0;
    }

    let crop = image.crop_imm(x1, y1, crop_w, crop_h);
    let score = compute_sharpness_score(&crop);
    if score.is_finite() && score >= 0.0 {
        score
    } else {
        0.0
    }
}

/// Converts raw input-space detections into normalized, sharpness-scored `DetectedFace`
/// entries and aggregates `ImageFaceAnalysis` for a single image.
pub fn build_image_face_analysis(
    path: String,
    image: &DynamicImage,
    raw_detections: Vec<RawFaceDetection>,
    transform: &LetterboxTransform,
    iou_threshold: f32,
    cancelled: Option<&AtomicBool>,
) -> Option<ImageFaceAnalysis> {
    if cancelled.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
        return None;
    }

    let overall_sharpness = {
        let s = compute_sharpness_score(image);
        if s.is_finite() && s >= 0.0 {
            s
        } else {
            0.0
        }
    };

    let kept = apply_nms(raw_detections, iou_threshold);
    let mut faces = Vec::with_capacity(kept.len());
    let mut best_face_sharpness = 0.0_f32;

    for det in kept {
        if cancelled.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
            return None;
        }
        let Some((x, y, width, height)) = unletterbox_to_normalized(&det, transform) else {
            continue;
        };
        let sharpness_score = compute_face_roi_sharpness(image, x, y, width, height);
        if sharpness_score > best_face_sharpness {
            best_face_sharpness = sharpness_score;
        }
        faces.push(DetectedFace {
            x,
            y,
            width,
            height,
            confidence: det.confidence.clamp(0.0, 1.0),
            sharpness_score,
        });
    }

    Some(ImageFaceAnalysis {
        path,
        face_count: faces.len(),
        faces,
        best_face_sharpness,
        overall_sharpness,
    })
}

struct StrideOutputIndices {
    stride: usize,
    cls_idx: usize,
    obj_idx: usize,
    bbox_idx: usize,
}

pub struct YuNetFaceDetector {
    session: ort::session::Session,
    input_name: String,
    stride_outputs: [StrideOutputIndices; 3],
    fingerprint: Option<FileFingerprint>,
    intra_op_threads: usize,
    cache_generation: u64,
}

impl YuNetFaceDetector {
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
                take_cached_session(face_detector_cache(), fp, threads, generation)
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
                format!("Failed to load YuNet face model '{}': {e}", model_path.display())
            })?;

        let input_name = session
            .inputs()
            .first()
            .map(|input| input.name().to_string())
            .unwrap_or_else(|| "input".to_string());

        let find_output =
            |name: &str| -> Result<usize, String> {
                session.outputs().iter().position(|output| output.name() == name).ok_or_else(|| {
                    format!("YuNet model is missing expected output tensor '{name}'")
                })
            };

        let stride_outputs = [
            StrideOutputIndices {
                stride: 8,
                cls_idx: find_output("cls_8")?,
                obj_idx: find_output("obj_8")?,
                bbox_idx: find_output("bbox_8")?,
            },
            StrideOutputIndices {
                stride: 16,
                cls_idx: find_output("cls_16")?,
                obj_idx: find_output("obj_16")?,
                bbox_idx: find_output("bbox_16")?,
            },
            StrideOutputIndices {
                stride: 32,
                cls_idx: find_output("cls_32")?,
                obj_idx: find_output("obj_32")?,
                bbox_idx: find_output("bbox_32")?,
            },
        ];

        Ok(Self {
            session,
            input_name,
            stride_outputs,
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
                return_cached_session(face_detector_cache(), fp, threads, generation, self);
                return;
            }
        }
        drop(self);
    }

    pub fn detect_faces(
        &mut self,
        image: &DynamicImage,
        score_threshold: f32,
        handle: &AiJobHandle,
    ) -> Result<(Vec<RawFaceDetection>, LetterboxTransform), String> {
        if handle.is_cancelled() {
            return Err("AI_JOB_CANCELLED".to_string());
        }

        let Some((tensor_data, transform)) =
            preprocess_yunet_image(image, YUNET_INPUT_SIZE, YUNET_INPUT_SIZE)
        else {
            return Err("Image has invalid zero dimensions".to_string());
        };

        let input_tensor = ort::value::Tensor::from_array((
            [1_usize, 3, YUNET_INPUT_SIZE as usize, YUNET_INPUT_SIZE as usize],
            tensor_data,
        ))
        .map_err(|e| format!("Failed to build YuNet input tensor: {e}"))?;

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
            Err(err) => return Err(format!("YuNet ONNX inference failed: {err}")),
        };

        let mut raw_detections = Vec::new();
        for group in &self.stride_outputs {
            let (_, cls_data) = outputs[group.cls_idx]
                .try_extract_tensor::<f32>()
                .map_err(|e| format!("Failed to extract YuNet cls_{} tensor: {e}", group.stride))?;
            let (_, obj_data) = outputs[group.obj_idx]
                .try_extract_tensor::<f32>()
                .map_err(|e| format!("Failed to extract YuNet obj_{} tensor: {e}", group.stride))?;
            let (_, bbox_data) =
                outputs[group.bbox_idx].try_extract_tensor::<f32>().map_err(|e| {
                    format!("Failed to extract YuNet bbox_{} tensor: {e}", group.stride)
                })?;

            decode_yunet_stride(
                cls_data,
                obj_data,
                bbox_data,
                group.stride,
                (YUNET_INPUT_SIZE, YUNET_INPUT_SIZE),
                score_threshold,
                &mut raw_detections,
            );
        }

        Ok((raw_detections, transform))
    }
}

/// Runs the full CPU Face Detection & Face-Aware Sharpness pipeline on the worker thread.
pub fn run_detect_faces_job(
    app_cache_dir: &Path,
    candidate_paths: Vec<PathBuf>,
    performance_mode: &str,
    operation: Option<Operation>,
    handle: AiJobHandle,
) {
    let runtime_path = runtime_file_path(app_cache_dir);
    let face_model_path = face_model_file_path(app_cache_dir);

    if !runtime_path.is_file() || !face_model_path.is_file() {
        handle.finish_failed("AI_MODEL_NOT_INSTALLED");
        return;
    }

    if handle.is_cancelled() {
        handle.finish_cancelled(Some("Face detection cancelled.".to_string()));
        return;
    }

    let total = candidate_paths.len().max(1);
    let intra_op_threads = recommended_intra_op_threads(performance_mode);
    let retain_session = should_retain_session_cache(performance_mode);
    handle.update_progress(
        "Loading face detector",
        0,
        total,
        Some("Loading YuNet CPU face detector…".to_string()),
    );

    let mut detector =
        match YuNetFaceDetector::load_cpu(&runtime_path, &face_model_path, intra_op_threads) {
            Ok(detector) => detector,
            Err(err) => {
                handle.finish_failed(err);
                return;
            }
        };

    let preview_cache_dir = app_cache_dir.join("previews");
    let cancel_flag = handle.cancel_flag();
    let mut analyses: Vec<ImageFaceAnalysis> = Vec::with_capacity(candidate_paths.len());
    let mut photos_with_faces = 0usize;

    for (index, candidate_path) in candidate_paths.iter().enumerate() {
        if handle.is_cancelled() {
            detector.release(retain_session);
            handle.finish_cancelled(Some("Face detection cancelled.".to_string()));
            return;
        }

        match run_captured(operation.clone(), || {
            load_bounded_preview(candidate_path, &preview_cache_dir, AI_ANALYSIS_PREVIEW_MAX_DIM)
        }) {
            Ok(preview_image) => {
                match detector.detect_faces(&preview_image, DEFAULT_FACE_SCORE_THRESHOLD, &handle) {
                    Ok((raw_detections, transform)) => {
                        let path_str = candidate_path.to_string_lossy().into_owned();
                        let Some(analysis) = build_image_face_analysis(
                            path_str,
                            &preview_image,
                            raw_detections,
                            &transform,
                            DEFAULT_FACE_NMS_IOU_THRESHOLD,
                            Some(&cancel_flag),
                        ) else {
                            drop(preview_image);
                            detector.release(retain_session);
                            handle.finish_cancelled(Some("Face detection cancelled.".to_string()));
                            return;
                        };
                        if analysis.face_count > 0 {
                            photos_with_faces += 1;
                        }
                        analyses.push(analysis);
                    }
                    Err(err) if err == "AI_JOB_CANCELLED" => {
                        drop(preview_image);
                        detector.release(retain_session);
                        handle.finish_cancelled(Some("Face detection cancelled.".to_string()));
                        return;
                    }
                    Err(_) => {
                        // Skip individual decode/inference failures so one bad file doesn't abort the scan.
                    }
                }
                drop(preview_image);
            }
            Err(err) if err.starts_with("AUTHORITY_") => {
                detector.release(retain_session);
                handle.finish_failed(err);
                return;
            }
            Err(_) => {
                // Skip unreadable individual files.
            }
        }

        let completed = index + 1;
        handle.update_progress(
            "Detecting faces",
            completed,
            total,
            Some(format!("Scanned {completed} of {total} photos")),
        );
    }

    detector.release(retain_session);

    if handle.is_cancelled() {
        handle.finish_cancelled(Some("Face detection cancelled.".to_string()));
        return;
    }

    let summary = if analyses.is_empty() {
        "No readable photos to scan".to_string()
    } else if photos_with_faces == 0 {
        format!("Scanned {} photos · no faces detected", analyses.len())
    } else if photos_with_faces == 1 {
        format!("Found faces in 1 of {} photos", analyses.len())
    } else {
        format!("Found faces in {photos_with_faces} of {} photos", analyses.len())
    };
    handle.finish_completed_faces(analyses, Some(summary));
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{GrayImage, Luma, Rgb, RgbImage};

    #[test]
    fn preprocess_yunet_letterboxes_with_bgr_channel_order_and_exact_inverse() {
        // 200x100 landscape image -> scales by 3.2 to 640x320, pad_x=0, pad_y=160
        let mut img = RgbImage::new(200, 100);
        for pixel in img.pixels_mut() {
            *pixel = Rgb([10, 80, 220]); // R=10, G=80, B=220
        }
        let dyn_img = DynamicImage::ImageRgb8(img);
        let (tensor, transform) =
            preprocess_yunet_image(&dyn_img, YUNET_INPUT_SIZE, YUNET_INPUT_SIZE)
                .expect("preprocessing should succeed");

        assert_eq!(transform.resized_width, 640);
        assert_eq!(transform.resized_height, 320);
        assert_eq!(transform.pad_x, 0);
        assert_eq!(transform.pad_y, 160);
        assert!((transform.scale - 3.2).abs() < 1e-5);

        let plane = (YUNET_INPUT_SIZE * YUNET_INPUT_SIZE) as usize;
        // Top padding row (y=0) must be 0.0
        assert_eq!(tensor[0], 0.0);
        assert_eq!(tensor[plane], 0.0);
        assert_eq!(tensor[2 * plane], 0.0);

        // First content pixel at (x=0, y=160) must be BGR: [220, 80, 10]
        let content_idx = 160 * YUNET_INPUT_SIZE as usize;
        assert!((tensor[content_idx] - 220.0).abs() < 1e-3);
        assert!((tensor[plane + content_idx] - 80.0).abs() < 1e-3);
        assert!((tensor[2 * plane + content_idx] - 10.0).abs() < 1e-3);

        // Full content box in input space maps back to [0, 0, 1, 1]
        let full_det =
            RawFaceDetection { x1: 0.0, y1: 160.0, x2: 640.0, y2: 480.0, confidence: 0.95 };
        let (x, y, w, h) = unletterbox_to_normalized(&full_det, &transform).unwrap();
        assert!(x.abs() < 1e-5);
        assert!(y.abs() < 1e-5);
        assert!((w - 1.0).abs() < 1e-5);
        assert!((h - 1.0).abs() < 1e-5);

        // Center quarter box maps to [0.25, 0.25, 0.5, 0.5]
        let center_det =
            RawFaceDetection { x1: 160.0, y1: 240.0, x2: 480.0, y2: 400.0, confidence: 0.9 };
        let (cx, cy, cw, ch) = unletterbox_to_normalized(&center_det, &transform).unwrap();
        assert!((cx - 0.25).abs() < 1e-5);
        assert!((cy - 0.25).abs() < 1e-5);
        assert!((cw - 0.5).abs() < 1e-5);
        assert!((ch - 0.5).abs() < 1e-5);
    }

    #[test]
    fn decode_yunet_stride_filters_by_score_and_decodes_coordinates() {
        // 64x64 input with stride 32 -> 2x2 grid (4 cells)
        let cls = vec![0.1, 0.81, f32::NAN, 0.9];
        let obj = vec![0.9, 0.81, 0.9, 0.2];
        // Cell (row=0, col=1) has score = sqrt(0.81 * 0.81) = 0.81 >= 0.60
        // Cell (row=1, col=1) has score = sqrt(0.9 * 0.2) = 0.424 < 0.60
        let mut bbox = vec![0.0_f32; 16];
        // For cell 1 (row=0, col=1): dx=0.5, dy=0.5, dw=0.0 (exp=1), dh=ln(2) (exp=2)
        bbox[4] = 0.5;
        bbox[5] = 0.5;
        bbox[6] = 0.0;
        bbox[7] = 2.0_f32.ln();

        let mut out = Vec::new();
        decode_yunet_stride(&cls, &obj, &bbox, 32, (64, 64), 0.60, &mut out);

        assert_eq!(out.len(), 1);
        let det = out[0];
        assert!((det.confidence - 0.81).abs() < 1e-5);
        // cx = (1 + 0.5) * 32 = 48, cy = (0 + 0.5) * 32 = 16
        // w = 1 * 32 = 32, h = 2 * 32 = 64
        // x1 = 32, x2 = 64, y1 = -16, y2 = 48
        assert!((det.x1 - 32.0).abs() < 1e-4);
        assert!((det.x2 - 64.0).abs() < 1e-4);
        assert!((det.y1 - (-16.0)).abs() < 1e-4);
        assert!((det.y2 - 48.0).abs() < 1e-4);
    }

    #[test]
    fn compute_iou_and_apply_nms_suppress_overlapping_boxes_deterministically() {
        let a = RawFaceDetection { x1: 10.0, y1: 10.0, x2: 50.0, y2: 50.0, confidence: 0.92 };
        let overlap = RawFaceDetection { x1: 14.0, y1: 12.0, x2: 54.0, y2: 52.0, confidence: 0.80 };
        let separate =
            RawFaceDetection { x1: 100.0, y1: 100.0, x2: 140.0, y2: 140.0, confidence: 0.85 };
        let invalid = RawFaceDetection { x1: 20.0, y1: 20.0, x2: 10.0, y2: 30.0, confidence: 0.99 };

        assert!(compute_iou(&a, &overlap) > 0.6);
        assert_eq!(compute_iou(&a, &separate), 0.0);

        let kept = apply_nms(vec![overlap, separate, invalid, a], DEFAULT_FACE_NMS_IOU_THRESHOLD);
        assert_eq!(kept.len(), 2);
        assert!((kept[0].confidence - 0.92).abs() < 1e-6);
        assert!((kept[1].confidence - 0.85).abs() < 1e-6);
    }

    #[test]
    fn face_roi_sharpness_distinguishes_sharp_face_from_soft_face() {
        // Left half of image: flat gray (soft/blurry). Right half: high-contrast checkerboard (sharp).
        let mut gray = GrayImage::new(100, 100);
        for y in 0..100 {
            for x in 0..100 {
                let value = if x < 50 {
                    128
                } else if (x + y) % 2 == 0 {
                    255
                } else {
                    0
                };
                gray.put_pixel(x, y, Luma([value]));
            }
        }
        let img = DynamicImage::ImageLuma8(gray);

        let soft_score = compute_face_roi_sharpness(&img, 0.05, 0.1, 0.4, 0.8);
        let sharp_score = compute_face_roi_sharpness(&img, 0.55, 0.1, 0.4, 0.8);
        let tiny_score = compute_face_roi_sharpness(&img, 0.55, 0.1, 0.01, 0.01);

        assert_eq!(soft_score, 0.0);
        assert!(sharp_score > 10_000.0, "expected sharp face score, got {sharp_score}");
        assert_eq!(tiny_score, 0.0);
    }

    #[test]
    fn build_image_face_analysis_aggregates_best_sharpness_and_respects_cancellation() {
        let mut gray = GrayImage::new(100, 100);
        for y in 0..100 {
            for x in 0..100 {
                let value = if x >= 50 && (x + y) % 2 == 0 { 255 } else { 128 };
                gray.put_pixel(x, y, Luma([value]));
            }
        }
        let img = DynamicImage::ImageLuma8(gray);
        let (_, transform) =
            preprocess_yunet_image(&img, YUNET_INPUT_SIZE, YUNET_INPUT_SIZE).unwrap();

        let dets = vec![
            // Left half (soft)
            RawFaceDetection { x1: 32.0, y1: 64.0, x2: 288.0, y2: 576.0, confidence: 0.90 },
            // Right half (sharp)
            RawFaceDetection { x1: 352.0, y1: 64.0, x2: 608.0, y2: 576.0, confidence: 0.85 },
        ];

        let analysis = build_image_face_analysis(
            "portrait.jpg".to_string(),
            &img,
            dets.clone(),
            &transform,
            DEFAULT_FACE_NMS_IOU_THRESHOLD,
            None,
        )
        .expect("should build analysis");

        assert_eq!(analysis.face_count, 2);
        assert_eq!(analysis.faces.len(), 2);
        assert!(analysis.best_face_sharpness > 1000.0);
        assert!(analysis.overall_sharpness > 0.0);

        // Empty detections -> best_face_sharpness = 0.0
        let empty = build_image_face_analysis(
            "landscape.jpg".to_string(),
            &img,
            Vec::new(),
            &transform,
            DEFAULT_FACE_NMS_IOU_THRESHOLD,
            None,
        )
        .unwrap();
        assert_eq!(empty.face_count, 0);
        assert_eq!(empty.best_face_sharpness, 0.0);

        // Cancelled -> returns None
        let cancel = AtomicBool::new(true);
        assert!(build_image_face_analysis(
            "portrait.jpg".to_string(),
            &img,
            dets,
            &transform,
            DEFAULT_FACE_NMS_IOU_THRESHOLD,
            Some(&cancel),
        )
        .is_none());
    }

    #[test]
    fn unletterbox_eliminates_rounding_drift_on_non_integer_and_panoramic_scales() {
        // 1000x3 panorama -> scale = 0.64, src_h * scale = 1.92 -> resized_height rounds to 2.
        // Using exact resized_width/resized_height must map the full content rect back to [0, 1]
        // and the midpoint back to 0.5 with zero drift.
        let pano = DynamicImage::ImageRgb8(RgbImage::new(1000, 3));
        let (_, transform) =
            preprocess_yunet_image(&pano, YUNET_INPUT_SIZE, YUNET_INPUT_SIZE).unwrap();
        assert_eq!(transform.resized_width, 640);
        assert_eq!(transform.resized_height, 2);

        let full_content = RawFaceDetection {
            x1: transform.pad_x as f32,
            y1: transform.pad_y as f32,
            x2: (transform.pad_x + transform.resized_width) as f32,
            y2: (transform.pad_y + transform.resized_height) as f32,
            confidence: 0.9,
        };
        let (x, y, w, h) = unletterbox_to_normalized(&full_content, &transform).unwrap();
        assert!(x.abs() < 1e-6);
        assert!(y.abs() < 1e-6);
        assert!((w - 1.0).abs() < 1e-6);
        assert!((h - 1.0).abs() < 1e-6);

        let half_content = RawFaceDetection {
            x1: transform.pad_x as f32,
            y1: transform.pad_y as f32,
            x2: (transform.pad_x + transform.resized_width / 2) as f32,
            y2: (transform.pad_y + transform.resized_height / 2) as f32,
            confidence: 0.9,
        };
        let (_, _, hw, hh) = unletterbox_to_normalized(&half_content, &transform).unwrap();
        assert!((hw - 0.5).abs() < 1e-6);
        assert!((hh - 0.5).abs() < 1e-6);
    }
}
