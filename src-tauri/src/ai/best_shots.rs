//! CPU-only AI Aesthetic / "Best Shot" ranking pipeline.
//! Encodes a curated positive vs. negative photography aesthetic prompt bank once
//! with `ClipTextEncoder`, reuses cached CLIP ViT-B/32 (INT8) vision embeddings
//! from `embedding_cache.rs` (`DEFAULT_MODEL_ID`), combines aesthetic contrast with
//! log-scaled Laplacian variance sharpness (`image_analysis::compute_sharpness_score`),
//! and ranks folder photos deterministically from strongest to weakest.

use super::clip_tokenizer::ClipTokenizer;
use super::embedding_cache::{
    embedding_cache_dir, get_cached_embedding, put_cached_embedding, EmbeddingKey,
};
use super::job_manager::{recommended_intra_op_threads, AiJobHandle};
use super::model_manager::{
    model_file_path, runtime_file_path, text_model_file_path, tokenizer_file_path, DEFAULT_MODEL_ID,
};
use super::semantic_search::ClipTextEncoder;
use super::similarity::{
    cosine_similarity, load_bounded_thumbnail, ClipVisionEncoder, EmbeddingContext,
};
use super::BestShotScore;
use crate::authority::{run_captured, Operation};
use crate::image_analysis::compute_sharpness_score;
use crate::thumbnails::resolve_source_metadata;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

pub const AESTHETIC_WEIGHT: f32 = 0.70;
pub const SHARPNESS_WEIGHT: f32 = 0.30;
const AESTHETIC_SIGMOID_GAIN: f32 = 12.0;

pub const POSITIVE_AESTHETIC_PROMPTS: &[&str] = &[
    "a sharp, well-composed, award-winning professional photograph with balanced lighting",
    "a crisp, vibrant, visually striking high quality photograph",
    "a clear, in-focus photograph with great composition and natural colors",
];

pub const NEGATIVE_AESTHETIC_PROMPTS: &[&str] = &[
    "a blurry, out-of-focus, poorly exposed amateur snapshot",
    "a low quality photograph with motion blur, harsh glare, or awkward framing",
    "a dark, grainy, accidental or unflattering photo",
];

/// Computes a `[0.0, 1.0]` aesthetic score from the contrast between mean positive
/// and mean negative CLIP prompt similarities mapped through a smooth sigmoid.
pub fn compute_aesthetic_score(
    image_embedding: &[f32],
    positive_embeddings: &[Vec<f32>],
    negative_embeddings: &[Vec<f32>],
) -> f32 {
    if image_embedding.is_empty()
        || positive_embeddings.is_empty()
        || negative_embeddings.is_empty()
    {
        return 0.5;
    }

    let mean_sim = |prompts: &[Vec<f32>]| -> Option<f32> {
        let mut sum = 0.0_f64;
        let mut count = 0_usize;
        for prompt_emb in prompts {
            let sim = cosine_similarity(image_embedding, prompt_emb);
            if sim.is_finite() {
                sum += f64::from(sim);
                count += 1;
            }
        }
        if count == 0 {
            None
        } else {
            Some((sum / count as f64) as f32)
        }
    };

    let (Some(pos_mean), Some(neg_mean)) =
        (mean_sim(positive_embeddings), mean_sim(negative_embeddings))
    else {
        return 0.5;
    };

    let delta = pos_mean - neg_mean;
    if !delta.is_finite() {
        return 0.5;
    }

    let sigmoid = 1.0 / (1.0 + (-AESTHETIC_SIGMOID_GAIN * delta).exp());
    if sigmoid.is_finite() {
        sigmoid.clamp(0.0, 1.0)
    } else {
        0.5
    }
}

