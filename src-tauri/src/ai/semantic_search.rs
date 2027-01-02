//! CPU-only CLIP natural-language semantic search pipeline using `ort` (`load-dynamic`).
//! Encodes the user's text query once with the CLIP text encoder, reuses cached image
//! embeddings from `embedding_cache.rs` (`DEFAULT_MODEL_ID`), computes missing embeddings
//! via `ClipVisionEncoder`, and ranks candidate images by cosine similarity.

use super::clip_tokenizer::{
    file_fingerprint, load_cached_tokenizer, ClipEncodedText, FileFingerprint,
};
use super::embedding_cache::embedding_cache_dir;
use super::job_manager::{recommended_intra_op_threads, AiJobHandle};
use super::model_manager::{
    model_file_path, runtime_file_path, text_model_file_path, tokenizer_file_path,
};
use super::similarity::{
    cosine_similarity, current_ai_cache_generation, ensure_ort_environment,
    get_or_compute_embedding, l2_normalize, return_cached_session, should_retain_session_cache,
    sort_similarity_matches, take_cached_session, ClipVisionEncoder, EmbeddingContext,
    EmbeddingError, SessionCacheEntry,
};
use super::SimilarityMatch;
use crate::authority::Operation;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

const MAX_SEMANTIC_QUERY_CHARS: usize = 512;

static TEXT_ENCODER_CACHE: OnceLock<Mutex<Option<SessionCacheEntry<ClipTextEncoder>>>> =
    OnceLock::new();

fn text_encoder_cache() -> &'static Mutex<Option<SessionCacheEntry<ClipTextEncoder>>> {
    TEXT_ENCODER_CACHE.get_or_init(|| Mutex::new(None))
}

pub fn clear_cached_text_encoder() {
    if let Ok(mut guard) = text_encoder_cache().lock() {
        *guard = None;
    }
}

/// Validates and normalizes a user-supplied natural-language search query.
pub fn normalize_semantic_query(query: &str) -> Result<String, String> {
    let trimmed = query.split_whitespace().collect::<Vec<_>>().join(" ");
    if trimmed.is_empty() {
        return Err("Please enter a search description.".to_string());
    }
    let truncated: String = trimmed.chars().take(MAX_SEMANTIC_QUERY_CHARS).collect();
    Ok(truncated)
}

pub struct ClipTextEncoder {
    session: ort::session::Session,
    input_ids_name: String,
    attention_mask_name: Option<String>,
    output_index: usize,
    fingerprint: Option<FileFingerprint>,
    intra_op_threads: usize,
    cache_generation: u64,
}

impl ClipTextEncoder {
    pub fn load_cpu(
        runtime_path: &Path,
        model_path: &Path,
        intra_op_threads: usize,
    ) -> Result<Self, String> {
        let threads = intra_op_threads.max(1);
        let generation = current_ai_cache_generation();
        let fingerprint = file_fingerprint(model_path).ok();

        if let Some(fp) = fingerprint.as_ref() {
            if let Some(cached) = take_cached_session(text_encoder_cache(), fp, threads, generation)
            {
                return Ok(cached);
            }
        }

        let env = ensure_ort_environment(runtime_path)?;
        let session = ort::session::Session::builder(&env)
            .map_err(|e| format!("Failed to create ONNX text session builder: {e}"))?
            .with_intra_threads(threads)
            .map_err(|e| format!("Failed to configure ONNX text intra-op threads: {e}"))?
            .with_inter_threads(1)
            .map_err(|e| format!("Failed to configure ONNX text inter-op threads: {e}"))?
            .with_memory_pattern(false)
            .map_err(|e| format!("Failed to configure ONNX text memory pattern: {e}"))?
            .with_config_entry("session.intra_op.allow_spinning", "0")
            .map_err(|e| format!("Failed to configure ONNX text thread spinning: {e}"))?
            .commit_from_file(model_path)
            .map_err(|e| format!("Failed to load text model '{}': {e}", model_path.display()))?;

        let input_ids_name = session
            .inputs()
            .iter()
            .find(|input| input.name() == "input_ids")
            .or_else(|| session.inputs().first())
            .map(|input| input.name().to_string())
            .unwrap_or_else(|| "input_ids".to_string());

        let attention_mask_name = session
            .inputs()
            .iter()
            .find(|input| input.name() == "attention_mask")
            .map(|input| input.name().to_string());

        let output_index =
            session.outputs().iter().position(|output| output.name() == "text_embeds").unwrap_or(0);

        Ok(Self {
            session,
            input_ids_name,
            attention_mask_name,
            output_index,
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
                return_cached_session(text_encoder_cache(), fp, threads, generation, self);
                return;
            }
        }
        drop(self);
    }

