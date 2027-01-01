//! CPU-only CLIP vision embedding & similarity search pipeline using `ort` (`load-dynamic`).
//! Reuses `thumbnails.rs` for bounded thumbnail decoding, preprocesses to 224x224 CLIP
//! normalized RGB NCHW tensors, caches L2-normalized embeddings on disk, and ranks
//! candidates by cosine similarity.

use super::embedding_cache::{
    embedding_cache_dir, get_cached_embedding, put_cached_embedding, EmbeddingKey,
};
use super::job_manager::{recommended_intra_op_threads, AiJobHandle};
use super::model_manager::{
    mark_runtime_loaded, model_file_path, open_verified_runtime_library, runtime_file_path,
    DEFAULT_MODEL_ID,
};
use super::SimilarityMatch;
use crate::authority::{run_captured, Operation};
use crate::thumbnails::{
    get_or_create_thumbnail_with_generation, resolve_source_metadata, CacheGeneration,
};
use image::imageops::FilterType;
use image::DynamicImage;
use std::cmp::Ordering as CmpOrdering;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

pub const CLIP_IMAGE_SIZE: u32 = 224;
pub const CLIP_TENSOR_LEN: usize = 3 * (CLIP_IMAGE_SIZE as usize) * (CLIP_IMAGE_SIZE as usize);

const CLIP_MEAN: [f32; 3] = [0.481_454_66, 0.457_827_5, 0.408_210_73];
const CLIP_STD: [f32; 3] = [0.268_629_54, 0.261_302_6, 0.275_777_1];

static ORT_ENV: OnceLock<ort::environment::Environment> = OnceLock::new();

/// Preprocess an image into a 224x224 CLIP RGB normalized NCHW `f32` tensor (`[1, 3, 224, 224]`).
pub fn preprocess_clip_image(image: &DynamicImage) -> Vec<f32> {
    let resized =
        image.resize_exact(CLIP_IMAGE_SIZE, CLIP_IMAGE_SIZE, FilterType::Triangle).into_rgba8();
    let plane_size = (CLIP_IMAGE_SIZE * CLIP_IMAGE_SIZE) as usize;
    let mut tensor = vec![0.0_f32; CLIP_TENSOR_LEN];

    let (r_plane, rest) = tensor.split_at_mut(plane_size);
    let (g_plane, b_plane) = rest.split_at_mut(plane_size);

    for (idx, pixel) in resized.as_raw().as_chunks::<4>().0.iter().enumerate() {
        r_plane[idx] = (f32::from(pixel[0]) / 255.0 - CLIP_MEAN[0]) / CLIP_STD[0];
        g_plane[idx] = (f32::from(pixel[1]) / 255.0 - CLIP_MEAN[1]) / CLIP_STD[1];
        b_plane[idx] = (f32::from(pixel[2]) / 255.0 - CLIP_MEAN[2]) / CLIP_STD[2];
    }

    tensor
}

/// L2-normalizes a vector in-place. Returns `false` if the vector has near-zero norm.
pub fn l2_normalize(values: &mut [f32]) -> bool {
    let sum_sq: f64 = values.iter().map(|&v| f64::from(v) * f64::from(v)).sum();
    let norm = sum_sq.sqrt();
    if !norm.is_finite() || norm <= 1e-12 {
        return false;
    }
    let inv = (1.0 / norm) as f32;
    for value in values.iter_mut() {
        *value *= inv;
    }
    true
}

/// Computes cosine similarity for two L2-normalized vectors, clamped to `[-1.0, 1.0]`.
pub fn cosine_similarity(a: &[f32], b: &[f32]) -> f32 {
    if a.is_empty() || a.len() != b.len() {
        return 0.0;
    }
    let dot: f64 = a.iter().zip(b.iter()).map(|(&x, &y)| f64::from(x) * f64::from(y)).sum();
    (dot as f32).clamp(-1.0, 1.0)
}

/// Sorts similarity matches descending by score with deterministic ascending path tie-break.
pub(crate) fn sort_similarity_matches(matches: &mut [SimilarityMatch]) {
    matches.sort_by(|left, right| {
        right
            .score
            .partial_cmp(&left.score)
            .unwrap_or(CmpOrdering::Equal)
            .then_with(|| left.path.cmp(&right.path))
    });
}

