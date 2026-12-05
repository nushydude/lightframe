//! Local disk cache for L2-normalized vision embeddings.
//! Stored under `<app_cache_dir>/ai-embeddings/` and keyed by
//! `(canonical_path, mtime_nanos, file_size, model_id)`.

use crate::atomic_file::{build_unique_sibling_path, replace_file_safely};
use crate::path_normalization::normalize_path_for_key;
use sha2::{Digest, Sha256};
use std::fmt::Write as _;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};

const EMBEDDING_FILE_MAGIC: &[u8; 8] = b"LFEMB001";
const EMBEDDING_HEADER_BYTES: usize = 8 + 16 + 8 + 4;
const MAX_EMBEDDING_DIM: usize = 4096;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmbeddingKey<'a> {
    pub canonical_path: &'a Path,
    pub mtime_nanos: u128,
    pub file_size: u64,
    pub model_id: &'a str,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct EmbeddingCacheStats {
    pub entry_count: usize,
    pub total_bytes: u64,
}

pub fn embedding_cache_dir(app_cache_dir: &Path) -> PathBuf {
    app_cache_dir.join("ai-embeddings")
}

fn cache_file_path(cache_dir: &Path, canonical_path: &Path, model_id: &str) -> PathBuf {
    let normalized = normalize_path_for_key(canonical_path);
    let mut hasher = Sha256::new();
    hasher.update(model_id.as_bytes());
    hasher.update(b"\0");
    hasher.update(normalized.as_bytes());
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for byte in digest {
        let _ = write!(&mut hex, "{byte:02x}");
    }
    cache_dir.join(format!("{hex}.emb"))
}

/// Reads a cached embedding if it exists and matches `(mtime_nanos, file_size)`.
/// Returns `None` on cache miss, metadata mismatch (invalidated), or corrupt data.
pub fn get_cached_embedding(cache_dir: &Path, key: &EmbeddingKey<'_>) -> Option<Vec<f32>> {
    let path = cache_file_path(cache_dir, key.canonical_path, key.model_id);
    let bytes = fs::read(&path).ok()?;
    if bytes.len() < EMBEDDING_HEADER_BYTES {
        return None;
    }
    if &bytes[0..8] != EMBEDDING_FILE_MAGIC {
        return None;
    }

    let stored_mtime = u128::from_le_bytes(bytes[8..24].try_into().ok()?);
    let stored_size = u64::from_le_bytes(bytes[24..32].try_into().ok()?);
    if stored_mtime != key.mtime_nanos || stored_size != key.file_size {
        return None;
    }

    let dim = u32::from_le_bytes(bytes[32..36].try_into().ok()?) as usize;
    if dim == 0 || dim > MAX_EMBEDDING_DIM {
        return None;
    }

    let payload = &bytes[EMBEDDING_HEADER_BYTES..];
    if payload.len() != dim * 4 {
        return None;
    }

    let mut values = Vec::with_capacity(dim);
    let (chunks, remainder) = payload.as_chunks::<4>();
    if !remainder.is_empty() {
        return None;
    }
    for chunk in chunks {
        let val = f32::from_le_bytes(*chunk);
        if !val.is_finite() {
            return None;
        }
        values.push(val);
    }
    Some(values)
}

/// Atomically writes a cached embedding to disk.
pub fn put_cached_embedding(
    cache_dir: &Path,
    key: &EmbeddingKey<'_>,
    embedding: &[f32],
) -> Result<(), String> {
    if embedding.is_empty() || embedding.len() > MAX_EMBEDDING_DIM {
        return Err("Invalid embedding dimensions".to_string());
    }
    fs::create_dir_all(cache_dir)
        .map_err(|e| format!("Failed to create AI embedding cache directory: {e}"))?;

    let target_path = cache_file_path(cache_dir, key.canonical_path, key.model_id);
    let mut payload = Vec::with_capacity(EMBEDDING_HEADER_BYTES + embedding.len() * 4);
    payload.extend_from_slice(EMBEDDING_FILE_MAGIC);
    payload.extend_from_slice(&key.mtime_nanos.to_le_bytes());
    payload.extend_from_slice(&key.file_size.to_le_bytes());
    payload.extend_from_slice(&(embedding.len() as u32).to_le_bytes());
    for &val in embedding {
        payload.extend_from_slice(&val.to_le_bytes());
    }

    let (temp_path, mut temp_file) = loop {
        let candidate = build_unique_sibling_path(&target_path, "lightframe-ai-emb")?;
        match OpenOptions::new().write(true).create_new(true).open(&candidate) {
            Ok(file) => break (candidate, file),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(format!("Failed to create temp embedding file: {err}")),
        }
    };

    // Rebuildable cache: skip FlushFileBuffers/fsync; atomic temp-file + rename
    // plus header/size validation on read already guards against partial writes.
    let write_res = temp_file.write_all(&payload);
    drop(temp_file);
    if let Err(err) = write_res {
        let _ = fs::remove_file(&temp_path);
        return Err(format!("Failed to write temp embedding file: {err}"));
    }

    if target_path.exists() {
        replace_file_safely(&temp_path, &target_path)
    } else {
        fs::rename(&temp_path, &target_path).map_err(|err| {
            let _ = fs::remove_file(&temp_path);
            format!("Failed to finalize embedding cache file: {err}")
        })
    }
}