    pub fn embed_tokens(
        &mut self,
        encoded: &ClipEncodedText,
        handle: &AiJobHandle,
    ) -> Result<Vec<f32>, String> {
        if handle.is_cancelled() {
            return Err("AI_JOB_CANCELLED".to_string());
        }

        let seq_len = encoded.input_ids.len();
        let input_ids_tensor =
            ort::value::Tensor::from_array(([1_usize, seq_len], encoded.input_ids.clone()))
                .map_err(|e| format!("Failed to build input_ids tensor: {e}"))?;

        let run_options = Arc::new(
            ort::session::RunOptions::new()
                .map_err(|e| format!("Failed to create ONNX RunOptions: {e}"))?,
        );
        let run_options_for_cancel = Arc::clone(&run_options);
        handle.set_terminate_hook(Box::new(move || {
            let _ = run_options_for_cancel.terminate();
        }));

        let run_result = if let Some(mask_name) = self.attention_mask_name.as_deref() {
            let mask_tensor = ort::value::Tensor::from_array((
                [1_usize, seq_len],
                encoded.attention_mask.clone(),
            ))
            .map_err(|e| format!("Failed to build attention_mask tensor: {e}"))?;
            self.session.run_with_options(
                ort::inputs![
                    self.input_ids_name.as_str() => input_ids_tensor,
                    mask_name => mask_tensor,
                ],
                &*run_options,
            )
        } else {
            self.session.run_with_options(
                ort::inputs![self.input_ids_name.as_str() => input_ids_tensor],
                &*run_options,
            )
        };
        handle.clear_terminate_hook();

        let outputs = match run_result {
            Ok(outputs) => outputs,
            Err(_) if handle.is_cancelled() => return Err("AI_JOB_CANCELLED".to_string()),
            Err(err) => return Err(format!("ONNX text inference failed: {err}")),
        };

        let output_value = &outputs[self.output_index];
        let (_shape, raw_data) = output_value
            .try_extract_tensor::<f32>()
            .map_err(|e| format!("Failed to extract text embedding tensor: {e}"))?;

        let mut embedding = raw_data.to_vec();
        if !l2_normalize(&mut embedding) {
            return Err("Text model produced a degenerate zero embedding".to_string());
        }
        Ok(embedding)
    }
}