/// Ranks candidate embeddings descending by cosine similarity against `target`.
#[cfg_attr(not(test), allow(dead_code))]
pub fn rank_similar_embeddings(
    target: &[f32],
    candidates: &[(String, Vec<f32>)],
) -> Vec<SimilarityMatch> {
    let mut matches: Vec<SimilarityMatch> = candidates
        .iter()
        .map(|(path, emb)| SimilarityMatch {
            path: path.clone(),
            score: cosine_similarity(target, emb),
        })
        .collect();

    sort_similarity_matches(&mut matches);
    matches
}

pub(crate) fn ensure_ort_environment(
    runtime_path: &Path,
) -> Result<ort::environment::Environment, String> {
    if let Some(env) = ORT_ENV.get() {
        return Ok(env.clone());
    }
    let _verified_runtime_guard = open_verified_runtime_library(runtime_path)?;
    let builder = ort::init_from(runtime_path).map_err(|e| {
        format!("Failed to load ONNX Runtime library '{}': {e}", runtime_path.display())
    })?;
    mark_runtime_loaded();
    drop(_verified_runtime_guard);
    let env = builder
        .with_name("lightframe-cpu-ai")
        .build()
        .map_err(|e| format!("Failed to initialize ONNX Runtime environment: {e}"))?;
    let _ = ORT_ENV.set(env.clone());
    Ok(env)
}

pub struct ClipVisionEncoder {
    session: ort::session::Session,
    input_name: String,
    output_index: usize,
}

impl ClipVisionEncoder {
    pub fn load_cpu(
        runtime_path: &Path,
        model_path: &Path,
        intra_op_threads: usize,
    ) -> Result<Self, String> {
        let env = ensure_ort_environment(runtime_path)?;
        let session = ort::session::Session::builder(&env)
            .map_err(|e| format!("Failed to create ONNX session builder: {e}"))?
            .with_intra_threads(intra_op_threads.max(1))
            .map_err(|e| format!("Failed to configure ONNX intra-op threads: {e}"))?
            .with_inter_threads(1)
            .map_err(|e| format!("Failed to configure ONNX inter-op threads: {e}"))?
            .with_memory_pattern(false)
            .map_err(|e| format!("Failed to configure ONNX memory pattern: {e}"))?
            .with_config_entry("session.intra_op.allow_spinning", "0")
            .map_err(|e| format!("Failed to configure ONNX thread spinning: {e}"))?
            .commit_from_file(model_path)
            .map_err(|e| format!("Failed to load vision model '{}': {e}", model_path.display()))?;

        let input_name = session
            .inputs()
            .first()
            .map(|input| input.name().to_string())
            .unwrap_or_else(|| "pixel_values".to_string());

        let output_index = session
            .outputs()
            .iter()
            .position(|output| output.name() == "image_embeds")
            .unwrap_or(0);

        Ok(Self { session, input_name, output_index })
    }

    pub fn embed_image(
        &mut self,
        image: &DynamicImage,
        handle: &AiJobHandle,
    ) -> Result<Vec<f32>, String> {
        if handle.is_cancelled() {
            return Err("AI_JOB_CANCELLED".to_string());
        }

        let tensor_data = preprocess_clip_image(image);
        let input_tensor = ort::value::Tensor::from_array((
            [1_usize, 3, CLIP_IMAGE_SIZE as usize, CLIP_IMAGE_SIZE as usize],
            tensor_data,
        ))
        .map_err(|e| format!("Failed to build input tensor: {e}"))?;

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
            Err(err) => return Err(format!("ONNX inference failed: {err}")),
        };

        let output_value = &outputs[self.output_index];
        let (_shape, raw_data) = output_value
            .try_extract_tensor::<f32>()
            .map_err(|e| format!("Failed to extract embedding tensor: {e}"))?;

        let mut embedding = raw_data.to_vec();
        if !l2_normalize(&mut embedding) {
            return Err("Model produced a degenerate zero embedding".to_string());
        }
        Ok(embedding)
    }
}

