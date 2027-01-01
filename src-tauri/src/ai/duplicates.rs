//! CPU-only near-duplicate & visual cluster culling pipeline.
//! Reuses cached CLIP ViT-B/32 (INT8) vision embeddings and LightFrame's Laplacian
//! variance sharpness scoring (`image_analysis::compute_sharpness_score`) to group
//! visually near-duplicate images via deterministic Union-Find clustering.

use super::embedding_cache::{
    embedding_cache_dir, get_cached_embedding, put_cached_embedding, EmbeddingKey,
};
use super::job_manager::{recommended_intra_op_threads, AiJobHandle};
use super::model_manager::{model_file_path, runtime_file_path, DEFAULT_MODEL_ID};
use super::similarity::{
    cosine_similarity, load_bounded_thumbnail, ClipVisionEncoder, EmbeddingContext,
};
use super::{DuplicateCluster, DuplicateClusterMember};
use crate::authority::{run_captured, Operation};
use crate::image_analysis::compute_sharpness_score;
use crate::thumbnails::resolve_source_metadata;
use std::cmp::Ordering as CmpOrdering;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

pub const DEFAULT_DUPLICATE_SIMILARITY_THRESHOLD: f32 = 0.88;
pub const MIN_DUPLICATE_SIMILARITY_THRESHOLD: f32 = 0.70;
pub const MAX_DUPLICATE_SIMILARITY_THRESHOLD: f32 = 0.99;

/// Clamps an optional user-supplied duplicate similarity threshold to `[0.70, 0.99]`.
/// Falls back to `DEFAULT_DUPLICATE_SIMILARITY_THRESHOLD` (`0.88`) for `None`, NaN, or non-finite values.
pub fn clamp_duplicate_threshold(threshold: Option<f32>) -> f32 {
    match threshold {
        Some(value) if value.is_finite() => {
            value.clamp(MIN_DUPLICATE_SIMILARITY_THRESHOLD, MAX_DUPLICATE_SIMILARITY_THRESHOLD)
        }
        _ => DEFAULT_DUPLICATE_SIMILARITY_THRESHOLD,
    }
}

struct UnionFind {
    parent: Vec<usize>,
    rank: Vec<u8>,
}

impl UnionFind {
    fn new(len: usize) -> Self {
        Self { parent: (0..len).collect(), rank: vec![0; len] }
    }

    fn find(&mut self, mut x: usize) -> usize {
        while self.parent[x] != x {
            let grand = self.parent[self.parent[x]];
            self.parent[x] = grand;
            x = grand;
        }
        x
    }

    fn union(&mut self, a: usize, b: usize) {
        let root_a = self.find(a);
        let root_b = self.find(b);
        if root_a == root_b {
            return;
        }
        match self.rank[root_a].cmp(&self.rank[root_b]) {
            CmpOrdering::Less => self.parent[root_a] = root_b,
            CmpOrdering::Greater => self.parent[root_b] = root_a,
            CmpOrdering::Equal => {
                self.parent[root_b] = root_a;
                self.rank[root_a] = self.rank[root_a].saturating_add(1);
            }
        }
    }
}

fn find_duplicate_components(
    embeddings: &[&[f32]],
    min_similarity: f32,
    cancelled: Option<&AtomicBool>,
) -> Option<Vec<Vec<usize>>> {
    if cancelled.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
        return None;
    }
    if embeddings.len() < 2 {
        return Some(Vec::new());
    }

    let mut uf = UnionFind::new(embeddings.len());
    for i in 0..embeddings.len() {
        if cancelled.is_some_and(|flag| flag.load(Ordering::SeqCst)) {
            return None;
        }
        for j in (i + 1)..embeddings.len() {
            if cosine_similarity(embeddings[i], embeddings[j]) >= min_similarity {
                uf.union(i, j);
            }
        }
    }

    let mut components: HashMap<usize, Vec<usize>> = HashMap::new();
    for idx in 0..embeddings.len() {
        let root = uf.find(idx);
        components.entry(root).or_default().push(idx);
    }

    Some(components.into_values().filter(|indices| indices.len() >= 2).collect())
}

