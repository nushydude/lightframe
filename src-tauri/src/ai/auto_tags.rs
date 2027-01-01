//! CPU-only CLIP zero-shot auto-tagging pipeline.
//! Encodes a curated bank of photography category prompts once with `ClipTextEncoder`,
//! reuses cached image embeddings from `embedding_cache.rs` (`DEFAULT_MODEL_ID`),
//! computes missing embeddings lazily via `ClipVisionEncoder`, and assigns top
//! matching category tags per image with cooperative and mid-inference cancellation.

use super::clip_tokenizer::ClipTokenizer;
use super::embedding_cache::embedding_cache_dir;
use super::job_manager::{recommended_intra_op_threads, AiJobHandle};
use super::model_manager::{
    model_file_path, runtime_file_path, text_model_file_path, tokenizer_file_path,
};
use super::semantic_search::ClipTextEncoder;
use super::similarity::{
    cosine_similarity, get_or_compute_embedding, ClipVisionEncoder, EmbeddingContext,
    EmbeddingError,
};
use super::{AutoTagScore, ImageAutoTags};
use crate::authority::Operation;
use std::cmp::Ordering as CmpOrdering;
use std::path::{Path, PathBuf};

pub const DEFAULT_AUTO_TAG_MIN_SCORE: f32 = 0.22;
pub const DEFAULT_MAX_TAGS_PER_IMAGE: usize = 3;

pub const DEFAULT_AUTO_TAG_LABELS: &[(&str, &str)] = &[
    ("People", "a photo of a person or people"),
    ("Portraits", "a close-up portrait photo of a person"),
    ("Animals", "a photo of an animal or pet"),
    ("Nature", "a photo of nature, forest, trees, or mountains"),
    ("Landscapes", "a scenic outdoor landscape photo"),
    ("Beach & Water", "a photo of a beach, ocean, lake, or water"),
    ("Sunset & Sky", "a photo of a sunset, sunrise, or dramatic sky"),
    ("City & Architecture", "a photo of city streets, buildings, or architecture"),
    ("Food & Drink", "a photo of food, a meal, or drinks"),
    ("Vehicles", "a photo of a car, motorcycle, train, or airplane"),
    ("Indoors", "an indoor photo of a room or interior space"),
    ("Night", "a night photo taken in low light or darkness"),
    ("Flowers & Plants", "a photo of flowers or plants"),
    ("Screenshots", "a computer or phone screenshot of a user interface"),
    ("Documents & Text", "a photo of a document, receipt, book page, or printed text"),
    ("Art & Illustration", "a digital illustration, painting, or drawing"),
];

/// Assigns up to `max_tags` zero-shot category tags whose cosine similarity with
/// `image_embedding` is finite and at least `min_score`.
/// Scores are clamped to `[0.0, 1.0]`, sorted descending by score with a
/// deterministic ascending tie-break on `label`.
pub fn assign_zero_shot_tags(
    image_embedding: &[f32],
    label_embeddings: &[(String, Vec<f32>)],
    min_score: f32,
    max_tags: usize,
) -> Vec<AutoTagScore> {
    if image_embedding.is_empty() || max_tags == 0 || !min_score.is_finite() {
        return Vec::new();
    }

    let mut matched: Vec<AutoTagScore> = label_embeddings
        .iter()
        .filter_map(|(label, label_emb)| {
            let raw_score = cosine_similarity(image_embedding, label_emb);
            if !raw_score.is_finite() || raw_score < min_score {
                return None;
            }
            Some(AutoTagScore { label: label.clone(), score: raw_score.clamp(0.0, 1.0) })
        })
        .collect();

    matched.sort_by(|left, right| {
        right
            .score
            .partial_cmp(&left.score)
            .unwrap_or(CmpOrdering::Equal)
            .then_with(|| left.label.cmp(&right.label))
    });
    matched.truncate(max_tags);
    matched
}