/// Normalizes a batch of raw Laplacian variance sharpness values into `[0.0, 1.0]`
/// using `ln_1p` min-max scaling across finite non-negative entries.
/// Non-finite or negative entries map to `0.0`.
/// When all valid entries are equal (including a single-image batch), positive values
/// map to `0.5` and `0.0` maps to `0.0`.
pub fn normalize_sharpness_scores(raw_scores: &[f32]) -> Vec<f32> {
    if raw_scores.is_empty() {
        return Vec::new();
    }

    let transformed: Vec<Option<f32>> = raw_scores
        .iter()
        .map(|&value| if value.is_finite() && value >= 0.0 { Some(value.ln_1p()) } else { None })
        .collect();

    let mut min_val = f32::INFINITY;
    let mut max_val = f32::NEG_INFINITY;
    for value in transformed.iter().flatten() {
        if *value < min_val {
            min_val = *value;
        }
        if *value > max_val {
            max_val = *value;
        }
    }

    if !min_val.is_finite() || !max_val.is_finite() {
        return vec![0.0; raw_scores.len()];
    }

    let span = max_val - min_val;
    transformed
        .into_iter()
        .map(|entry| match entry {
            None => 0.0,
            Some(log_val) if span <= 1e-6 && log_val > 0.0 => 0.5,
            Some(_) if span <= 1e-6 => 0.0,
            Some(log_val) => ((log_val - min_val) / span).clamp(0.0, 1.0),
        })
        .collect()
}

/// Combines per-image `(path, aesthetic_score, raw_sharpness)` tuples into ranked
/// `BestShotScore` entries sorted descending by `overall_score`, with deterministic
/// tie-breaks (`aesthetic_score` desc, `sharpness_score` desc, `path` asc) and
/// 1-based `rank`. Returns `None` if `cancelled` is triggered.
pub fn rank_best_shot_candidates(
    candidates: &[(String, f32, f32)],
    cancelled: Option<&AtomicBool>,
) -> Option<Vec<BestShotScore>> {
    if cancelled.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
        return None;
    }

    let raw_sharpness: Vec<f32> = candidates.iter().map(|item| item.2).collect();
    let normalized_sharpness = normalize_sharpness_scores(&raw_sharpness);

    let mut ranked: Vec<BestShotScore> = candidates
        .iter()
        .zip(normalized_sharpness)
        .map(|((path, raw_aesthetic, _), sharpness_score)| {
            let aesthetic_score =
                if raw_aesthetic.is_finite() { raw_aesthetic.clamp(0.0, 1.0) } else { 0.5 };
            let overall_score = (AESTHETIC_WEIGHT * aesthetic_score
                + SHARPNESS_WEIGHT * sharpness_score)
                .clamp(0.0, 1.0);
            BestShotScore {
                path: path.clone(),
                overall_score,
                aesthetic_score,
                sharpness_score,
                rank: 0,
            }
        })
        .collect();

    if cancelled.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
        return None;
    }

    ranked.sort_by(|left, right| {
        right
            .overall_score
            .total_cmp(&left.overall_score)
            .then_with(|| right.aesthetic_score.total_cmp(&left.aesthetic_score))
            .then_with(|| right.sharpness_score.total_cmp(&left.sharpness_score))
            .then_with(|| left.path.cmp(&right.path))
    });

    for (idx, item) in ranked.iter_mut().enumerate() {
        item.rank = idx + 1;
    }

    Some(ranked)
}

enum CandidateScoreError {
    Cancelled,
    Fatal(String),
    Skip,
}