/// Runs the full CPU natural-language semantic search pipeline on the worker thread.
pub fn run_semantic_search_job(
    app_cache_dir: &Path,
    query: String,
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

    let total = candidate_paths.len().max(1);
    let intra_op_threads = recommended_intra_op_threads(performance_mode);
    let retain_session = should_retain_session_cache(performance_mode);

    handle.update_progress("Encoding query", 0, total, Some(format!("Understanding “{query}”…")));

    let tokenizer = match load_cached_tokenizer(&tokenizer_path) {
        Ok(tokenizer) => tokenizer,
        Err(err) => {
            handle.finish_failed(err);
            return;
        }
    };
    let encoded_query = tokenizer.encode(&query);
    drop(tokenizer);

    let text_embedding = {
        let mut text_encoder =
            match ClipTextEncoder::load_cpu(&runtime_path, &text_model_path, intra_op_threads) {
                Ok(encoder) => encoder,
                Err(err) => {
                    handle.finish_failed(err);
                    return;
                }
            };
        let embed_result = text_encoder.embed_tokens(&encoded_query, &handle);
        text_encoder.release(retain_session);
        match embed_result {
            Ok(embedding) => embedding,
            Err(err) if err == "AI_JOB_CANCELLED" => {
                handle.finish_cancelled(Some("AI search cancelled.".to_string()));
                return;
            }
            Err(err) => {
                handle.finish_failed(err);
                return;
            }
        }
    };

    let expected_dim = Some(text_embedding.len());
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
    let mut vision_encoder: Option<ClipVisionEncoder> = None;
    let mut ranked: Vec<SimilarityMatch> = Vec::with_capacity(candidate_paths.len());

    for (index, candidate_path) in candidate_paths.iter().enumerate() {
        if handle.is_cancelled() {
            if let Some(enc) = vision_encoder.take() {
                enc.release(retain_session);
            }
            handle.finish_cancelled(Some("AI search cancelled.".to_string()));
            return;
        }

        let completed = index + 1;
        match get_or_compute_embedding(
            candidate_path,
            &ctx,
            &mut vision_encoder,
            expected_dim,
            &handle,
        ) {
            Ok(emb) => {
                ranked.push(SimilarityMatch {
                    path: candidate_path.to_string_lossy().into_owned(),
                    score: cosine_similarity(&text_embedding, &emb),
                });
            }
            Err(EmbeddingError::Cancelled) => {
                if let Some(enc) = vision_encoder.take() {
                    enc.release(retain_session);
                }
                handle.finish_cancelled(Some("AI search cancelled.".to_string()));
                return;
            }
            Err(EmbeddingError::Fatal(err)) => {
                if let Some(enc) = vision_encoder.take() {
                    enc.release(retain_session);
                }
                handle.finish_failed(err);
                return;
            }
            Err(EmbeddingError::PerImage(_)) => {
                // Skip unreadable/non-raster individual files so one broken image doesn't abort the search.
            }
        }

        handle.update_progress(
            "Searching folder",
            completed,
            total,
            Some(format!("Searched {completed} of {total} images")),
        );
    }

    if let Some(enc) = vision_encoder.take() {
        enc.release(retain_session);
    }

    if handle.is_cancelled() {
        handle.finish_cancelled(Some("AI search cancelled.".to_string()));
        return;
    }

    sort_similarity_matches(&mut ranked);
    handle.finish_completed(
        "Complete",
        total,
        total,
        Some(format!("Ranked {} images for “{query}”.", ranked.len())),
        Some(ranked),
    );
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::similarity::rank_similar_embeddings;

    #[test]
    fn normalize_semantic_query_trims_collapses_and_rejects_empty() {
        assert_eq!(normalize_semantic_query("  dog   on\tbeach \n").unwrap(), "dog on beach");
        assert!(normalize_semantic_query("").is_err());
        assert!(normalize_semantic_query("   \t\n  ").is_err());
    }

    #[test]
    fn normalize_semantic_query_bounds_length() {
        let long_input = "a".repeat(600);
        let normalized = normalize_semantic_query(&long_input).unwrap();
        assert_eq!(normalized.chars().count(), MAX_SEMANTIC_QUERY_CHARS);
    }

    #[test]
    fn ranks_text_image_matches_in_typical_clip_score_range() {
        let text_emb = vec![1.0_f32, 0.0, 0.0];
        let candidates = vec![
            ("sunset.jpg".to_string(), vec![0.18, 0.983_666_6, 0.0]),
            ("beach_dog.jpg".to_string(), vec![0.32, 0.947_417_5, 0.0]),
            ("portrait.jpg".to_string(), vec![0.24, 0.970_772_9, 0.0]),
        ];

        let ranked = rank_similar_embeddings(&text_emb, &candidates);
        let paths: Vec<&str> = ranked.iter().map(|m| m.path.as_str()).collect();
        assert_eq!(paths, vec!["beach_dog.jpg", "portrait.jpg", "sunset.jpg"]);
        assert!((ranked[0].score - 0.32).abs() < 1e-4);
        assert!((ranked[1].score - 0.24).abs() < 1e-4);
        assert!((ranked[2].score - 0.18).abs() < 1e-4);
    }
}
