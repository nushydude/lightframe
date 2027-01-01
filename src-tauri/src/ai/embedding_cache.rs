//! Local disk cache for L2-normalized vision embeddings (and optional thumbnail sharpness).
//! Stored under `<app_cache_dir>/ai-embeddings/` and keyed by
//! `(canonical_path, mtime_nanos, file_size, model_id)`.
//!
//! Enforces a hard disk budget (file count and total bytes) with oldest-first eviction,
//! maintains lightweight incremental cache statistics so repeated `get_ai_status` calls
//! avoid full `read_dir` + `stat` walks, and validates read vectors for finiteness,
//! expected dimension, and unit L2 norm.

use crate::atomic_file::{build_unique_sibling_path, replace_file_safely};
use crate::path_normalization::normalize_path_for_key;
use sha2::{Digest, Sha256};
use std::collections::HashMap;
use std::fmt::Write as _;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::SystemTime;

const EMBEDDING_FILE_MAGIC_V1: &[u8; 8] = b"LFEMB001";
const EMBEDDING_FILE_MAGIC_V2: &[u8; 8] = b"LFEMB002";
const EMBEDDING_HEADER_BYTES_V1: usize = 8 + 16 + 8 + 4;
const EMBEDDING_HEADER_BYTES_V2: usize = EMBEDDING_HEADER_BYTES_V1 + 4;
const MAX_EMBEDDING_DIM: usize = 4096;
const UNIT_NORM_TOLERANCE: f64 = 1e-2;

pub const MAX_EMBEDDING_CACHE_ENTRIES: usize = 20_000;
pub const MAX_EMBEDDING_CACHE_BYTES: u64 = 64 * 1024 * 1024;
const SWEEP_WRITE_INTERVAL: usize = 256;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmbeddingKey<'a> {
    pub canonical_path: &'a Path,
    pub mtime_nanos: u128,
    pub file_size: u64,
    pub model_id: &'a str,
}

#[derive(Debug, Clone, PartialEq)]
pub struct CachedEmbeddingEntry {
    pub embedding: Vec<f32>,
    pub sharpness_score: Option<f32>,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct EmbeddingCacheStats {
    pub entry_count: usize,
    pub total_bytes: u64,
}

#[derive(Default)]
struct CacheAccounting {
    stats: EmbeddingCacheStats,
    initialized: bool,
    writes_since_sweep: usize,
}

static CACHE_ACCOUNTING: OnceLock<Mutex<HashMap<String, CacheAccounting>>> = OnceLock::new();

fn accounting_map() -> &'static Mutex<HashMap<String, CacheAccounting>> {
    CACHE_ACCOUNTING.get_or_init(|| Mutex::new(HashMap::new()))
}

fn cache_dir_key(cache_dir: &Path) -> String {
    let normalized = normalize_path_for_key(cache_dir);
    normalized.strip_prefix("//?/").unwrap_or(&normalized).to_owned()
}

pub fn embedding_cache_dir(app_cache_dir: &Path) -> PathBuf {
    app_cache_dir.join("ai-embeddings")
}

fn is_reparse_or_symlink(meta: &fs::Metadata) -> bool {
    let is_symlink = meta.file_type().is_symlink();
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        is_symlink || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0)
    }
    #[cfg(not(windows))]
    {
        is_symlink
    }
}