fn finalize_duplicate_clusters<'a>(
    components: Vec<Vec<usize>>,
    mut get_item: impl FnMut(usize) -> (&'a str, &'a [f32], f32),
) -> Vec<DuplicateCluster> {
    let mut clusters: Vec<DuplicateCluster> = Vec::new();
    for indices in components {
        if indices.len() < 2 {
            continue;
        }

        let resolved: Vec<(&'a str, &'a [f32], f32)> =
            indices.iter().map(|&idx| get_item(idx)).collect();

        let Some((best_pos, _)) = resolved.iter().enumerate().max_by(|(_, left), (_, right)| {
            let left_score = if left.2.is_finite() { left.2 } else { f32::NEG_INFINITY };
            let right_score = if right.2.is_finite() { right.2 } else { f32::NEG_INFINITY };
            left_score.total_cmp(&right_score).then_with(|| right.0.cmp(left.0))
        }) else {
            continue;
        };

        let best_embedding = resolved[best_pos].1;
        let best_path = resolved[best_pos].0.to_string();

        let mut members: Vec<DuplicateClusterMember> = resolved
            .iter()
            .enumerate()
            .map(|(pos, &(path, emb, sharpness_score))| {
                let is_best = pos == best_pos;
                let similarity_to_best = if is_best {
                    1.0
                } else {
                    cosine_similarity(emb, best_embedding).clamp(0.0, 1.0)
                };
                DuplicateClusterMember {
                    path: path.to_string(),
                    sharpness_score,
                    similarity_to_best,
                    is_best,
                }
            })
            .collect();

        members.sort_by(|left, right| {
            right
                .is_best
                .cmp(&left.is_best)
                .then_with(|| {
                    right
                        .similarity_to_best
                        .partial_cmp(&left.similarity_to_best)
                        .unwrap_or(CmpOrdering::Equal)
                })
                .then_with(|| left.path.cmp(&right.path))
        });

        clusters.push(DuplicateCluster { cluster_id: 0, best_path, members });
    }

    clusters.sort_by(|left, right| {
        right
            .members
            .len()
            .cmp(&left.members.len())
            .then_with(|| left.best_path.cmp(&right.best_path))
    });

    for (idx, cluster) in clusters.iter_mut().enumerate() {
        cluster.cluster_id = idx + 1;
    }

    clusters
}

/// Groups near-duplicate items `(path, l2_normalized_embedding, sharpness_score)` using
/// deterministic Union-Find over all pairs with `cosine_similarity >= min_similarity`.
///
/// - Keeps only connected components with at least 2 members.
/// - Picks `best_path` by highest `sharpness_score` (deterministic tie-break: smaller `path` wins).
/// - Orders members with `is_best` first, then `similarity_to_best` descending, then `path` ascending.
/// - Orders clusters by member count descending, then `best_path` ascending, with 1-based `cluster_id`.
/// - Returns `None` if `cancelled` is triggered during clustering.
#[cfg_attr(not(test), allow(dead_code))]
pub fn cluster_near_duplicates(
    items: &[(String, Vec<f32>, f32)],
    min_similarity: f32,
    cancelled: Option<&AtomicBool>,
) -> Option<Vec<DuplicateCluster>> {
    let embeddings: Vec<&[f32]> = items.iter().map(|item| item.1.as_slice()).collect();
    let components = find_duplicate_components(&embeddings, min_similarity, cancelled)?;
    Some(finalize_duplicate_clusters(components, |idx| {
        (items[idx].0.as_str(), items[idx].1.as_slice(), items[idx].2)
    }))
}

struct IndexedDuplicateCandidate {
    path_buf: PathBuf,
    path: String,
    embedding: Vec<f32>,
    sharpness_score: Option<f32>,
}

enum CandidateIndexError {
    Cancelled,
    Fatal(String),
    Skip,
}