/// Runs the full CPU zero-shot auto-tagging pipeline on the worker thread.
pub fn run_auto_tag_job(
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
        handle.finish_cancelled(Some("Auto-tagging cancelled.".to_string()));
        return;
    }

    let intra_op_threads = recommended_intra_op_threads(performance_mode);
    let label_total = DEFAULT_AUTO_TAG_LABELS.len().max(1);
    handle.update_progress(
        "Encoding category labels",
        0,
        label_total,
        Some("Loading CLIP text encoder…".to_string()),
    );

    let tokenizer = match ClipTokenizer::from_file(&tokenizer_path) {
        Ok(tokenizer) => tokenizer,
        Err(err) => {
            handle.finish_failed(err);
            return;
        }
    };

    let label_embeddings: Vec<(String, Vec<f32>)> = {
        let mut text_encoder =
            match ClipTextEncoder::load_cpu(&runtime_path, &text_model_path, intra_op_threads) {
                Ok(encoder) => encoder,
                Err(err) => {
                    handle.finish_failed(err);
                    return;
                }
            };

        let mut embeddings = Vec::with_capacity(DEFAULT_AUTO_TAG_LABELS.len());
        for (idx, &(label, prompt)) in DEFAULT_AUTO_TAG_LABELS.iter().enumerate() {
            if handle.is_cancelled() {
                handle.finish_cancelled(Some("Auto-tagging cancelled.".to_string()));
                return;
            }
            let encoded = tokenizer.encode(prompt);
            match text_encoder.embed_tokens(&encoded, &handle) {
                Ok(emb) => embeddings.push((label.to_string(), emb)),
                Err(err) if err == "AI_JOB_CANCELLED" => {
                    handle.finish_cancelled(Some("Auto-tagging cancelled.".to_string()));
                    return;
                }
                Err(err) => {
                    handle.finish_failed(err);
                    return;
                }
            }
            let completed = idx + 1;
            handle.update_progress(
                "Encoding category labels",
                completed,
                label_total,
                Some(format!("Prepared {completed} of {label_total} categories")),
            );
        }
        embeddings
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
    let mut results: Vec<ImageAutoTags> = Vec::with_capacity(candidate_paths.len());
    let mut tagged_count = 0_usize;

    for (index, candidate_path) in candidate_paths.iter().enumerate() {
        if handle.is_cancelled() {
            handle.finish_cancelled(Some("Auto-tagging cancelled.".to_string()));
            return;
        }

        let completed = index + 1;
        match get_or_compute_embedding(candidate_path, &ctx, &mut vision_encoder, &handle) {
            Ok(emb) => {
                let tags = assign_zero_shot_tags(
                    &emb,
                    &label_embeddings,
                    DEFAULT_AUTO_TAG_MIN_SCORE,
                    DEFAULT_MAX_TAGS_PER_IMAGE,
                );
                if !tags.is_empty() {
                    tagged_count += 1;
                    results.push(ImageAutoTags {
                        path: candidate_path.to_string_lossy().into_owned(),
                        tags,
                    });
                }
            }
            Err(EmbeddingError::Cancelled) => {
                handle.finish_cancelled(Some("Auto-tagging cancelled.".to_string()));
                return;
            }
            Err(EmbeddingError::Fatal(err)) => {
                handle.finish_failed(err);
                return;
            }
            Err(EmbeddingError::PerImage(_)) => {
                // Skip unreadable/non-raster individual files so one broken image doesn't abort tagging.
            }
        }

        handle.update_progress(
            "Tagging photos",
            completed,
            total,
            Some(format!("Analyzed {completed} of {total} photos")),
        );
    }

    drop(vision_encoder);

    if handle.is_cancelled() {
        handle.finish_cancelled(Some("Auto-tagging cancelled.".to_string()));
        return;
    }

    let summary = if tagged_count == 0 {
        "No matching categories found".to_string()
    } else {
        format!("Tagged {tagged_count} of {} photos", candidate_paths.len())
    };
    handle.complete_with_auto_tags(summary, results);
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn assign_zero_shot_tags_filters_sorts_and_caps() {
        let image_emb = vec![1.0_f32, 0.0, 0.0];
        let label_embeddings = vec![
            ("Low".to_string(), vec![0.15, 0.988_686, 0.0]),
            ("Nature".to_string(), vec![0.35, 0.936_749_7, 0.0]),
            ("Landscapes".to_string(), vec![0.45, 0.893_028_56, 0.0]),
            ("Sunset & Sky".to_string(), vec![0.28, 0.96, 0.0]),
            ("Beach & Water".to_string(), vec![0.24, 0.970_772_9, 0.0]),
        ];

        let tags = assign_zero_shot_tags(
            &image_emb,
            &label_embeddings,
            DEFAULT_AUTO_TAG_MIN_SCORE,
            DEFAULT_MAX_TAGS_PER_IMAGE,
        );

        let labels: Vec<&str> = tags.iter().map(|t| t.label.as_str()).collect();
        assert_eq!(labels, vec!["Landscapes", "Nature", "Sunset & Sky"]);
        assert!((tags[0].score - 0.45).abs() < 1e-4);
        assert!((tags[1].score - 0.35).abs() < 1e-4);
        assert!((tags[2].score - 0.28).abs() < 1e-4);
    }

    #[test]
    fn assign_zero_shot_tags_breaks_ties_deterministically_by_label() {
        let image_emb = vec![1.0_f32, 0.0];
        let label_embeddings = vec![
            ("Vehicles".to_string(), vec![0.3, 0.953_939_2]),
            ("Animals".to_string(), vec![0.3, 0.953_939_2]),
            ("Nature".to_string(), vec![0.3, 0.953_939_2]),
        ];

        let tags = assign_zero_shot_tags(&image_emb, &label_embeddings, 0.22, 3);
        let labels: Vec<&str> = tags.iter().map(|t| t.label.as_str()).collect();
        assert_eq!(labels, vec!["Animals", "Nature", "Vehicles"]);
    }

    #[test]
    fn assign_zero_shot_tags_ignores_nan_and_below_threshold() {
        let image_emb = vec![1.0_f32, 0.0];
        let label_embeddings = vec![
            ("NanLabel".to_string(), vec![f32::NAN, 0.0]),
            ("Negative".to_string(), vec![-0.5, 0.866_025_4]),
            ("Below".to_string(), vec![0.219, 0.975_725]),
            ("Exact".to_string(), vec![0.22, 0.975_499_9]),
        ];

        let tags = assign_zero_shot_tags(&image_emb, &label_embeddings, 0.22, 3);
        assert_eq!(tags.len(), 1);
        assert_eq!(tags[0].label, "Exact");
        assert!((tags[0].score - 0.22).abs() < 1e-5);

        assert!(assign_zero_shot_tags(&[], &label_embeddings, 0.22, 3).is_empty());
        assert!(assign_zero_shot_tags(&image_emb, &label_embeddings, 0.22, 0).is_empty());
        assert!(assign_zero_shot_tags(&image_emb, &label_embeddings, f32::NAN, 3).is_empty());
    }

    #[test]
    fn default_auto_tag_labels_are_unique_and_non_empty() {
        assert_eq!(DEFAULT_AUTO_TAG_LABELS.len(), 16);
        let mut seen = HashSet::new();
        for &(label, prompt) in DEFAULT_AUTO_TAG_LABELS {
            assert!(!label.trim().is_empty(), "label must not be empty");
            assert!(!prompt.trim().is_empty(), "prompt must not be empty");
            assert!(seen.insert(label), "duplicate auto-tag label: {label}");
        }
    }
}