pub(crate) fn load_bounded_thumbnail(
    image_path: &Path,
    thumbnail_cache_dir: &Path,
) -> Result<DynamicImage, String> {
    let metadata = resolve_source_metadata(image_path, None, None)?;
    let generation = CacheGeneration::capture(thumbnail_cache_dir)?;
    let asset = get_or_create_thumbnail_with_generation(
        image_path,
        &metadata,
        thumbnail_cache_dir,
        generation,
    )?;
    let thumb_path = Path::new(&asset.file_path);
    if thumb_path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("svg")) {
        return Err("Unsupported non-raster placeholder thumbnail".to_string());
    }
    image::open(thumb_path).map_err(|e| format!("Failed to decode thumbnail: {e}"))
}

pub(crate) struct EmbeddingContext<'a> {
    pub(crate) thumbnail_cache_dir: &'a Path,
    pub(crate) emb_cache_dir: &'a Path,
    pub(crate) runtime_path: &'a Path,
    pub(crate) model_path: &'a Path,
    pub(crate) intra_op_threads: usize,
    pub(crate) operation: Option<&'a Operation>,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum EmbeddingError {
    Cancelled,
    Fatal(String),
    PerImage(String),
}

pub(crate) fn get_or_compute_embedding(
    image_path: &Path,
    ctx: &EmbeddingContext<'_>,
    encoder: &mut Option<ClipVisionEncoder>,
    handle: &AiJobHandle,
) -> Result<Vec<f32>, EmbeddingError> {
    if handle.is_cancelled() {
        return Err(EmbeddingError::Cancelled);
    }

    let source_meta =
        run_captured(ctx.operation.cloned(), || resolve_source_metadata(image_path, None, None))
            .map_err(|err| {
                if err.starts_with("AUTHORITY_") {
                    EmbeddingError::Fatal(err)
                } else {
                    EmbeddingError::PerImage(err)
                }
            })?;
    let key = EmbeddingKey {
        canonical_path: image_path,
        mtime_nanos: source_meta.modified_epoch_nanos,
        file_size: source_meta.size_bytes,
        model_id: DEFAULT_MODEL_ID,
    };

    if let Some(cached) = get_cached_embedding(ctx.emb_cache_dir, &key) {
        return Ok(cached);
    }

    if encoder.is_none() {
        let loaded =
            ClipVisionEncoder::load_cpu(ctx.runtime_path, ctx.model_path, ctx.intra_op_threads)
                .map_err(EmbeddingError::Fatal)?;
        *encoder = Some(loaded);
    }

    let thumb_image = run_captured(ctx.operation.cloned(), || {
        load_bounded_thumbnail(image_path, ctx.thumbnail_cache_dir)
    })
    .map_err(|err| {
        if err.starts_with("AUTHORITY_") {
            EmbeddingError::Fatal(err)
        } else {
            EmbeddingError::PerImage(err)
        }
    })?;
    let active_encoder =
        encoder.as_mut().ok_or_else(|| EmbeddingError::Fatal("Encoder not initialized".into()))?;
    let embedding = match active_encoder.embed_image(&thumb_image, handle) {
        Ok(embedding) => embedding,
        Err(err) if err == "AI_JOB_CANCELLED" => return Err(EmbeddingError::Cancelled),
        Err(err) => return Err(EmbeddingError::PerImage(err)),
    };
    if let Err(err) = put_cached_embedding(ctx.emb_cache_dir, &key, &embedding) {
        crate::logging::warn!(
            "ai",
            "Failed to cache CLIP embedding for '{}': {}",
            crate::logging::redact_path(image_path),
            err
        );
    }
    Ok(embedding)
}