/// Validates that `cache_dir`, if present on disk, is a real directory and NOT a symlink
/// or Windows reparse point/junction. Returns `Ok(true)` if it exists and is safe,
/// `Ok(false)` if it does not exist yet, or `Err` if redirected or non-directory.
fn validate_safe_cache_dir_if_present(cache_dir: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(cache_dir) {
        Ok(meta) => {
            if is_reparse_or_symlink(&meta) || !meta.is_dir() {
                return Err(format!(
                    "Refusing to access AI embedding cache '{}': symlinks, reparse points, and non-directory roots are not permitted.",
                    cache_dir.display()
                ));
            }
            Ok(true)
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(err) => Err(format!(
            "Failed to inspect AI embedding cache directory '{}': {err}",
            cache_dir.display()
        )),
    }
}

fn is_lightframe_embedding_cache_file(path: &Path) -> bool {
    if path.extension().and_then(|e| e.to_str()) == Some("emb") {
        return true;
    }
    path.file_name()
        .and_then(|name| name.to_str())
        .is_some_and(|name| name.contains(".lightframe-ai-emb-"))
}

/// Validates that `values` has non-empty bounded dimensions (matching `expected_dim` when given),
/// contains only finite floats, and has a valid non-zero unit L2 norm.
pub fn is_valid_unit_embedding(values: &[f32], expected_dim: Option<usize>) -> bool {
    if values.is_empty() || values.len() > MAX_EMBEDDING_DIM {
        return false;
    }
    if let Some(expected) = expected_dim {
        if values.len() != expected {
            return false;
        }
    }
    let mut sum_sq = 0.0_f64;
    for &val in values {
        if !val.is_finite() {
            return false;
        }
        let v = f64::from(val);
        sum_sq += v * v;
    }
    if !sum_sq.is_finite() {
        return false;
    }
    let norm = sum_sq.sqrt();
    norm.is_finite() && (norm - 1.0).abs() <= UNIT_NORM_TOLERANCE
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

/// Reads a cached embedding entry (embedding + optional cached thumbnail sharpness) if it exists,
/// matches `(mtime_nanos, file_size)`, and passes dimension, finiteness, and unit-norm checks.
/// Returns `None` on cache miss, metadata mismatch (invalidated), or corrupt/non-unit data.
pub fn get_cached_embedding_entry(
    cache_dir: &Path,
    key: &EmbeddingKey<'_>,
    expected_dim: Option<usize>,
) -> Option<CachedEmbeddingEntry> {
    if !matches!(validate_safe_cache_dir_if_present(cache_dir), Ok(true)) {
        return None;
    }
    let path = cache_file_path(cache_dir, key.canonical_path, key.model_id);
    let entry_meta = fs::symlink_metadata(&path).ok()?;
    if is_reparse_or_symlink(&entry_meta) || !entry_meta.is_file() {
        return None;
    }
    let bytes = fs::read(&path).ok()?;
    if bytes.len() < EMBEDDING_HEADER_BYTES_V1 {
        return None;
    }

    let (header_bytes, sharpness_score) = if &bytes[0..8] == EMBEDDING_FILE_MAGIC_V1 {
        (EMBEDDING_HEADER_BYTES_V1, None)
    } else if &bytes[0..8] == EMBEDDING_FILE_MAGIC_V2 {
        if bytes.len() < EMBEDDING_HEADER_BYTES_V2 {
            return None;
        }
        let raw_sharpness = f32::from_le_bytes(bytes[36..40].try_into().ok()?);
        let sharpness = if raw_sharpness.is_finite() && raw_sharpness >= 0.0 {
            Some(raw_sharpness)
        } else {
            None
        };
        (EMBEDDING_HEADER_BYTES_V2, sharpness)
    } else {
        return None;
    };

    let stored_mtime = u128::from_le_bytes(bytes[8..24].try_into().ok()?);
    let stored_size = u64::from_le_bytes(bytes[24..32].try_into().ok()?);
    if stored_mtime != key.mtime_nanos || stored_size != key.file_size {
        return None;
    }

    let dim = u32::from_le_bytes(bytes[32..36].try_into().ok()?) as usize;
    if dim == 0 || dim > MAX_EMBEDDING_DIM {
        return None;
    }
    if let Some(expected) = expected_dim {
        if dim != expected {
            return None;
        }
    }

    let payload = &bytes[header_bytes..];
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

    if !is_valid_unit_embedding(&values, expected_dim) {
        return None;
    }

    Some(CachedEmbeddingEntry { embedding: values, sharpness_score })
}

/// Reads a cached embedding if it exists, matches `(mtime_nanos, file_size)`, and passes
/// finiteness and unit-norm validation.
#[cfg_attr(not(test), allow(dead_code))]
pub fn get_cached_embedding(cache_dir: &Path, key: &EmbeddingKey<'_>) -> Option<Vec<f32>> {
    get_cached_embedding_entry(cache_dir, key, None).map(|entry| entry.embedding)
}

/// Atomically writes a cached L2-normalized embedding (without sharpness metadata) to disk.
#[cfg_attr(not(test), allow(dead_code))]
pub fn put_cached_embedding(
    cache_dir: &Path,
    key: &EmbeddingKey<'_>,
    embedding: &[f32],
) -> Result<(), String> {
    put_cached_embedding_with_sharpness(cache_dir, key, embedding, None)
}

/// Atomically writes a cached L2-normalized embedding (and optional non-negative thumbnail
/// sharpness score) to disk, updating incremental stats and amortizing disk-budget sweeps.
pub fn put_cached_embedding_with_sharpness(
    cache_dir: &Path,
    key: &EmbeddingKey<'_>,
    embedding: &[f32],
    sharpness_score: Option<f32>,
) -> Result<(), String> {
    put_cached_embedding_with_limits(
        cache_dir,
        key,
        embedding,
        sharpness_score,
        MAX_EMBEDDING_CACHE_ENTRIES,
        MAX_EMBEDDING_CACHE_BYTES,
        SWEEP_WRITE_INTERVAL,
    )
}

fn put_cached_embedding_with_limits(
    cache_dir: &Path,
    key: &EmbeddingKey<'_>,
    embedding: &[f32],
    sharpness_score: Option<f32>,
    max_entries: usize,
    max_bytes: u64,
    sweep_interval: usize,
) -> Result<(), String> {
    if !is_valid_unit_embedding(embedding, None) {
        return Err("Invalid or non-unit embedding vector".to_string());
    }
    let dir_existed = validate_safe_cache_dir_if_present(cache_dir)?;
    fs::create_dir_all(cache_dir)
        .map_err(|e| format!("Failed to create AI embedding cache directory: {e}"))?;
    if !validate_safe_cache_dir_if_present(cache_dir)? {
        return Err("AI embedding cache directory disappeared during creation".to_string());
    }

    let target_path = cache_file_path(cache_dir, key.canonical_path, key.model_id);
    let previous_size = match fs::symlink_metadata(&target_path) {
        Ok(meta) => {
            if is_reparse_or_symlink(&meta) || !meta.is_file() {
                return Err(format!(
                    "Refusing to overwrite non-regular or symlinked embedding cache entry '{}'",
                    target_path.display()
                ));
            }
            Some(meta.len())
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => None,
        Err(err) => {
            return Err(format!(
                "Failed to inspect embedding cache entry '{}': {err}",
                target_path.display()
            ));
        }
    };

    let encoded_sharpness = match sharpness_score {
        Some(score) if score.is_finite() && score >= 0.0 => score,
        _ => f32::NAN,
    };

    let mut payload = Vec::with_capacity(EMBEDDING_HEADER_BYTES_V2 + embedding.len() * 4);
    payload.extend_from_slice(EMBEDDING_FILE_MAGIC_V2);
    payload.extend_from_slice(&key.mtime_nanos.to_le_bytes());
    payload.extend_from_slice(&key.file_size.to_le_bytes());
    payload.extend_from_slice(&(embedding.len() as u32).to_le_bytes());
    payload.extend_from_slice(&encoded_sharpness.to_le_bytes());
    for &val in embedding {
        payload.extend_from_slice(&val.to_le_bytes());
    }
    let new_size = payload.len() as u64;

    let (temp_path, mut temp_file) = loop {
        let candidate = build_unique_sibling_path(&target_path, "lightframe-ai-emb")?;
        match OpenOptions::new().write(true).create_new(true).open(&candidate) {
            Ok(file) => break (candidate, file),
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(format!("Failed to create temp embedding file: {err}")),
        }
    };

    // Rebuildable cache: skip FlushFileBuffers/fsync; atomic temp-file + rename
    // plus header/size/unit-norm validation on read already guards against partial writes.
    let write_res = temp_file.write_all(&payload);
    drop(temp_file);
    if let Err(err) = write_res {
        let _ = fs::remove_file(&temp_path);
        return Err(format!("Failed to write temp embedding file: {err}"));
    }

    if previous_size.is_some() {
        replace_file_safely(&temp_path, &target_path)?;
    } else {
        fs::rename(&temp_path, &target_path).map_err(|err| {
            let _ = fs::remove_file(&temp_path);
            format!("Failed to finalize embedding cache file: {err}")
        })?;
    }

    let should_sweep = {
        let key = cache_dir_key(cache_dir);
        let mut map = accounting_map().lock().unwrap_or_else(|e| e.into_inner());
        let entry = map.entry(key).or_default();
        if !dir_existed {
            entry.stats = EmbeddingCacheStats::default();
            entry.initialized = true;
            entry.writes_since_sweep = 0;
        }
        if let Some(old_size) = previous_size {
            entry.stats.total_bytes =
                entry.stats.total_bytes.saturating_sub(old_size).saturating_add(new_size);
        } else {
            entry.stats.entry_count = entry.stats.entry_count.saturating_add(1);
            entry.stats.total_bytes = entry.stats.total_bytes.saturating_add(new_size);
        }
        entry.writes_since_sweep = entry.writes_since_sweep.saturating_add(1);
        let over_budget =
            entry.stats.entry_count > max_entries || entry.stats.total_bytes > max_bytes;
        over_budget || entry.writes_since_sweep >= sweep_interval.max(1)
    };

    if should_sweep {
        let _ = enforce_embedding_cache_budget_with_limits(cache_dir, max_entries, max_bytes);
    }

    Ok(())
}

fn scan_embedding_cache_entries(cache_dir: &Path) -> Vec<(PathBuf, u64, SystemTime)> {
    if !matches!(validate_safe_cache_dir_if_present(cache_dir), Ok(true)) {
        return Vec::new();
    }
    let Ok(entries) = fs::read_dir(cache_dir) else {
        return Vec::new();
    };
    let mut files = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|e| e.to_str()) != Some("emb") {
            continue;
        }
        if let Ok(meta) = fs::symlink_metadata(&path) {
            if !is_reparse_or_symlink(&meta) && meta.is_file() {
                let modified = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
                files.push((path, meta.len(), modified));
            }
        }
    }
    files
}

/// Sweeps `cache_dir`, evicting oldest `.emb` entries whenever file count exceeds `max_entries`
/// or total bytes exceed `max_bytes`, and updates the cached incremental accounting stats.
pub fn enforce_embedding_cache_budget_with_limits(
    cache_dir: &Path,
    max_entries: usize,
    max_bytes: u64,
) -> EmbeddingCacheStats {
    if !matches!(validate_safe_cache_dir_if_present(cache_dir), Ok(true)) {
        return EmbeddingCacheStats::default();
    }
    let mut files = scan_embedding_cache_entries(cache_dir);
    let mut total_bytes: u64 = files.iter().map(|(_, len, _)| *len).sum();
    let mut entry_count = files.len();

    if entry_count > max_entries || total_bytes > max_bytes {
        // Oldest first with deterministic path tie-break.
        files.sort_by(|left, right| left.2.cmp(&right.2).then_with(|| left.0.cmp(&right.0)));
        for (path, len, _) in &files {
            if entry_count <= max_entries && total_bytes <= max_bytes {
                break;
            }
            if fs::symlink_metadata(path)
                .ok()
                .is_some_and(|meta| !is_reparse_or_symlink(&meta) && meta.is_file())
                && fs::remove_file(path).is_ok()
            {
                entry_count = entry_count.saturating_sub(1);
                total_bytes = total_bytes.saturating_sub(*len);
            }
        }
    }

    let stats = EmbeddingCacheStats { entry_count, total_bytes };
    let key = cache_dir_key(cache_dir);
    let mut map = accounting_map().lock().unwrap_or_else(|e| e.into_inner());
    map.insert(key, CacheAccounting { stats, initialized: true, writes_since_sweep: 0 });
    stats
}

/// Returns lightweight cached stats for `cache_dir`, performing a single initial directory scan
/// per process when not yet initialized so repeated `get_ai_status` calls avoid disk sweeps.
pub fn embedding_cache_stats(cache_dir: &Path) -> EmbeddingCacheStats {
    match validate_safe_cache_dir_if_present(cache_dir) {
        Ok(true) => {}
        Ok(false) => {
            let key = cache_dir_key(cache_dir);
            let mut map = accounting_map().lock().unwrap_or_else(|e| e.into_inner());
            let entry = map.entry(key).or_default();
            entry.stats = EmbeddingCacheStats::default();
            entry.initialized = true;
            return EmbeddingCacheStats::default();
        }
        Err(_) => return EmbeddingCacheStats::default(),
    }

    let key = cache_dir_key(cache_dir);
    {
        let map = accounting_map().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = map.get(&key) {
            if entry.initialized {
                return entry.stats;
            }
        }
    }

    let files = scan_embedding_cache_entries(cache_dir);
    let stats = EmbeddingCacheStats {
        entry_count: files.len(),
        total_bytes: files.iter().map(|(_, len, _)| *len).sum(),
    };
    let mut map = accounting_map().lock().unwrap_or_else(|e| e.into_inner());
    let entry = map.entry(key).or_default();
    entry.stats = stats;
    entry.initialized = true;
    stats
}

pub fn clear_embedding_cache(cache_dir: &Path) -> Result<EmbeddingCacheStats, String> {
    let key = cache_dir_key(cache_dir);
    if !validate_safe_cache_dir_if_present(cache_dir)? {
        let mut map = accounting_map().lock().unwrap_or_else(|e| e.into_inner());
        map.insert(
            key,
            CacheAccounting {
                stats: EmbeddingCacheStats::default(),
                initialized: true,
                writes_since_sweep: 0,
            },
        );
        return Ok(EmbeddingCacheStats::default());
    }
    let mut cleared = EmbeddingCacheStats::default();
    let entries = fs::read_dir(cache_dir)
        .map_err(|e| format!("Failed to read AI embedding cache directory: {e}"))?;
    for entry in entries.flatten() {
        let path = entry.path();
        if !is_lightframe_embedding_cache_file(&path) {
            continue;
        }
        let Ok(meta) = fs::symlink_metadata(&path) else {
            continue;
        };
        if is_reparse_or_symlink(&meta) || !meta.is_file() {
            continue;
        }
        let len = meta.len();
        if fs::remove_file(&path).is_ok() {
            cleared.entry_count += 1;
            cleared.total_bytes = cleared.total_bytes.saturating_add(len);
        }
    }
    let mut map = accounting_map().lock().unwrap_or_else(|e| e.into_inner());
    map.insert(
        key,
        CacheAccounting {
            stats: EmbeddingCacheStats::default(),
            initialized: true,
            writes_since_sweep: 0,
        },
    );
    Ok(cleared)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    use tempfile::tempdir;

    #[test]
    fn persists_and_reads_matching_embedding_and_optional_sharpness() {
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

        put_cached_embedding_with_sharpness(&cache_dir, &key, &vec, Some(123.5)).unwrap();
        let loaded =
            get_cached_embedding_entry(&cache_dir, &key, Some(4)).expect("should hit cache");
        assert_eq!(loaded.embedding, vec);
        assert_eq!(loaded.sharpness_score, Some(123.5));

        // Mismatched expected_dim must be treated as a cache miss.
        assert!(get_cached_embedding_entry(&cache_dir, &key, Some(512)).is_none());

        let stats = embedding_cache_stats(&cache_dir);
        assert_eq!(stats.entry_count, 1);
        assert!(stats.total_bytes > 0);
    }

    #[test]
    fn reads_legacy_v1_embedding_entries_compatibly() {
        let dir = tempdir().unwrap();
        let cache_dir = embedding_cache_dir(dir.path());
        fs::create_dir_all(&cache_dir).unwrap();
        let img_path = dir.path().join("legacy.jpg");
        let key = EmbeddingKey {
            canonical_path: &img_path,
            mtime_nanos: 777,
            file_size: 999,
            model_id: "clip-v1",
        };
        let path = cache_file_path(&cache_dir, key.canonical_path, key.model_id);
        let mut payload = Vec::new();
        payload.extend_from_slice(EMBEDDING_FILE_MAGIC_V1);
        payload.extend_from_slice(&key.mtime_nanos.to_le_bytes());
        payload.extend_from_slice(&key.file_size.to_le_bytes());
        payload.extend_from_slice(&2_u32.to_le_bytes());
        payload.extend_from_slice(&1.0_f32.to_le_bytes());
        payload.extend_from_slice(&0.0_f32.to_le_bytes());
        fs::write(&path, &payload).unwrap();

        let entry = get_cached_embedding_entry(&cache_dir, &key, Some(2))
            .expect("v1 entry should decode cleanly");
        assert_eq!(entry.embedding, vec![1.0, 0.0]);
        assert_eq!(entry.sharpness_score, None);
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

        // Overwrite with updated metadata succeeds without double-counting entries.
        put_cached_embedding(&cache_dir, &different_mtime, &[0.0, 1.0]).unwrap();
        assert_eq!(get_cached_embedding(&cache_dir, &different_mtime), Some(vec![0.0, 1.0]));
        assert_eq!(embedding_cache_stats(&cache_dir).entry_count, 1);

        // Clear removes entries
        let cleared = clear_embedding_cache(&cache_dir).unwrap();
        assert_eq!(cleared.entry_count, 1);
        assert_eq!(embedding_cache_stats(&cache_dir).entry_count, 0);
    }

    #[test]
    fn rejects_corrupt_nan_zero_and_non_unit_cached_embeddings() {
        let dir = tempdir().unwrap();
        let cache_dir = embedding_cache_dir(dir.path());
        fs::create_dir_all(&cache_dir).unwrap();
        let img_path = dir.path().join("bad.jpg");
        let key = EmbeddingKey {
            canonical_path: &img_path,
            mtime_nanos: 10,
            file_size: 20,
            model_id: "clip-v1",
        };

        // put_cached_embedding refuses invalid vectors directly.
        assert!(put_cached_embedding(&cache_dir, &key, &[0.0, 0.0]).is_err());
        assert!(put_cached_embedding(&cache_dir, &key, &[3.0, 4.0]).is_err());
        assert!(put_cached_embedding(&cache_dir, &key, &[f32::NAN, 1.0]).is_err());
        assert!(put_cached_embedding(&cache_dir, &key, &[f32::INFINITY, 0.0]).is_err());

        // Raw corrupted files on disk (zero-norm, non-unit, NaN, Inf) must read as cache misses.
        let path = cache_file_path(&cache_dir, key.canonical_path, key.model_id);
        for bad_vec in
            [vec![0.0_f32, 0.0], vec![2.5_f32, 0.0], vec![f32::NAN, 1.0], vec![f32::INFINITY, 0.0]]
        {
            let mut payload = Vec::new();
            payload.extend_from_slice(EMBEDDING_FILE_MAGIC_V2);
            payload.extend_from_slice(&key.mtime_nanos.to_le_bytes());
            payload.extend_from_slice(&key.file_size.to_le_bytes());
            payload.extend_from_slice(&(bad_vec.len() as u32).to_le_bytes());
            payload.extend_from_slice(&f32::NAN.to_le_bytes());
            for v in bad_vec {
                payload.extend_from_slice(&v.to_le_bytes());
            }
            fs::write(&path, &payload).unwrap();
            assert!(
                get_cached_embedding(&cache_dir, &key).is_none(),
                "corrupt/non-unit cached vector must be treated as miss"
            );
        }
    }

    #[test]
    fn enforces_entry_count_and_byte_budget_evicting_oldest_entries() {
        let dir = tempdir().unwrap();
        let cache_dir = embedding_cache_dir(dir.path());
        // Initialize stats so writes update incrementally.
        assert_eq!(embedding_cache_stats(&cache_dir).entry_count, 0);

        let paths: Vec<PathBuf> = (0..5).map(|i| dir.path().join(format!("img_{i}.jpg"))).collect();
        for (i, img_path) in paths.iter().enumerate() {
            let key = EmbeddingKey {
                canonical_path: img_path,
                mtime_nanos: 100 + i as u128,
                file_size: 1000,
                model_id: "clip-v1",
            };
            // Sleep briefly so file mtimes strictly advance across filesystems.
            if i > 0 {
                std::thread::sleep(Duration::from_millis(20));
            }
            put_cached_embedding_with_limits(
                &cache_dir,
                &key,
                &[1.0, 0.0, 0.0, 0.0],
                Some(10.0),
                3,
                1024 * 1024,
                256,
            )
            .unwrap();
        }

        // Budget capped at 3 entries -> oldest 2 evicted, newest 3 retained.
        let stats = embedding_cache_stats(&cache_dir);
        assert_eq!(stats.entry_count, 3);
        let on_disk = scan_embedding_cache_entries(&cache_dir);
        assert_eq!(on_disk.len(), 3);

        // Verify byte budget eviction as well: each 4-dim v2 entry is 40 + 16 = 56 bytes.
        let after_byte_evict = enforce_embedding_cache_budget_with_limits(&cache_dir, 100, 120);
        assert_eq!(after_byte_evict.entry_count, 2);
        assert!(after_byte_evict.total_bytes <= 120);
    }

    #[test]
    fn rejects_symlinked_or_junctioned_cache_root_without_touching_target_files() {
        let dir = tempdir().unwrap();
        let target_dir = dir.path().join("external-target");
        fs::create_dir_all(&target_dir).unwrap();
        let target_emb = target_dir.join("precious.emb");
        let target_note = target_dir.join("keep.txt");
        fs::write(&target_emb, b"external-data").unwrap();
        fs::write(&target_note, b"do-not-delete").unwrap();

        let link_cache_dir = embedding_cache_dir(dir.path());
        #[cfg(unix)]
        let link_ok = std::os::unix::fs::symlink(&target_dir, &link_cache_dir).is_ok();
        #[cfg(windows)]
        let link_ok = std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &link_cache_dir.to_string_lossy(),
                &target_dir.to_string_lossy(),
            ])
            .status()
            .is_ok_and(|s| s.success());
        assert!(link_ok, "expected symlink/junction creation to succeed");

        let img_path = dir.path().join("photo.jpg");
        let key = EmbeddingKey {
            canonical_path: &img_path,
            mtime_nanos: 1,
            file_size: 100,
            model_id: "clip-v1",
        };

        // Write, budget eviction, stats, and clear must all refuse/ignore the redirected root.
        assert!(put_cached_embedding(&link_cache_dir, &key, &[1.0, 0.0]).is_err());
        assert_eq!(
            enforce_embedding_cache_budget_with_limits(&link_cache_dir, 0, 0),
            EmbeddingCacheStats::default()
        );
        assert_eq!(embedding_cache_stats(&link_cache_dir), EmbeddingCacheStats::default());
        assert!(clear_embedding_cache(&link_cache_dir).is_err());

        // Target directory files must remain completely untouched.
        assert_eq!(fs::read(&target_emb).unwrap(), b"external-data");
        assert_eq!(fs::read(&target_note).unwrap(), b"do-not-delete");
    }

    #[test]
    fn clear_embedding_cache_preserves_unrelated_files() {
        let dir = tempdir().unwrap();
        let cache_dir = embedding_cache_dir(dir.path());
        let img_path = dir.path().join("photo.jpg");
        let key = EmbeddingKey {
            canonical_path: &img_path,
            mtime_nanos: 10,
            file_size: 50,
            model_id: "clip-v1",
        };
        put_cached_embedding(&cache_dir, &key, &[1.0, 0.0]).unwrap();

        let stray_temp = cache_dir.join("abc.lightframe-ai-emb-123-456-0.tmp");
        let unrelated_txt = cache_dir.join("user-notes.txt");
        let unrelated_jpg = cache_dir.join("keep.jpg");
        fs::write(&stray_temp, b"temp-bytes").unwrap();
        fs::write(&unrelated_txt, b"keep-me").unwrap();
        fs::write(&unrelated_jpg, b"keep-image").unwrap();

        let cleared = clear_embedding_cache(&cache_dir).unwrap();
        assert_eq!(cleared.entry_count, 2); // 1 .emb + 1 .lightframe-ai-emb- temp file
        assert!(!stray_temp.exists());
        assert_eq!(fs::read(&unrelated_txt).unwrap(), b"keep-me");
        assert_eq!(fs::read(&unrelated_jpg).unwrap(), b"keep-image");
    }
}