fn index_candidate_for_duplicates(
    candidate_path: &Path,
    ctx: &EmbeddingContext<'_>,
    encoder: &mut Option<ClipVisionEncoder>,
    handle: &AiJobHandle,
) -> Result<IndexedDuplicateCandidate, CandidateIndexError> {
    if handle.is_cancelled() {
        return Err(CandidateIndexError::Cancelled);
    }

    let source_meta = run_captured(ctx.operation.cloned(), || {
        resolve_source_metadata(candidate_path, None, None)
    })
    .map_err(|err| {
        if err.starts_with("AUTHORITY_") {
            CandidateIndexError::Fatal(err)
        } else {
            CandidateIndexError::Skip
        }
    })?;
    let key = EmbeddingKey {
        canonical_path: candidate_path,
        mtime_nanos: source_meta.modified_epoch_nanos,
        file_size: source_meta.size_bytes,
        model_id: DEFAULT_MODEL_ID,
    };

    // Embedding cache hit: defer thumbnail decode and sharpness scoring until
    // clustering confirms this image belongs to a multi-image duplicate group.
    if let Some(cached) = get_cached_embedding(ctx.emb_cache_dir, &key) {
        return Ok(IndexedDuplicateCandidate {
            path_buf: candidate_path.to_path_buf(),
            path: candidate_path.to_string_lossy().into_owned(),
            embedding: cached,
            sharpness_score: None,
        });
    }

    if encoder.is_none() {
        let loaded =
            ClipVisionEncoder::load_cpu(ctx.runtime_path, ctx.model_path, ctx.intra_op_threads)
                .map_err(CandidateIndexError::Fatal)?;
        *encoder = Some(loaded);
    }

    let thumb_image = run_captured(ctx.operation.cloned(), || {
        load_bounded_thumbnail(candidate_path, ctx.thumbnail_cache_dir)
    })
    .map_err(|err| {
        if err.starts_with("AUTHORITY_") {
            CandidateIndexError::Fatal(err)
        } else {
            CandidateIndexError::Skip
        }
    })?;
    let sharpness = compute_sharpness_score(&thumb_image);

    let active_encoder = encoder
        .as_mut()
        .ok_or_else(|| CandidateIndexError::Fatal("Encoder not initialized".to_string()))?;
    let embedding = match active_encoder.embed_image(&thumb_image, handle) {
        Ok(emb) => emb,
        Err(err) if err == "AI_JOB_CANCELLED" => return Err(CandidateIndexError::Cancelled),
        Err(_) => return Err(CandidateIndexError::Skip),
    };

    if let Err(err) = put_cached_embedding(ctx.emb_cache_dir, &key, &embedding) {
        crate::logging::warn!(
            "ai",
            "Failed to cache CLIP embedding for '{}': {}",
            crate::logging::redact_path(candidate_path),
            err
        );
    }
    Ok(IndexedDuplicateCandidate {
        path_buf: candidate_path.to_path_buf(),
        path: candidate_path.to_string_lossy().into_owned(),
        embedding,
        sharpness_score: Some(sharpness),
    })
}