/// Runs the full CPU Find Similar Images pipeline on the worker thread.
pub fn run_find_similar_job(
    app_cache_dir: &Path,
    target_path: PathBuf,
    candidate_paths: Vec<PathBuf>,
    performance_mode: &str,
    operation: Option<Operation>,
    handle: AiJobHandle,
) {
    let runtime_path = runtime_file_path(app_cache_dir);
    let model_path = model_file_path(app_cache_dir);
    if !runtime_path.is_file() || !model_path.is_file() {
        handle.finish_failed("AI_MODEL_NOT_INSTALLED");
        return;
    }

    let thumbnail_cache_dir = app_cache_dir.join("thumbnails");
    let emb_cache_dir = embedding_cache_dir(app_cache_dir);
    let ctx = EmbeddingContext {
        thumbnail_cache_dir: &thumbnail_cache_dir,
        emb_cache_dir: &emb_cache_dir,
        runtime_path: &runtime_path,
        model_path: &model_path,
        intra_op_threads: recommended_intra_op_threads(performance_mode),
        operation: operation.as_ref(),
    };
    let total = candidate_paths.len().max(1);
    let mut encoder: Option<ClipVisionEncoder> = None;

    handle.update_progress(
        "Analyzing target image",
        0,
        total,
        Some("Computing visual embedding for target image…".to_string()),
    );

    let target_embedding = match get_or_compute_embedding(&target_path, &ctx, &mut encoder, &handle)
    {
        Ok(emb) => emb,
        Err(EmbeddingError::Cancelled) => {
            handle.finish_cancelled(Some("Similarity search cancelled.".to_string()));
            return;
        }
        Err(EmbeddingError::Fatal(err) | EmbeddingError::PerImage(err)) => {
            handle.finish_failed(err);
            return;
        }
    };

    let target_key = crate::authority::path_key(&target_path);
    let mut ranked: Vec<SimilarityMatch> = Vec::with_capacity(candidate_paths.len());

    for (index, candidate_path) in candidate_paths.iter().enumerate() {
        if handle.is_cancelled() {
            handle.finish_cancelled(Some("Similarity search cancelled.".to_string()));
            return;
        }

        let completed = index + 1;
        if crate::authority::path_key(candidate_path) == target_key {
            ranked.push(SimilarityMatch {
                path: candidate_path.to_string_lossy().into_owned(),
                score: cosine_similarity(&target_embedding, &target_embedding),
            });
            handle.update_progress(
                "Scanning folder",
                completed,
                total,
                Some(format!("Compared {completed} of {total} images")),
            );
            continue;
        }

        match get_or_compute_embedding(candidate_path, &ctx, &mut encoder, &handle) {
            Ok(emb) => {
                ranked.push(SimilarityMatch {
                    path: candidate_path.to_string_lossy().into_owned(),
                    score: cosine_similarity(&target_embedding, &emb),
                });
            }
            Err(EmbeddingError::Cancelled) => {
                handle.finish_cancelled(Some("Similarity search cancelled.".to_string()));
                return;
            }
            Err(EmbeddingError::Fatal(err)) => {
                handle.finish_failed(err);
                return;
            }
            Err(EmbeddingError::PerImage(_)) => {
                // Skip unreadable/non-raster individual files so one broken image doesn't abort the folder scan.
            }
        }

        handle.update_progress(
            "Scanning folder",
            completed,
            total,
            Some(format!("Compared {completed} of {total} images")),
        );
    }

    drop(encoder);

    if handle.is_cancelled() {
        handle.finish_cancelled(Some("Similarity search cancelled.".to_string()));
        return;
    }

    sort_similarity_matches(&mut ranked);
    handle.finish_completed(
        "Complete",
        total,
        total,
        Some(format!("Found {} images ranked by similarity.", ranked.len())),
        Some(ranked),
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgb, RgbImage};

    #[test]
    fn preprocesses_image_into_nchw_clip_normalized_tensor() {
        let mut img = RgbImage::new(16, 16);
        for pixel in img.pixels_mut() {
            *pixel = Rgb([255, 0, 128]);
        }
        let tensor = preprocess_clip_image(&DynamicImage::ImageRgb8(img));
        assert_eq!(tensor.len(), CLIP_TENSOR_LEN);

        let plane = (CLIP_IMAGE_SIZE * CLIP_IMAGE_SIZE) as usize;
        let expected_r = (1.0 - CLIP_MEAN[0]) / CLIP_STD[0];
        let expected_g = (0.0 - CLIP_MEAN[1]) / CLIP_STD[1];
        let expected_b = (128.0 / 255.0 - CLIP_MEAN[2]) / CLIP_STD[2];

        assert!((tensor[0] - expected_r).abs() < 1e-4);
        assert!((tensor[plane] - expected_g).abs() < 1e-4);
        assert!((tensor[2 * plane] - expected_b).abs() < 1e-4);
    }

    #[test]
    fn l2_normalizes_and_computes_cosine_similarity() {
        let mut a = vec![3.0_f32, 4.0];
        assert!(l2_normalize(&mut a));
        assert!((a[0] - 0.6).abs() < 1e-6);
        assert!((a[1] - 0.8).abs() < 1e-6);

        let mut zero = vec![0.0_f32, 0.0];
        assert!(!l2_normalize(&mut zero));

        let b = vec![0.6_f32, 0.8];
        let c = vec![-0.8_f32, 0.6];
        assert!((cosine_similarity(&a, &b) - 1.0).abs() < 1e-6);
        assert!(cosine_similarity(&a, &c).abs() < 1e-6);
    }

    #[test]
    fn ranks_candidates_descending_with_deterministic_tie_break() {
        let target = vec![1.0_f32, 0.0];
        let candidates = vec![
            ("b.jpg".to_string(), vec![0.0, 1.0]),
            ("c.jpg".to_string(), vec![0.8, 0.6]),
            ("a.jpg".to_string(), vec![0.8, 0.6]),
            ("d.jpg".to_string(), vec![1.0, 0.0]),
        ];

        let ranked = rank_similar_embeddings(&target, &candidates);
        let paths: Vec<&str> = ranked.iter().map(|m| m.path.as_str()).collect();
        assert_eq!(paths, vec!["d.jpg", "a.jpg", "c.jpg", "b.jpg"]);
        assert!((ranked[0].score - 1.0).abs() < 1e-6);
        assert!((ranked[3].score - 0.0).abs() < 1e-6);
    }

    #[test]
    fn fatal_encoder_load_error_fails_fast_without_retrying_every_candidate() {
        use crate::ai::job_manager::AiJobManager;
        use crate::ai::model_manager::ai_models_dir;
        use crate::ai::{AiJobKind, AiJobStatus};
        use tempfile::tempdir;

        let dir = tempdir().unwrap();
        let cache_dir = dir.path().join("cache");
        std::fs::create_dir_all(ai_models_dir(&cache_dir)).unwrap();
        // Write invalid runtime & vision model files so ClipVisionEncoder::load_cpu fails fatally.
        std::fs::write(runtime_file_path(&cache_dir), b"corrupt-runtime-dll").unwrap();
        std::fs::write(model_file_path(&cache_dir), b"corrupt-vision-model").unwrap();

        let target = dir.path().join("target.png");
        let cand_a = dir.path().join("cand_a.png");
        let cand_b = dir.path().join("cand_b.png");
        let cand_c = dir.path().join("cand_c.png");
        for path in [&target, &cand_a, &cand_b, &cand_c] {
            RgbImage::new(4, 4).save(path).unwrap();
        }

        // Pre-populate embedding cache for `target` so the scan enters the candidate loop.
        let target_meta = resolve_source_metadata(&target, None, None).unwrap();
        let emb_cache = embedding_cache_dir(&cache_dir);
        put_cached_embedding(
            &emb_cache,
            &EmbeddingKey {
                canonical_path: &target,
                mtime_nanos: target_meta.modified_epoch_nanos,
                file_size: target_meta.size_bytes,
                model_id: DEFAULT_MODEL_ID,
            },
            &[1.0_f32, 0.0, 0.0],
        )
        .unwrap();

        let manager = AiJobManager::default();
        let handle = manager
            .try_start_job(
                AiJobKind::FindSimilar,
                "Preparing similarity scan",
                4,
                Some("sess-1".into()),
                Some(target.to_string_lossy().into_owned()),
                None,
                None,
            )
            .expect("job should start");

        run_find_similar_job(
            &cache_dir,
            target.clone(),
            vec![target, cand_a, cand_b, cand_c],
            "balanced",
            None,
            handle,
        );

        let jobs = manager.list_jobs();
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].status, AiJobStatus::Failed);
        assert!(jobs[0].error.is_some());
        // Target matched at index 0 (completed=1), then cand_a failed fatally at index 1
        // without advancing through cand_b and cand_c.
        assert!(
            jobs[0].completed < 4,
            "expected fail-fast before scanning all candidates, got completed={}",
            jobs[0].completed
        );
    }
}