pub fn embedding_cache_stats(cache_dir: &Path) -> EmbeddingCacheStats {
    let Ok(entries) = fs::read_dir(cache_dir) else {
        return EmbeddingCacheStats::default();
    };
    let mut stats = EmbeddingCacheStats::default();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("emb") {
            continue;
        }
        if let Ok(meta) = entry.metadata() {
            if meta.is_file() {
                stats.entry_count += 1;
                stats.total_bytes = stats.total_bytes.saturating_add(meta.len());
            }
        }
    }
    stats
}

pub fn clear_embedding_cache(cache_dir: &Path) -> Result<EmbeddingCacheStats, String> {
    if !cache_dir.exists() {
        return Ok(EmbeddingCacheStats::default());
    }
    let mut cleared = EmbeddingCacheStats::default();
    let entries = fs::read_dir(cache_dir)
        .map_err(|e| format!("Failed to read AI embedding cache directory: {e}"))?;
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_file() {
            continue;
        }
        let len = entry.metadata().map(|m| m.len()).unwrap_or(0);
        if fs::remove_file(&path).is_ok() {
            cleared.entry_count += 1;
            cleared.total_bytes = cleared.total_bytes.saturating_add(len);
        }
    }
    Ok(cleared)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn persists_and_reads_matching_embedding() {
        let dir = tempdir().unwrap();
        let cache_dir = embedding_cache_dir(dir.path());
        let img_path = dir.path().join("photo.jpg");
        let key = EmbeddingKey {
            canonical_path: &img_path,
            mtime_nanos: 1_700_000_000_000,
            file_size: 42_000,
            model_id: "clip-vit-base-patch32-int8",
        };
        let vec = vec![0.5_f32, -0.5, 0.5, 0.5];

        put_cached_embedding(&cache_dir, &key, &vec).unwrap();
        let loaded = get_cached_embedding(&cache_dir, &key).expect("should hit cache");
        assert_eq!(loaded, vec);

        let stats = embedding_cache_stats(&cache_dir);
        assert_eq!(stats.entry_count, 1);
        assert!(stats.total_bytes > 0);
    }

    #[test]
    fn invalidates_when_mtime_file_size_or_model_changes() {
        let dir = tempdir().unwrap();
        let cache_dir = embedding_cache_dir(dir.path());
        let img_path = dir.path().join("photo.jpg");
        let key = EmbeddingKey {
            canonical_path: &img_path,
            mtime_nanos: 100,
            file_size: 200,
            model_id: "clip-v1",
        };
        put_cached_embedding(&cache_dir, &key, &[1.0, 0.0]).unwrap();

        let different_mtime = EmbeddingKey { mtime_nanos: 101, ..key.clone() };
        assert!(get_cached_embedding(&cache_dir, &different_mtime).is_none());

        let different_size = EmbeddingKey { file_size: 201, ..key.clone() };
        assert!(get_cached_embedding(&cache_dir, &different_size).is_none());

        let different_model = EmbeddingKey { model_id: "clip-v2", ..key.clone() };
        assert!(get_cached_embedding(&cache_dir, &different_model).is_none());

        // Overwrite with updated metadata succeeds
        put_cached_embedding(&cache_dir, &different_mtime, &[0.0, 1.0]).unwrap();
        assert_eq!(get_cached_embedding(&cache_dir, &different_mtime), Some(vec![0.0, 1.0]));

        // Clear removes entries
        let cleared = clear_embedding_cache(&cache_dir).unwrap();
        assert_eq!(cleared.entry_count, 1);
        assert_eq!(embedding_cache_stats(&cache_dir).entry_count, 0);
    }
}
