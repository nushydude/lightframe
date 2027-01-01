//! CPU-only AI Aesthetic / "Best Shot" ranking pipeline.
//! Encodes a curated positive vs. negative photography aesthetic prompt bank once
//! with `ClipTextEncoder` (caching the encoded vectors across scans until idle trim
//! or model deletion), reuses cached CLIP ViT-B/32 (INT8) vision embeddings AND
//! cached thumbnail sharpness from `embedding_cache.rs` (`DEFAULT_MODEL_ID`) to avoid
//! redundant disk re-decodes on cache hits, combines aesthetic contrast with
//! log-scaled Laplacian variance sharpness (`image_analysis::compute_sharpness_score`),
//! and ranks folder photos deterministically from strongest to weakest.

use super::clip_tokenizer::{
    file_fingerprint, load_cached_tokenizer, ClipTokenizer, FileFingerprint,
};
use super::embedding_cache::{
    embedding_cache_dir, get_cached_embedding_entry, put_cached_embedding_with_sharpness,
    EmbeddingKey,
};
use super::job_manager::{recommended_intra_op_threads, AiJobHandle};
use super::model_manager::{
    model_file_path, runtime_file_path, text_model_file_path, tokenizer_file_path, DEFAULT_MODEL_ID,
};
use super::semantic_search::ClipTextEncoder;
use super::similarity::{
    cosine_similarity, current_ai_cache_generation, load_bounded_thumbnail,
    should_retain_session_cache, ClipVisionEncoder, EmbeddingContext,
};
use super::BestShotScore;
use crate::authority::{run_captured, Operation};
use crate::image_analysis::compute_sharpness_score;
use crate::thumbnails::resolve_source_metadata;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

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

type AestheticPromptBank = (Vec<Vec<f32>>, Vec<Vec<f32>>);

struct CachedAestheticPrompts {
    text_model_fp: FileFingerprint,
    tokenizer_fp: FileFingerprint,
    generation: u64,
    bank: Arc<AestheticPromptBank>,
}

static AESTHETIC_PROMPT_CACHE: OnceLock<Mutex<Option<CachedAestheticPrompts>>> = OnceLock::new();

fn aesthetic_prompt_cache() -> &'static Mutex<Option<CachedAestheticPrompts>> {
    AESTHETIC_PROMPT_CACHE.get_or_init(|| Mutex::new(None))
}

/// Clears cached static aesthetic prompt embeddings (called on idle trim and model deletion).
pub fn clear_cached_aesthetic_prompts() {
    if let Ok(mut guard) = aesthetic_prompt_cache().lock() {
        *guard = None;
    }
}