fn score_best_shot_candidate(
    candidate_path: &Path,
    ctx: &EmbeddingContext<'_>,
    vision_encoder: &mut Option<ClipVisionEncoder>,
    positive_embeddings: &[Vec<f32>],
    negative_embeddings: &[Vec<f32>],
    handle: &AiJobHandle,
) -> Result<(String, f32, f32), CandidateScoreError> {
    if handle.is_cancelled() {
        return Err(CandidateScoreError::Cancelled);
    }

    let source_meta = run_captured(ctx.operation.cloned(), || {
        resolve_source_metadata(candidate_path, None, None)
    })
    .map_err(|err| {
        if err.starts_with("AUTHORITY_") {
            CandidateScoreError::Fatal(err)
        } else {
            CandidateScoreError::Skip
        }
    })?;
    let key = EmbeddingKey {
        canonical_path: candidate_path,
        mtime_nanos: source_meta.modified_epoch_nanos,
        file_size: source_meta.size_bytes,
        model_id: DEFAULT_MODEL_ID,
    };

    let (embedding, sharpness) = if let Some(cached) = get_cached_embedding(ctx.emb_cache_dir, &key)
    {
        let thumb_image = run_captured(ctx.operation.cloned(), || {
            load_bounded_thumbnail(candidate_path, ctx.thumbnail_cache_dir)
        })
        .map_err(|err| {
            if err.starts_with("AUTHORITY_") {
                CandidateScoreError::Fatal(err)
            } else {
                CandidateScoreError::Skip
            }
        })?;
        let sharpness = compute_sharpness_score(&thumb_image);
        drop(thumb_image);
        (cached, sharpness)
    } else {
        if vision_encoder.is_none() {
            let loaded =
                ClipVisionEncoder::load_cpu(ctx.runtime_path, ctx.model_path, ctx.intra_op_threads)
                    .map_err(CandidateScoreError::Fatal)?;
            *vision_encoder = Some(loaded);
        }

        let thumb_image = run_captured(ctx.operation.cloned(), || {
            load_bounded_thumbnail(candidate_path, ctx.thumbnail_cache_dir)
        })
        .map_err(|err| {
            if err.starts_with("AUTHORITY_") {
                CandidateScoreError::Fatal(err)
            } else {
                CandidateScoreError::Skip
            }
        })?;
        let sharpness = compute_sharpness_score(&thumb_image);

        let active_encoder = vision_encoder
            .as_mut()
            .ok_or_else(|| CandidateScoreError::Fatal("Encoder not initialized".to_string()))?;
        let embedding = match active_encoder.embed_image(&thumb_image, handle) {
            Ok(emb) => emb,
            Err(err) if err == "AI_JOB_CANCELLED" => return Err(CandidateScoreError::Cancelled),
            Err(_) => return Err(CandidateScoreError::Skip),
        };
        drop(thumb_image);

        if let Err(err) = put_cached_embedding(ctx.emb_cache_dir, &key, &embedding) {
            crate::logging::warn!(
                "ai",
                "Failed to cache CLIP embedding for '{}': {}",
                crate::logging::redact_path(candidate_path),
                err
            );
        }
        (embedding, sharpness)
    };

    let aesthetic = compute_aesthetic_score(&embedding, positive_embeddings, negative_embeddings);
    Ok((candidate_path.to_string_lossy().into_owned(), aesthetic, sharpness))
}

fn encode_prompt_group(
    prompts: &[&str],
    tokenizer: &ClipTokenizer,
    text_encoder: &mut ClipTextEncoder,
    handle: &AiJobHandle,
    completed_offset: usize,
    prompt_total: usize,
) -> Result<Vec<Vec<f32>>, String> {
    let mut embeddings = Vec::with_capacity(prompts.len());
    for (idx, &prompt) in prompts.iter().enumerate() {
        if handle.is_cancelled() {
            return Err("AI_JOB_CANCELLED".to_string());
        }
        let encoded = tokenizer.encode(prompt);
        let emb = text_encoder.embed_tokens(&encoded, handle)?;
        embeddings.push(emb);
        let completed = completed_offset + idx + 1;
        handle.update_progress(
            "Preparing aesthetic rubric",
            completed,
            prompt_total,
            Some(format!("Prepared {completed} of {prompt_total} aesthetic prompts")),
        );
    }
    Ok(embeddings)
}