/// Runs the full CPU Near-Duplicate & Visual Cluster Culling pipeline on the worker thread.
pub fn run_find_duplicates_job(
    app_cache_dir: &Path,
    candidate_paths: Vec<PathBuf>,
    min_similarity: f32,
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
    let mut indexed: Vec<IndexedDuplicateCandidate> = Vec::with_capacity(candidate_paths.len());

    for (index, candidate_path) in candidate_paths.iter().enumerate() {
        if handle.is_cancelled() {
            handle.finish_cancelled(Some("Duplicate scan cancelled.".to_string()));
            return;
        }

        match index_candidate_for_duplicates(candidate_path, &ctx, &mut encoder, &handle) {
            Ok(item) => indexed.push(item),
            Err(CandidateIndexError::Cancelled) => {
                handle.finish_cancelled(Some("Duplicate scan cancelled.".to_string()));
                return;
            }
            Err(CandidateIndexError::Fatal(err)) => {
                handle.finish_failed(err);
                return;
            }
            Err(CandidateIndexError::Skip) => {
                // Skip unreadable/non-raster individual files so one broken image doesn't abort the scan.
            }
        }

        let completed = index + 1;
        handle.update_progress(
            "Indexing photos",
            completed,
            total,
            Some(format!("Indexed {completed} of {total} photos")),
        );
    }

    drop(encoder);

    if handle.is_cancelled() {
        handle.finish_cancelled(Some("Duplicate scan cancelled.".to_string()));
        return;
    }

    handle.update_progress(
        "Clustering near-duplicates",
        total,
        total,
        Some("Grouping similar photos…".to_string()),
    );

    let cancel_flag = handle.cancel_flag();
    let components = {
        let embeddings: Vec<&[f32]> =
            indexed.iter().map(|item| item.embedding.as_slice()).collect();
        match find_duplicate_components(&embeddings, min_similarity, Some(&cancel_flag)) {
            Some(components) => components,
            None => {
                handle.finish_cancelled(Some("Duplicate scan cancelled.".to_string()));
                return;
            }
        }
    };

    // Lazily decode thumbnails and compute sharpness only for members of multi-photo
    // clusters whose embeddings were served from disk cache.
    for component in &components {
        for &idx in component {
            if handle.is_cancelled() {
                handle.finish_cancelled(Some("Duplicate scan cancelled.".to_string()));
                return;
            }
            if indexed[idx].sharpness_score.is_none() {
                match run_captured(operation.clone(), || {
                    load_bounded_thumbnail(&indexed[idx].path_buf, &thumbnail_cache_dir)
                }) {
                    Ok(img) => {
                        indexed[idx].sharpness_score = Some(compute_sharpness_score(&img));
                    }
                    Err(err) if err.starts_with("AUTHORITY_") => {
                        handle.finish_failed(err);
                        return;
                    }
                    Err(_) => {
                        indexed[idx].sharpness_score = Some(0.0);
                    }
                }
            }
        }
    }

    let clusters = finalize_duplicate_clusters(components, |idx| {
        (
            indexed[idx].path.as_str(),
            indexed[idx].embedding.as_slice(),
            indexed[idx].sharpness_score.unwrap_or(0.0),
        )
    });

    let summary = if clusters.is_empty() {
        "No near-duplicates found.".to_string()
    } else {
        let total_photos: usize = clusters.iter().map(|cluster| cluster.members.len()).sum();
        let cluster_word = if clusters.len() == 1 { "cluster" } else { "clusters" };
        format!("Found {} duplicate {} ({} photos)", clusters.len(), cluster_word, total_photos)
    };

    handle.complete_with_duplicates(summary, clusters);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unit_vec(angle_rad: f32) -> Vec<f32> {
        vec![angle_rad.cos(), angle_rad.sin()]
    }

    #[test]
    fn clamp_duplicate_threshold_bounds_and_defaults() {
        assert!(
            (clamp_duplicate_threshold(None) - DEFAULT_DUPLICATE_SIMILARITY_THRESHOLD).abs() < 1e-6
        );
        assert!(
            (clamp_duplicate_threshold(Some(f32::NAN)) - DEFAULT_DUPLICATE_SIMILARITY_THRESHOLD)
                .abs()
                < 1e-6
        );
        assert!(
            (clamp_duplicate_threshold(Some(f32::INFINITY))
                - DEFAULT_DUPLICATE_SIMILARITY_THRESHOLD)
                .abs()
                < 1e-6
        );
        assert!(
            (clamp_duplicate_threshold(Some(0.25)) - MIN_DUPLICATE_SIMILARITY_THRESHOLD).abs()
                < 1e-6
        );
        assert!(
            (clamp_duplicate_threshold(Some(1.5)) - MAX_DUPLICATE_SIMILARITY_THRESHOLD).abs()
                < 1e-6
        );
        assert!((clamp_duplicate_threshold(Some(0.92)) - 0.92).abs() < 1e-6);
    }

    #[test]
    fn cluster_near_duplicates_groups_similar_picks_sharpest_and_excludes_singletons() {
        let items = vec![
            // Cluster A (3 items around 0 rad, sharpest is a2)
            ("a1.jpg".to_string(), unit_vec(0.00), 120.0),
            ("a2.jpg".to_string(), unit_vec(0.05), 350.0),
            ("a3.jpg".to_string(), unit_vec(0.10), 210.0),
            // Singleton around pi/2
            ("solo.jpg".to_string(), unit_vec(std::f32::consts::FRAC_PI_2), 999.0),
            // Cluster B (2 items around pi, sharpest is b1)
            ("b1.jpg".to_string(), unit_vec(std::f32::consts::PI), 500.0),
            ("b2.jpg".to_string(), unit_vec(std::f32::consts::PI + 0.04), 100.0),
        ];

        let clusters = cluster_near_duplicates(&items, 0.95, None).expect("not cancelled");
        assert_eq!(clusters.len(), 2);

        // Cluster 1 is larger (size 3)
        assert_eq!(clusters[0].cluster_id, 1);
        assert_eq!(clusters[0].best_path, "a2.jpg");
        assert_eq!(clusters[0].members.len(), 3);
        assert!(clusters[0].members[0].is_best);
        assert_eq!(clusters[0].members[0].path, "a2.jpg");
        assert!((clusters[0].members[0].similarity_to_best - 1.0).abs() < 1e-6);
        assert!(!clusters[0].members[1].is_best);
        assert!(!clusters[0].members[2].is_best);

        // Cluster 2 has size 2
        assert_eq!(clusters[1].cluster_id, 2);
        assert_eq!(clusters[1].best_path, "b1.jpg");
        assert_eq!(clusters[1].members.len(), 2);
        assert_eq!(clusters[1].members[0].path, "b1.jpg");
        assert!(clusters[1].members[0].is_best);
        assert_eq!(clusters[1].members[1].path, "b2.jpg");
        assert!(!clusters[1].members[1].is_best);
    }

    #[test]
    fn cluster_near_duplicates_breaks_sharpness_ties_deterministically_by_path() {
        let items = vec![
            ("z_img.jpg".to_string(), vec![1.0, 0.0], 200.0),
            ("a_img.jpg".to_string(), vec![1.0, 0.0], 200.0),
            ("m_img.jpg".to_string(), vec![1.0, 0.0], 200.0),
        ];

        let clusters = cluster_near_duplicates(&items, 0.90, None).expect("not cancelled");
        assert_eq!(clusters.len(), 1);
        assert_eq!(clusters[0].best_path, "a_img.jpg");
        let paths: Vec<&str> = clusters[0].members.iter().map(|m| m.path.as_str()).collect();
        assert_eq!(paths, vec!["a_img.jpg", "m_img.jpg", "z_img.jpg"]);
    }

    #[test]
    fn cluster_near_duplicates_respects_threshold_and_transitive_links() {
        // cos(0.35 rad) ~= 0.939, cos(0.70 rad) ~= 0.765
        // At threshold 0.90: (0, 1) and (1, 2) connect transitively into one cluster of 3.
        // At threshold 0.96: none connect -> 0 clusters.
        let items = vec![
            ("p1.jpg".to_string(), unit_vec(0.0), 10.0),
            ("p2.jpg".to_string(), unit_vec(0.35), 20.0),
            ("p3.jpg".to_string(), unit_vec(0.70), 30.0),
        ];

        let linked = cluster_near_duplicates(&items, 0.90, None).expect("not cancelled");
        assert_eq!(linked.len(), 1);
        assert_eq!(linked[0].members.len(), 3);
        assert_eq!(linked[0].best_path, "p3.jpg");

        let strict = cluster_near_duplicates(&items, 0.96, None).expect("not cancelled");
        assert!(strict.is_empty());
    }

    #[test]
    fn cluster_near_duplicates_returns_none_when_cancelled() {
        let items = vec![
            ("a.jpg".to_string(), vec![1.0, 0.0], 10.0),
            ("b.jpg".to_string(), vec![1.0, 0.0], 20.0),
        ];
        let flag = AtomicBool::new(true);
        assert!(cluster_near_duplicates(&items, 0.85, Some(&flag)).is_none());
    }

    #[test]
    fn find_duplicate_components_excludes_singletons_for_lazy_sharpness_scoring() {
        let emb_a1 = unit_vec(0.0);
        let emb_a2 = unit_vec(0.02);
        let emb_solo1 = unit_vec(1.5);
        let emb_solo2 = unit_vec(3.0);
        let embeddings: Vec<&[f32]> = vec![&emb_a1, &emb_a2, &emb_solo1, &emb_solo2];

        let components = find_duplicate_components(&embeddings, 0.95, None).expect("not cancelled");
        assert_eq!(components.len(), 1);
        let mut members = components[0].clone();
        members.sort_unstable();
        assert_eq!(members, vec![0, 1]);
    }
}