fn get_or_encode_aesthetic_prompts(
    text_model_path: &Path,
    tokenizer_path: &Path,
    encode_fn: impl FnOnce() -> Result<AestheticPromptBank, String>,
) -> Result<Arc<AestheticPromptBank>, String> {
    let text_fp = file_fingerprint(text_model_path)?;
    let tok_fp = file_fingerprint(tokenizer_path)?;
    let generation = current_ai_cache_generation();

    {
        let guard = aesthetic_prompt_cache().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(cached) = guard.as_ref() {
            if cached.generation == generation
                && cached.text_model_fp == text_fp
                && cached.tokenizer_fp == tok_fp
            {
                return Ok(Arc::clone(&cached.bank));
            }
        }
    }

    let computed = Arc::new(encode_fn()?);
    if current_ai_cache_generation() == generation {
        let mut guard = aesthetic_prompt_cache().lock().unwrap_or_else(|e| e.into_inner());
        if current_ai_cache_generation() == generation {
            *guard = Some(CachedAestheticPrompts {
                text_model_fp: text_fp,
                tokenizer_fp: tok_fp,
                generation,
                bank: Arc::clone(&computed),
            });
        }
    }
    Ok(computed)
}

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
    expected_dim: Option<usize>,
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

    let (embedding, sharpness) = if let Some(cached) =
        get_cached_embedding_entry(ctx.emb_cache_dir, &key, expected_dim)
    {
        if let Some(cached_sharpness) = cached.sharpness_score {
            // Full cache hit: zero thumbnail disk re-decode needed!
            (cached.embedding, cached_sharpness)
        } else {
            // Legacy v1 cache entry without sharpness: decode once and upgrade entry to v2.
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
            let _ = put_cached_embedding_with_sharpness(
                ctx.emb_cache_dir,
                &key,
                &cached.embedding,
                Some(sharpness),
            );
            (cached.embedding, sharpness)
        }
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
            Err(err) if err == "AI_JOB_CANCELLED" => {
                return Err(CandidateScoreError::Cancelled);
            }
            Err(_) => return Err(CandidateScoreError::Skip),
        };
        drop(thumb_image);

        if let Err(err) = put_cached_embedding_with_sharpness(
            ctx.emb_cache_dir,
            &key,
            &embedding,
            Some(sharpness),
        ) {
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
    let retain_session = should_retain_session_cache(performance_mode);
    let prompt_total = (POSITIVE_AESTHETIC_PROMPTS.len() + NEGATIVE_AESTHETIC_PROMPTS.len()).max(1);
    handle.update_progress(
        "Preparing aesthetic rubric",
        0,
        prompt_total,
        Some("Preparing CLIP aesthetic rubric…".to_string()),
    );

    let prompt_bank =
        match get_or_encode_aesthetic_prompts(&text_model_path, &tokenizer_path, || {
            let tokenizer = load_cached_tokenizer(&tokenizer_path)?;
            let mut text_encoder =
                ClipTextEncoder::load_cpu(&runtime_path, &text_model_path, intra_op_threads)?;

            let positive = match encode_prompt_group(
                POSITIVE_AESTHETIC_PROMPTS,
                &tokenizer,
                &mut text_encoder,
                &handle,
                0,
                prompt_total,
            ) {
                Ok(embeddings) => embeddings,
                Err(err) => {
                    text_encoder.release(retain_session);
                    return Err(err);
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
                Err(err) => {
                    text_encoder.release(retain_session);
                    return Err(err);
                }
            };

            text_encoder.release(retain_session);
            Ok((positive, negative))
        }) {
            Ok(bank) => bank,
            Err(err) if err == "AI_JOB_CANCELLED" => {
                handle.finish_cancelled(Some("Best shot ranking cancelled.".to_string()));
                return;
            }
            Err(err) => {
                handle.finish_failed(err);
                return;
            }
        };

    let (positive_embeddings, negative_embeddings) = (&prompt_bank.0, &prompt_bank.1);
    let expected_dim = positive_embeddings.first().map(Vec::len);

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
            if let Some(enc) = vision_encoder.take() {
                enc.release(retain_session);
            }
            handle.finish_cancelled(Some("Best shot ranking cancelled.".to_string()));
            return;
        }

        match score_best_shot_candidate(
            candidate_path,
            &ctx,
            &mut vision_encoder,
            positive_embeddings,
            negative_embeddings,
            expected_dim,
            &handle,
        ) {
            Ok(scored) => scored_candidates.push(scored),
            Err(CandidateScoreError::Cancelled) => {
                if let Some(enc) = vision_encoder.take() {
                    enc.release(retain_session);
                }
                handle.finish_cancelled(Some("Best shot ranking cancelled.".to_string()));
                return;
            }
            Err(CandidateScoreError::Fatal(err)) => {
                if let Some(enc) = vision_encoder.take() {
                    enc.release(retain_session);
                }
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

    if let Some(enc) = vision_encoder.take() {
        enc.release(retain_session);
    }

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
    use std::sync::atomic::AtomicUsize;
    use tempfile::tempdir;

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
        assert!((0.0..0.05).contains(&low), "expected low score, got {low}");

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

    #[test]
    fn aesthetic_prompt_cache_reuses_encoded_prompts_and_invalidates_on_clear() {
        let _lock = crate::ai::ai_cache_test_lock();
        let dir = tempdir().unwrap();
        let text_path = dir.path().join("text.onnx");
        let tok_path = dir.path().join("tok.json");
        std::fs::write(&text_path, b"text-model-v1").unwrap();
        std::fs::write(&tok_path, b"tok-v1").unwrap();

        clear_cached_aesthetic_prompts();
        let calls = AtomicUsize::new(0);

        let first = get_or_encode_aesthetic_prompts(&text_path, &tok_path, || {
            calls.fetch_add(1, Ordering::SeqCst);
            Ok((vec![vec![1.0, 0.0]], vec![vec![0.0, 1.0]]))
        })
        .expect("first encode");
        let second = get_or_encode_aesthetic_prompts(&text_path, &tok_path, || {
            calls.fetch_add(1, Ordering::SeqCst);
            Ok((vec![vec![0.0, 1.0]], vec![vec![1.0, 0.0]]))
        })
        .expect("cached hit");

        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert!(Arc::ptr_eq(&first, &second));

        clear_cached_aesthetic_prompts();
        let third = get_or_encode_aesthetic_prompts(&text_path, &tok_path, || {
            calls.fetch_add(1, Ordering::SeqCst);
            Ok((vec![vec![0.0, 1.0]], vec![vec![1.0, 0.0]]))
        })
        .expect("re-encoded after clear");
        assert_eq!(calls.load(Ordering::SeqCst), 2);
        assert!(!Arc::ptr_eq(&first, &third));
    }

    #[test]
    fn score_best_shot_candidate_reuses_cached_sharpness_without_redecoding_image() {
        use crate::ai::job_manager::AiJobManager;
        use crate::ai::AiJobKind;

        let dir = tempdir().unwrap();
        let img_path = dir.path().join("not_even_a_valid_image.png");
        // Write non-image bytes: if score_best_shot_candidate tried to decode the image/thumbnail,
        // it would fail with Skip. With cached embedding + sharpness in v2 format, it must succeed!
        std::fs::write(&img_path, b"not-a-valid-png").unwrap();

        let source_meta = resolve_source_metadata(&img_path, None, None).unwrap();
        let emb_cache_dir = embedding_cache_dir(dir.path());
        put_cached_embedding_with_sharpness(
            &emb_cache_dir,
            &EmbeddingKey {
                canonical_path: &img_path,
                mtime_nanos: source_meta.modified_epoch_nanos,
                file_size: source_meta.size_bytes,
                model_id: DEFAULT_MODEL_ID,
            },
            &[1.0_f32, 0.0],
            Some(420.5),
        )
        .unwrap();

        let thumb_dir = dir.path().join("thumbnails");
        let missing_model = dir.path().join("missing.onnx");
        let ctx = EmbeddingContext {
            thumbnail_cache_dir: &thumb_dir,
            emb_cache_dir: &emb_cache_dir,
            runtime_path: &missing_model,
            model_path: &missing_model,
            intra_op_threads: 1,
            operation: None,
        };
        let manager = AiJobManager::default();
        let handle = manager
            .try_start_job(AiJobKind::RankBestShots, "Scoring", 1, None, None, None, None)
            .unwrap();

        let mut encoder = None;
        let (path, aesthetic, sharpness) = score_best_shot_candidate(
            &img_path,
            &ctx,
            &mut encoder,
            &[vec![1.0, 0.0]],
            &[vec![0.0, 1.0]],
            Some(2),
            &handle,
        )
        .ok()
        .expect("cached embedding + sharpness should succeed without decoding disk image");

        assert_eq!(path, img_path.to_string_lossy());
        assert!(aesthetic > 0.95);
        assert!((sharpness - 420.5).abs() < 1e-4);
        assert!(encoder.is_none());
        handle.finish_cancelled(None);
    }
}