/// Runs the full CPU Best Shot / Aesthetic Ranking pipeline on the worker thread.
pub fn run_rank_best_shots_job(
    app_cache_dir: &Path,
    candidate_paths: Vec<PathBuf>,
    performance_mode: &str,
    operation: Option<Operation>,
    handle: AiJobHandle,
) {
    let runtime_path = runtime_file_path(app_cache_dir);
    let vision_model_path = model_file_path(app_cache_dir);
    let text_model_path = text_model_file_path(app_cache_dir);
    let tokenizer_path = tokenizer_file_path(app_cache_dir);

    if !runtime_path.is_file()
        || !vision_model_path.is_file()
        || !text_model_path.is_file()
        || !tokenizer_path.is_file()
    {
        handle.finish_failed("AI_MODEL_NOT_INSTALLED");
        return;
    }

    if handle.is_cancelled() {
        handle.finish_cancelled(Some("Best shot ranking cancelled.".to_string()));
        return;
    }

    let intra_op_threads = recommended_intra_op_threads(performance_mode);
    let prompt_total = (POSITIVE_AESTHETIC_PROMPTS.len() + NEGATIVE_AESTHETIC_PROMPTS.len()).max(1);
    handle.update_progress(
        "Preparing aesthetic rubric",
        0,
        prompt_total,
        Some("Loading CLIP text encoder…".to_string()),
    );

    let tokenizer = match ClipTokenizer::from_file(&tokenizer_path) {
        Ok(tokenizer) => tokenizer,
        Err(err) => {
            handle.finish_failed(err);
            return;
        }
    };

    let (positive_embeddings, negative_embeddings) = {
        let mut text_encoder =
            match ClipTextEncoder::load_cpu(&runtime_path, &text_model_path, intra_op_threads) {
                Ok(encoder) => encoder,
                Err(err) => {
                    handle.finish_failed(err);
                    return;
                }
            };

        let positive = match encode_prompt_group(
            POSITIVE_AESTHETIC_PROMPTS,
            &tokenizer,
            &mut text_encoder,
            &handle,
            0,
            prompt_total,
        ) {
            Ok(embeddings) => embeddings,
            Err(err) if err == "AI_JOB_CANCELLED" => {
                handle.finish_cancelled(Some("Best shot ranking cancelled.".to_string()));
                return;
            }
            Err(err) => {
                handle.finish_failed(err);
                return;
            }
        };

        let negative = match encode_prompt_group(
            NEGATIVE_AESTHETIC_PROMPTS,
            &tokenizer,
            &mut text_encoder,
            &handle,
            POSITIVE_AESTHETIC_PROMPTS.len(),
            prompt_total,
        ) {
            Ok(embeddings) => embeddings,
            Err(err) if err == "AI_JOB_CANCELLED" => {
                handle.finish_cancelled(Some("Best shot ranking cancelled.".to_string()));
                return;
            }
            Err(err) => {
                handle.finish_failed(err);
                return;
            }
        };

        (positive, negative)
    };
    drop(tokenizer);

    let thumbnail_cache_dir = app_cache_dir.join("thumbnails");
    let emb_cache_dir = embedding_cache_dir(app_cache_dir);
    let ctx = EmbeddingContext {
        thumbnail_cache_dir: &thumbnail_cache_dir,
        emb_cache_dir: &emb_cache_dir,
        runtime_path: &runtime_path,
        model_path: &vision_model_path,
        intra_op_threads,
        operation: operation.as_ref(),
    };

    let total = candidate_paths.len().max(1);
    let mut vision_encoder: Option<ClipVisionEncoder> = None;
    let mut scored_candidates: Vec<(String, f32, f32)> = Vec::with_capacity(candidate_paths.len());

    for (index, candidate_path) in candidate_paths.iter().enumerate() {
        if handle.is_cancelled() {
            handle.finish_cancelled(Some("Best shot ranking cancelled.".to_string()));
            return;
        }

        match score_best_shot_candidate(
            candidate_path,
            &ctx,
            &mut vision_encoder,
            &positive_embeddings,
            &negative_embeddings,
            &handle,
        ) {
            Ok(scored) => scored_candidates.push(scored),
            Err(CandidateScoreError::Cancelled) => {
                handle.finish_cancelled(Some("Best shot ranking cancelled.".to_string()));
                return;
            }
            Err(CandidateScoreError::Fatal(err)) => {
                handle.finish_failed(err);
                return;
            }
            Err(CandidateScoreError::Skip) => {
                // Skip unreadable/non-raster individual files so one broken image doesn't abort ranking.
            }
        }

        let completed = index + 1;
        handle.update_progress(
            "Scoring photos",
            completed,
            total,
            Some(format!("Scored {completed} of {total} photos")),
        );
    }

    drop(vision_encoder);

    if handle.is_cancelled() {
        handle.finish_cancelled(Some("Best shot ranking cancelled.".to_string()));
        return;
    }

    handle.update_progress("Ranking best shots", total, total, Some("Ranking photos…".to_string()));

    let cancel_flag = handle.cancel_flag();
    let Some(ranked) = rank_best_shot_candidates(&scored_candidates, Some(&cancel_flag)) else {
        handle.finish_cancelled(Some("Best shot ranking cancelled.".to_string()));
        return;
    };

    let summary = if ranked.is_empty() {
        "No readable photos to rank".to_string()
    } else if ranked.len() == 1 {
        "Ranked 1 photo".to_string()
    } else {
        format!("Ranked {} photos", ranked.len())
    };
    handle.finish_completed_best_shots(ranked, Some(summary));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aesthetic_prompt_banks_are_balanced_and_non_empty() {
        assert_eq!(POSITIVE_AESTHETIC_PROMPTS.len(), 3);
        assert_eq!(NEGATIVE_AESTHETIC_PROMPTS.len(), 3);
        for prompt in POSITIVE_AESTHETIC_PROMPTS.iter().chain(NEGATIVE_AESTHETIC_PROMPTS.iter()) {
            assert!(!prompt.trim().is_empty());
        }
    }

    #[test]
    fn compute_aesthetic_score_reflects_positive_negative_contrast_and_bounds() {
        let pos = vec![vec![1.0_f32, 0.0]];
        let neg = vec![vec![0.0_f32, 1.0]];

        let high = compute_aesthetic_score(&[1.0, 0.0], &pos, &neg);
        let neutral = compute_aesthetic_score(
            &[std::f32::consts::FRAC_1_SQRT_2, std::f32::consts::FRAC_1_SQRT_2],
            &pos,
            &neg,
        );
        let low = compute_aesthetic_score(&[0.0, 1.0], &pos, &neg);

        assert!(high > 0.95 && high <= 1.0, "expected high score, got {high}");
        assert!((neutral - 0.5).abs() < 1e-5, "expected neutral 0.5, got {neutral}");
        assert!(low >= 0.0 && low < 0.05, "expected low score, got {low}");

        // Edge cases fall back cleanly to 0.5
        assert_eq!(compute_aesthetic_score(&[], &pos, &neg), 0.5);
        assert_eq!(compute_aesthetic_score(&[1.0, 0.0], &[], &neg), 0.5);
        assert_eq!(compute_aesthetic_score(&[1.0, 0.0], &pos, &[]), 0.5);
    }

    #[test]
    fn normalize_sharpness_scores_handles_empty_single_uniform_spread_and_non_finite() {
        assert!(normalize_sharpness_scores(&[]).is_empty());

        // Single positive -> 0.5; single zero -> 0.0
        assert_eq!(normalize_sharpness_scores(&[250.0]), vec![0.5]);
        assert_eq!(normalize_sharpness_scores(&[0.0]), vec![0.0]);

        // Uniform positive -> 0.5; uniform zero -> 0.0
        assert_eq!(normalize_sharpness_scores(&[120.0, 120.0, 120.0]), vec![0.5, 0.5, 0.5]);
        assert_eq!(normalize_sharpness_scores(&[0.0, 0.0]), vec![0.0, 0.0]);

        // Spread uses ln_1p min-max into [0.0, 1.0]
        let spread = normalize_sharpness_scores(&[0.0, 10.0, 1000.0]);
        assert!((spread[0] - 0.0).abs() < 1e-6);
        assert!(spread[1] > 0.25 && spread[1] < 0.5, "log-scaled mid value got {}", spread[1]);
        assert!((spread[2] - 1.0).abs() < 1e-6);

        // Non-finite and negative values map to 0.0 without corrupting valid values
        let mixed = normalize_sharpness_scores(&[f32::NAN, -5.0, 10.0, f32::INFINITY, 1000.0]);
        assert_eq!(mixed[0], 0.0);
        assert_eq!(mixed[1], 0.0);
        assert!((mixed[2] - 0.0).abs() < 1e-6);
        assert_eq!(mixed[3], 0.0);
        assert!((mixed[4] - 1.0).abs() < 1e-6);

        // All invalid -> all 0.0
        assert_eq!(normalize_sharpness_scores(&[f32::NAN, -1.0, f32::NEG_INFINITY]), vec![0.0; 3]);
    }

    #[test]
    fn rank_best_shot_candidates_computes_composite_ranks_and_breaks_ties_deterministically() {
        let candidates = vec![
            // Highest aesthetic + sharpest -> rank 1
            ("b_best.jpg".to_string(), 0.90, 1000.0),
            // Exact tie on overall, aesthetic, and sharpness -> path ascending tie-break
            ("z_tie.jpg".to_string(), 0.70, 100.0),
            ("a_tie.jpg".to_string(), 0.70, 100.0),
            // Weakest -> rank 4
            ("c_blur.jpg".to_string(), 0.20, 0.0),
        ];

        let ranked = rank_best_shot_candidates(&candidates, None).expect("not cancelled");
        let paths: Vec<&str> = ranked.iter().map(|s| s.path.as_str()).collect();
        let ranks: Vec<usize> = ranked.iter().map(|s| s.rank).collect();

        assert_eq!(paths, vec!["b_best.jpg", "a_tie.jpg", "z_tie.jpg", "c_blur.jpg"]);
        assert_eq!(ranks, vec![1, 2, 3, 4]);

        // Verify composite weighting: 0.70 * 0.90 + 0.30 * 1.0 = 0.93
        assert!((ranked[0].overall_score - 0.93).abs() < 1e-5);
        assert!((ranked[0].aesthetic_score - 0.90).abs() < 1e-5);
        assert!((ranked[0].sharpness_score - 1.0).abs() < 1e-5);

        // Weakest: 0.70 * 0.20 + 0.30 * 0.0 = 0.14
        assert!((ranked[3].overall_score - 0.14).abs() < 1e-5);
    }

    #[test]
    fn rank_best_shot_candidates_tie_breaks_overall_by_aesthetic_then_sharpness() {
        // Construct two candidates with identical overall_score:
        // high_aesthetic: aesthetic=0.80, sharpness_norm=0.0 => 0.70*0.80 + 0.30*0.0 = 0.56
        // high_sharpness: aesthetic=0.37142857, sharpness_norm=1.0 => 0.70*0.37142857 + 0.30*1.0 = 0.56
        let candidates = vec![
            ("a_sharp.jpg".to_string(), 0.26 / 0.70, 1000.0),
            ("z_aesthetic.jpg".to_string(), 0.80, 0.0),
        ];
        let ranked = rank_best_shot_candidates(&candidates, None).expect("not cancelled");
        assert!((ranked[0].overall_score - ranked[1].overall_score).abs() < 1e-5);
        assert_eq!(ranked[0].path, "z_aesthetic.jpg");
        assert_eq!(ranked[1].path, "a_sharp.jpg");
    }

    #[test]
    fn rank_best_shot_candidates_returns_none_when_cancelled() {
        let candidates = vec![("a.jpg".to_string(), 0.8, 100.0)];
        let flag = AtomicBool::new(true);
        assert!(rank_best_shot_candidates(&candidates, Some(&flag)).is_none());
    }
}
