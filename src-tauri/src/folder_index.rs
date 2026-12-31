use crate::{commands::ImageFile, path_normalization::normalize_path_for_key};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

const FOLDER_INDEX_SCHEMA_VERSION: u32 = 3;
const MAX_SHARDS: usize = 64;
const MAX_SHARD_BYTES: u64 = 64 * 1024 * 1024;
const MAX_INDEX_BYTES: u64 = 128 * 1024 * 1024;

struct PendingWrite {
    index_root: PathBuf,
    folder: PathBuf,
    images: Vec<ImageFile>,
}
#[derive(Default)]
struct WriterState {
    latest: (u64, u64),
    pending: Option<PendingWrite>,
    running: bool,
}
impl WriterState {
    fn replace_pending(&mut self, revision: (u64, u64), pending: PendingWrite) -> bool {
        if revision < self.latest {
            return false;
        }
        self.latest = revision;
        self.pending = Some(pending);
        true
    }
}
fn writer_state() -> &'static Mutex<WriterState> {
    static STATE: OnceLock<Mutex<WriterState>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(WriterState::default()))
}
/// The index is advisory: retain only the newest committed catalog while one
/// writer is busy. Returning a verified snapshot never waits for disk persistence.
pub fn queue_folder_images(
    index_root: PathBuf,
    folder: PathBuf,
    images: Vec<ImageFile>,
    revision: (u64, u64),
) {
    let mut state = writer_state().lock().unwrap_or_else(|err| err.into_inner());
    if !state.replace_pending(revision, PendingWrite { index_root, folder, images }) {
        return;
    }
    if state.running {
        return;
    }
    state.running = true;
    std::thread::spawn(|| loop {
        let pending = {
            let mut state = writer_state().lock().unwrap_or_else(|err| err.into_inner());
            match state.pending.take() {
                Some(pending) => pending,
                None => {
                    state.running = false;
                    return;
                }
            }
        };
        if let Err(err) = write_folder_images(&pending.index_root, &pending.folder, &pending.images)
        {
            crate::logging::warn!(
                "folder_index",
                "Failed to persist folder index for '{}': {}",
                crate::logging::redact_path(&pending.folder),
                err
            );
        }
    });
}

#[derive(Debug, Serialize, Deserialize, Clone)]
struct PersistedFolderIndex {
    schema_version: u32,
    folder_key: String,
    folder_path: String,
    last_refreshed_at: u64,
    #[serde(default)]
    images: Vec<PersistedImageRecord>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
struct PersistedImageRecord {
    path: String,
    folder_path: String,
    canonical_path: String,
    file_name: String,
    extension: String,
    size_bytes: u64,
    modified_at: Option<String>,
    created_at: Option<String>,
    #[serde(default)]
    width: Option<u32>,
    #[serde(default)]
    height: Option<u32>,
    #[serde(default)]
    format: Option<String>,
    last_seen_at: u64,
}

impl PersistedImageRecord {
    fn from_image_file(
        image: &ImageFile,
        folder_path: &str,
        last_seen_at: u64,
        previous: Option<&PersistedImageRecord>,
    ) -> Self {
        let preserve_metadata = previous
            .map(|record| {
                record.size_bytes == image.size_bytes
                    && record.modified_at == image.modified_at
                    && record.created_at == image.created_at
            })
            .unwrap_or(false);

        Self {
            path: image.path.clone(),
            folder_path: folder_path.to_string(),
            canonical_path: previous
                .map(|record| record.canonical_path.clone())
                .filter(|path| !path.is_empty())
                .unwrap_or_else(|| normalize_path_for_key(Path::new(&image.path))),
            file_name: image.file_name.clone(),
            extension: image.extension.clone(),
            size_bytes: image.size_bytes,
            modified_at: image.modified_at.clone(),
            created_at: image.created_at.clone(),
            width: previous.filter(|_| preserve_metadata).and_then(|record| record.width),
            height: previous.filter(|_| preserve_metadata).and_then(|record| record.height),
            format: previous.filter(|_| preserve_metadata).and_then(|record| record.format.clone()),
            last_seen_at,
        }
    }

    fn to_image_file(&self) -> ImageFile {
        ImageFile {
            path: self.path.clone(),
            file_name: self.file_name.clone(),
            extension: self.extension.clone(),
            size_bytes: self.size_bytes,
            modified_at: self.modified_at.clone(),
            created_at: self.created_at.clone(),
        }
    }
}

pub fn folder_index_root(cache_root: &Path) -> PathBuf {
    cache_root.join("folder-index")
}

pub fn index_root(cache_root: &Path) -> PathBuf {
    folder_index_root(cache_root).join(format!("v{}", FOLDER_INDEX_SCHEMA_VERSION))
}

fn schema_parent_root(index_root: &Path) -> Option<&Path> {
    index_root
        .parent()
        .filter(|parent| parent.file_name().is_some_and(|name| name == "folder-index"))
}

fn safe_check_boundary(index_root: &Path) -> &Path {
    schema_parent_root(index_root).unwrap_or(index_root)
}

fn is_legacy_schema_dir_name(name: &str) -> bool {
    let Some(version_str) = name.strip_prefix('v') else {
        return false;
    };
    !version_str.is_empty()
        && version_str.bytes().all(|byte| byte.is_ascii_digit())
        && version_str.parse::<u32>().ok() != Some(FOLDER_INDEX_SCHEMA_VERSION)
}

fn is_safe_path_entry(path: &Path) -> bool {
    let metadata = match fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(err) => return err.kind() == std::io::ErrorKind::NotFound,
    };
    let is_symlink = metadata.file_type().is_symlink();
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        !is_symlink && metadata.file_attributes() & 0x400 == 0
    }
    #[cfg(not(windows))]
    {
        !is_symlink
    }
}

fn is_real_dir_no_reparse(path: &Path) -> bool {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return false;
    };
    if !metadata.file_type().is_dir() || metadata.file_type().is_symlink() {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 == 0
    }
    #[cfg(not(windows))]
    {
        true
    }
}

fn is_real_file_no_reparse(path: &Path) -> bool {
    let Ok(metadata) = fs::symlink_metadata(path) else {
        return false;
    };
    if !metadata.file_type().is_file() || metadata.file_type().is_symlink() {
        return false;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 == 0
    }
    #[cfg(not(windows))]
    {
        true
    }
}

fn remove_dir_tree_safely(dir: &Path) -> Result<(), String> {
    if !is_real_dir_no_reparse(dir) {
        return Err(format!(
            "Refusing to remove non-directory or redirected path '{}'",
            dir.display()
        ));
    }
    for entry in fs::read_dir(dir).map_err(|err| err.to_string())?.flatten() {
        let entry_path = entry.path();
        let Ok(metadata) = fs::symlink_metadata(&entry_path) else {
            continue;
        };
        if metadata.file_type().is_symlink() {
            continue;
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if metadata.file_attributes() & 0x400 != 0 {
                continue;
            }
        }
        if metadata.file_type().is_dir() {
            remove_dir_tree_safely(&entry_path)?;
        } else if metadata.file_type().is_file() {
            fs::remove_file(&entry_path).map_err(|err| {
                format!(
                    "Failed to remove legacy folder index file '{}': {}",
                    entry_path.display(),
                    err
                )
            })?;
        }
    }
    fs::remove_dir(dir).map_err(|err| {
        format!("Failed to remove legacy folder index directory '{}': {}", dir.display(), err)
    })
}

pub fn prune_legacy_schema_dirs(folder_index_root: &Path) -> Result<usize, String> {
    if !folder_index_root.exists() {
        return Ok(0);
    }
    if !is_real_dir_no_reparse(folder_index_root) {
        return Err("Folder index root is redirected".into());
    }

    let mut pruned = 0_usize;
    for entry in fs::read_dir(folder_index_root).map_err(|err| err.to_string())?.flatten() {
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        if !is_legacy_schema_dir_name(name) {
            continue;
        }
        let entry_path = entry.path();
        if !is_real_dir_no_reparse(&entry_path) {
            continue;
        }
        match remove_dir_tree_safely(&entry_path) {
            Ok(()) => pruned += 1,
            Err(err) => {
                crate::logging::warn!(
                    "folder_index",
                    "Failed to prune legacy folder index schema '{}': {}",
                    name,
                    err
                );
            }
        }
    }
    Ok(pruned)
}

fn prune_legacy_schema_dirs_once(index_root: &Path) {
    let Some(parent) = schema_parent_root(index_root) else {
        return;
    };
    static PRUNED_ROOTS: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
    let should_prune = {
        let mut seen = PRUNED_ROOTS
            .get_or_init(|| Mutex::new(HashSet::new()))
            .lock()
            .unwrap_or_else(|err| err.into_inner());
        seen.insert(parent.to_path_buf())
    };
    if should_prune {
        if let Err(err) = prune_legacy_schema_dirs(parent) {
            crate::logging::warn!(
                "folder_index",
                "Failed to prune legacy folder index schemas under '{}': {}",
                crate::logging::redact_path(parent),
                err
            );
        }
    }
}

fn count_dir_files_safely(dir: &Path) -> (usize, u64) {
    if !is_real_dir_no_reparse(dir) {
        return (0, 0);
    }
    let Ok(read_dir) = fs::read_dir(dir) else {
        return (0, 0);
    };
    let mut total_files = 0_usize;
    let mut total_bytes = 0_u64;
    for entry in read_dir.flatten() {
        let path = entry.path();
        let Ok(metadata) = fs::symlink_metadata(&path) else {
            continue;
        };
        if metadata.file_type().is_symlink() {
            continue;
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if metadata.file_attributes() & 0x400 != 0 {
                continue;
            }
        }
        if metadata.file_type().is_dir() {
            let (files, bytes) = count_dir_files_safely(&path);
            total_files = total_files.saturating_add(files);
            total_bytes = total_bytes.saturating_add(bytes);
        } else if metadata.file_type().is_file() {
            total_files = total_files.saturating_add(1);
            total_bytes = total_bytes.saturating_add(metadata.len());
        }
    }
    (total_files, total_bytes)
}

pub fn folder_index_cache_stats(cache_root: &Path) -> (usize, u64) {
    let root = folder_index_root(cache_root);
    if !root.exists() || !is_real_dir_no_reparse(&root) {
        return (0, 0);
    }
    let mut total_files = 0_usize;
    let mut total_bytes = 0_u64;
    let Ok(read_dir) = fs::read_dir(&root) else {
        return (0, 0);
    };
    for entry in read_dir.flatten() {
        let file_name = entry.file_name();
        let Some(name) = file_name.to_str() else {
            continue;
        };
        let path = entry.path();
        if !is_real_dir_no_reparse(&path) {
            continue;
        }
        if name == format!("v{}", FOLDER_INDEX_SCHEMA_VERSION) {
            let Ok(hex_dirs) = fs::read_dir(&path) else {
                continue;
            };
            for hex_dir in hex_dirs.flatten() {
                let hex_name = hex_dir.file_name();
                let Some(prefix) = hex_name.to_str().filter(|value| is_hex_name(value, 2)) else {
                    continue;
                };
                let hex_path = hex_dir.path();
                if !is_real_dir_no_reparse(&hex_path) {
                    continue;
                }
                let Ok(shards) = fs::read_dir(&hex_path) else {
                    continue;
                };
                for shard in shards.flatten() {
                    let shard_path = shard.path();
                    if !recognized_shard(&shard_path, prefix)
                        || !is_real_file_no_reparse(&shard_path)
                    {
                        continue;
                    }
                    if let Ok(metadata) = fs::symlink_metadata(&shard_path) {
                        total_files = total_files.saturating_add(1);
                        total_bytes = total_bytes.saturating_add(metadata.len());
                    }
                }
            }
        } else if is_legacy_schema_dir_name(name) {
            let (files, bytes) = count_dir_files_safely(&path);
            total_files = total_files.saturating_add(files);
            total_bytes = total_bytes.saturating_add(bytes);
        }
    }
    (total_files, total_bytes)
}

pub fn clear_folder_index(cache_root: &Path) -> Result<(), String> {
    let _guard = lock_index_io();
    let root = folder_index_root(cache_root);
    if !root.exists() {
        return Ok(());
    }
    if !is_real_dir_no_reparse(&root) {
        return Err(format!("Refusing to clear redirected folder index root '{}'", root.display()));
    }

    prune_legacy_schema_dirs(&root)?;

    let current = index_root(cache_root);
    if current.exists() && is_real_dir_no_reparse(&current) {
        let boundary = safe_check_boundary(&current);
        for directory in fs::read_dir(&current).map_err(|err| err.to_string())?.flatten() {
            let directory_name = directory.file_name();
            let Some(prefix) = directory_name.to_str().filter(|name| is_hex_name(name, 2)) else {
                continue;
            };
            let dir_path = directory.path();
            if !is_real_dir_no_reparse(&dir_path) || !safe_index_path(boundary, &dir_path) {
                continue;
            }
            for entry in fs::read_dir(&dir_path).map_err(|err| err.to_string())?.flatten() {
                let entry_path = entry.path();
                if !recognized_shard(&entry_path, prefix)
                    || !is_real_file_no_reparse(&entry_path)
                    || !safe_index_path(boundary, &entry_path)
                {
                    continue;
                }
                fs::remove_file(&entry_path).map_err(|err| {
                    format!(
                        "Failed to remove folder index shard '{}': {}",
                        entry_path.display(),
                        err
                    )
                })?;
            }
            prune_empty_hex_dir(&current, &dir_path);
        }
        let _ = fs::remove_dir(&current);
    }
    let _ = fs::remove_dir(&root);
    Ok(())
}

pub fn read_folder_images(index_root: &Path, folder_path: &Path) -> Vec<ImageFile> {
    let _guard = lock_index_io();
    let boundary = safe_check_boundary(index_root);
    if !safe_index_path(boundary, index_root) {
        return Vec::new();
    }
    let folder_key = folder_key(folder_path);
    let shard_path = shard_path(index_root, &folder_key);

    read_shard(boundary, &shard_path, &folder_key)
        .map(|index| index.images.iter().map(PersistedImageRecord::to_image_file).collect())
        .unwrap_or_default()
}

pub fn write_folder_images(
    index_root: &Path,
    folder_path: &Path,
    images: &[ImageFile],
) -> Result<(), String> {
    let _guard = lock_index_io();
    let boundary = safe_check_boundary(index_root);
    if !safe_index_path(boundary, index_root) {
        return Err("Folder index root contains an alias".into());
    }
    prune_legacy_schema_dirs_once(index_root);
    let folder_key = folder_key(folder_path);
    let shard_path = shard_path(index_root, &folder_key);

    if images.is_empty() {
        remove_shard(boundary, index_root, &shard_path)?;
        return Ok(());
    }

    let previous = read_shard(boundary, &shard_path, &folder_key);
    if previous.as_ref().is_some_and(|index| {
        index.images.len() == images.len()
            && index.images.iter().zip(images).all(|(old, new)| old.to_image_file() == *new)
    }) {
        return Ok(());
    }
    let previous_records = previous
        .map(|entry| {
            entry
                .images
                .into_iter()
                .map(|record| (record.path.clone(), record))
                .collect::<HashMap<_, _>>()
        })
        .unwrap_or_default();
    let refreshed_at = unix_timestamp_seconds();
    let folder_path_string = folder_path.to_string_lossy().to_string();

    let persisted_images = images
        .iter()
        .map(|image| {
            PersistedImageRecord::from_image_file(
                image,
                &folder_path_string,
                refreshed_at,
                previous_records.get(&image.path),
            )
        })
        .collect();

    write_shard(
        boundary,
        index_root,
        &shard_path,
        &PersistedFolderIndex {
            schema_version: FOLDER_INDEX_SCHEMA_VERSION,
            folder_key,
            folder_path: folder_path_string,
            last_refreshed_at: refreshed_at,
            images: persisted_images,
        },
    )?;
    enforce_limits(index_root, MAX_SHARDS, MAX_INDEX_BYTES)
}

fn enforce_limits(index_root: &Path, max_shards: usize, max_bytes: u64) -> Result<(), String> {
    if let Some(parent) = schema_parent_root(index_root) {
        if let Err(err) = prune_legacy_schema_dirs(parent) {
            crate::logging::warn!(
                "folder_index",
                "Failed to prune legacy folder index schemas during eviction: {}",
                err
            );
        }
    }
    if !index_root.exists() {
        return Ok(());
    }
    let boundary = safe_check_boundary(index_root);
    let mut shards = Vec::new();
    let mut hex_dirs = Vec::new();
    for directory in fs::read_dir(index_root).map_err(|err| err.to_string())?.flatten() {
        let directory_name = directory.file_name();
        let Some(prefix) = directory_name.to_str().filter(|name| is_hex_name(name, 2)) else {
            continue;
        };
        let dir_path = directory.path();
        if !is_real_dir_no_reparse(&dir_path) || !safe_index_path(boundary, &dir_path) {
            continue;
        }
        hex_dirs.push(dir_path.clone());
        for entry in fs::read_dir(&dir_path).map_err(|err| err.to_string())?.flatten() {
            let entry_path = entry.path();
            if !is_real_file_no_reparse(&entry_path)
                || !recognized_shard(&entry_path, prefix)
                || !safe_index_path(boundary, &entry_path)
            {
                continue;
            }
            if let Ok(metadata) = entry.metadata() {
                shards.push((metadata.modified().ok(), entry_path, metadata.len()));
            }
        }
    }
    shards.sort_by(|a, b| a.0.cmp(&b.0).then_with(|| a.1.cmp(&b.1)));
    let mut bytes: u64 = shards.iter().map(|entry| entry.2).sum();
    let mut count = shards.len();
    for (_, path, size) in shards {
        if count <= max_shards && bytes <= max_bytes {
            break;
        }
        remove_shard(boundary, index_root, &path)?;
        count -= 1;
        bytes = bytes.saturating_sub(size);
    }
    for hex_dir in hex_dirs {
        prune_empty_hex_dir(index_root, &hex_dir);
    }
    Ok(())
}

fn prune_empty_hex_dir(index_root: &Path, hex_dir: &Path) {
    if hex_dir.parent() != Some(index_root) {
        return;
    }
    let Some(name) = hex_dir.file_name().and_then(|value| value.to_str()) else {
        return;
    };
    if !is_hex_name(name, 2) || !is_real_dir_no_reparse(hex_dir) {
        return;
    }
    let _ = fs::remove_dir(hex_dir);
}

fn is_hex_name(name: &str, length: usize) -> bool {
    name.len() == length
        && name.bytes().all(|value| value.is_ascii_digit() || (b'a'..=b'f').contains(&value))
}
fn recognized_shard(path: &Path, prefix: &str) -> bool {
    path.extension().is_some_and(|extension| extension == "json")
        && path
            .file_stem()
            .and_then(|name| name.to_str())
            .is_some_and(|name| is_hex_name(name, 64) && name.starts_with(prefix))
}
fn safe_index_path(boundary: &Path, path: &Path) -> bool {
    if !path.starts_with(boundary) {
        return false;
    }
    for ancestor in path.ancestors() {
        if !is_safe_path_entry(ancestor) {
            return false;
        }
        if ancestor == boundary {
            return true;
        }
    }
    false
}

fn folder_key(folder_path: &Path) -> String {
    normalize_path_for_key(folder_path)
}

fn shard_path(index_root: &Path, folder_key: &str) -> PathBuf {
    let digest = digest_hex(folder_key.as_bytes());
    index_root.join(&digest[0..2]).join(format!("{}.json", digest))
}

fn read_shard(
    boundary: &Path,
    shard_path: &Path,
    expected_folder_key: &str,
) -> Option<PersistedFolderIndex> {
    if !safe_index_path(boundary, shard_path) {
        return None;
    }
    if fs::metadata(shard_path).ok()?.len() > MAX_SHARD_BYTES {
        return None;
    }

    let content = match fs::read_to_string(shard_path) {
        Ok(content) => content,
        Err(err) => {
            crate::logging::warn!(
                "folder_index",
                "Failed to read folder index shard '{}': {}. Falling back to empty cache.",
                crate::logging::redact_path(shard_path),
                err
            );
            return None;
        }
    };

    let parsed = match serde_json::from_str::<PersistedFolderIndex>(&content) {
        Ok(parsed) => parsed,
        Err(err) => {
            crate::logging::warn!(
                "folder_index",
                "Failed to parse folder index shard '{}': {}. Falling back to empty cache.",
                crate::logging::redact_path(shard_path),
                err
            );
            return None;
        }
    };

    if parsed.schema_version != FOLDER_INDEX_SCHEMA_VERSION {
        crate::logging::warn!(
            "folder_index",
            "Discarding folder index shard '{}' due to schema version mismatch (found {}, expected {}).",
            crate::logging::redact_path(shard_path),
            parsed.schema_version,
            FOLDER_INDEX_SCHEMA_VERSION
        );
        return None;
    }

    if parsed.folder_key != expected_folder_key {
        crate::logging::warn!(
            "folder_index",
            "Discarding folder index shard '{}' because the folder key did not match the requested folder.",
            crate::logging::redact_path(shard_path)
        );
        return None;
    }

    Some(parsed)
}

fn write_shard(
    boundary: &Path,
    index_root: &Path,
    shard_path: &Path,
    index: &PersistedFolderIndex,
) -> Result<(), String> {
    if !safe_index_path(boundary, shard_path) {
        return Err("Folder index shard contains an alias".into());
    }

    let serialized = serde_json::to_string(index)
        .map_err(|err| format!("Failed to serialize folder index shard: {}", err))?;
    if serialized.len() as u64 > MAX_SHARD_BYTES {
        remove_shard(boundary, index_root, shard_path)?;
        return Ok(());
    }

    crate::atomic_file::write_text_file_atomically(shard_path, &serialized, "folder index shard")
}

fn remove_shard(boundary: &Path, index_root: &Path, shard_path: &Path) -> Result<(), String> {
    if !safe_index_path(boundary, shard_path) {
        return Err("Folder index removal path contains an alias".into());
    }
    if !shard_path.exists() {
        return Ok(());
    }

    fs::remove_file(shard_path)
        .map_err(|err| format!("Failed to remove folder index shard: {}", err))?;
    if let Some(parent) = shard_path.parent() {
        prune_empty_hex_dir(index_root, parent);
    }
    Ok(())
}

fn digest_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut output = String::with_capacity(digest.len() * 2);
    for byte in digest {
        let _ = write!(&mut output, "{:02x}", byte);
    }
    output
}

fn lock_index_io() -> std::sync::MutexGuard<'static, ()> {
    static INDEX_IO_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    INDEX_IO_LOCK.get_or_init(|| Mutex::new(())).lock().unwrap_or_else(|err| err.into_inner())
}

fn unix_timestamp_seconds() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;
    use tempfile::tempdir;

    #[test]
    fn empty_catalog_delete_rejects_redirected_shard_directory() {
        let dir = tempdir().unwrap();
        let root = index_root(dir.path());
        let folder = dir.path().join("photos");
        fs::create_dir_all(&folder).unwrap();
        let shard = shard_path(&root, &folder_key(&folder));
        fs::create_dir_all(&root).unwrap();
        let outside = dir.path().join("outside-index");
        fs::create_dir(&outside).unwrap();
        let preserved = outside.join(shard.file_name().unwrap());
        fs::write(&preserved, b"preserve outside shard").unwrap();
        let alias = shard.parent().unwrap();
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, alias).unwrap();
        #[cfg(windows)]
        {
            let result = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(alias)
                .arg(&outside)
                .output()
                .unwrap();
            assert!(
                result.status.success(),
                "junction fixture failed: {}",
                String::from_utf8_lossy(&result.stdout)
            );
        }
        assert!(write_folder_images(&root, &folder, &[]).is_err());
        assert_eq!(fs::read(preserved).unwrap(), b"preserve outside shard");
        // Remove only the alias fixture, retaining the external target.
        #[cfg(windows)]
        fs::remove_dir(alias).unwrap();
        #[cfg(unix)]
        fs::remove_file(alias).unwrap();
    }

    #[test]
    fn advisory_queue_coalesces_and_rejects_late_stale_refreshes() {
        let mut state = WriterState::default();
        let pending = |name| PendingWrite {
            index_root: PathBuf::from("synthetic-index"),
            folder: PathBuf::from(name),
            images: Vec::new(),
        };
        assert!(state.replace_pending((1, 1), pending("older")));
        assert!(state.replace_pending((1, 3), pending("newest")));
        assert!(!state.replace_pending((1, 2), pending("late")));
        assert_eq!(state.pending.take().unwrap().folder, PathBuf::from("newest"));
        assert!(state.replace_pending((2, 1), pending("replacement")));
        assert!(!state.replace_pending((1, 10), pending("old-session")));
    }

    #[test]
    fn eviction_preserves_files_outside_recognized_hash_shards() {
        let dir = tempdir().unwrap();
        let root = index_root(dir.path());
        let unrelated = root.join("ab").join("notes.json");
        fs::create_dir_all(unrelated.parent().unwrap()).unwrap();
        fs::write(&unrelated, b"preserve").unwrap();
        enforce_limits(&root, 0, 0).unwrap();
        assert_eq!(fs::read(unrelated).unwrap(), b"preserve");
    }

    #[test]
    fn unchanged_catalog_does_not_rewrite_shard() {
        let dir = tempdir().unwrap();
        let folder = dir.path().join("images");
        fs::create_dir_all(&folder).unwrap();
        let root = index_root(dir.path());
        let images = vec![make_image(&folder, "one.jpg", 1, "100")];
        write_folder_images(&root, &folder, &images).unwrap();
        let shard = shard_path(&root, &folder_key(&folder));
        let boundary = safe_check_boundary(&root);
        let mut persisted = read_shard(boundary, &shard, &folder_key(&folder)).unwrap();
        persisted.last_refreshed_at = 1;
        write_shard(boundary, &root, &shard, &persisted).unwrap();
        let before = fs::read(&shard).unwrap();
        write_folder_images(&root, &folder, &images).unwrap();
        assert_eq!(fs::read(shard).unwrap(), before);
    }

    #[test]
    fn distinct_folder_shards_evict_under_count_and_byte_limits() {
        let dir = tempdir().unwrap();
        let root = index_root(dir.path());
        for index in 0..MAX_SHARDS + 3 {
            let folder = dir.path().join(format!("images-{index}"));
            fs::create_dir_all(&folder).unwrap();
            let images = vec![make_image(&folder, "one.jpg", 1, "100")];
            write_folder_images(&root, &folder, &images).unwrap();
        }
        let count = || {
            fs::read_dir(&root)
                .unwrap()
                .flatten()
                .map(|entry| fs::read_dir(entry.path()).unwrap().count())
                .sum::<usize>()
        };
        assert_eq!(count(), MAX_SHARDS);
        enforce_limits(&root, MAX_SHARDS, 1).unwrap();
        assert_eq!(count(), 0);
    }

    fn make_image(folder: &Path, file_name: &str, size_bytes: u64, modified_at: &str) -> ImageFile {
        let path = folder.join(file_name);
        fs::write(&path, vec![0_u8; size_bytes as usize]).unwrap();

        ImageFile {
            path: path.to_string_lossy().to_string(),
            file_name: file_name.to_string(),
            extension: path
                .extension()
                .and_then(|value| value.to_str())
                .unwrap_or_default()
                .to_string(),
            size_bytes,
            modified_at: Some(modified_at.to_string()),
            created_at: None,
        }
    }

    #[test]
    fn read_folder_images_returns_empty_for_missing_or_corrupt_index() {
        let dir = tempdir().unwrap();
        let folder = dir.path().join("images");
        fs::create_dir_all(&folder).unwrap();
        let index_root = index_root(dir.path());

        assert!(read_folder_images(&index_root, &folder).is_empty());

        let folder_key = folder_key(&folder);
        let corrupt_shard = shard_path(&index_root, &folder_key);
        fs::create_dir_all(corrupt_shard.parent().unwrap()).unwrap();
        fs::write(&corrupt_shard, "{not-valid-json").unwrap();

        assert!(read_folder_images(&index_root, &folder).is_empty());
    }

    #[test]
    fn folder_images_round_trip_through_versioned_index() {
        let dir = tempdir().unwrap();
        let folder = dir.path().join("images");
        fs::create_dir_all(&folder).unwrap();
        let index_root = index_root(dir.path());
        let images = vec![
            make_image(&folder, "one.jpg", 1, "100"),
            make_image(&folder, "two.png", 2, "200"),
        ];

        write_folder_images(&index_root, &folder, &images).unwrap();

        assert_eq!(read_folder_images(&index_root, &folder), images);
    }

    #[test]
    fn read_folder_images_discards_incompatible_schema_versions() {
        let dir = tempdir().unwrap();
        let folder = dir.path().join("images");
        fs::create_dir_all(&folder).unwrap();
        let index_root = index_root(dir.path());
        let folder_key = folder_key(&folder);
        let shard_file = shard_path(&index_root, &folder_key);

        fs::create_dir_all(shard_file.parent().unwrap()).unwrap();
        fs::write(
            &shard_file,
            format!(
                r#"{{"schema_version":999,"folder_key":"{}","folder_path":"{}","last_refreshed_at":0,"images":[]}}"#,
                folder_key,
                folder.to_string_lossy()
            ),
        )
        .unwrap();

        assert!(read_folder_images(&index_root, &folder).is_empty());
    }

    #[test]
    fn write_folder_images_reconciles_added_removed_and_modified_records() {
        let dir = tempdir().unwrap();
        let folder = dir.path().join("images");
        fs::create_dir_all(&folder).unwrap();
        let index_root = index_root(dir.path());
        let initial_images =
            vec![make_image(&folder, "a.jpg", 1, "100"), make_image(&folder, "b.jpg", 2, "200")];

        write_folder_images(&index_root, &folder, &initial_images).unwrap();

        let refreshed_images =
            vec![make_image(&folder, "b.jpg", 5, "500"), make_image(&folder, "c.jpg", 3, "300")];
        write_folder_images(&index_root, &folder, &refreshed_images).unwrap();

        assert_eq!(read_folder_images(&index_root, &folder), refreshed_images);
    }

    #[test]
    fn folder_lookup_uses_canonical_folder_keys() {
        let dir = tempdir().unwrap();
        let folder = dir.path().join("images");
        fs::create_dir_all(&folder).unwrap();
        let index_root = index_root(dir.path());
        let images = vec![make_image(&folder, "one.jpg", 1, "100")];

        write_folder_images(&index_root, &folder, &images).unwrap();

        let alternate_folder_path = folder.join(".");
        assert_eq!(read_folder_images(&index_root, &alternate_folder_path), images);
    }

    #[test]
    fn unrelated_corrupt_shard_does_not_block_valid_folder_reads() {
        let dir = tempdir().unwrap();
        let first_folder = dir.path().join("first");
        let second_folder = dir.path().join("second");
        fs::create_dir_all(&first_folder).unwrap();
        fs::create_dir_all(&second_folder).unwrap();
        let index_root = index_root(dir.path());
        let images = vec![make_image(&first_folder, "one.jpg", 1, "100")];

        write_folder_images(&index_root, &first_folder, &images).unwrap();

        let second_folder_key = folder_key(&second_folder);
        let corrupt_shard = shard_path(&index_root, &second_folder_key);
        fs::create_dir_all(corrupt_shard.parent().unwrap()).unwrap();
        fs::write(&corrupt_shard, "{not-valid-json").unwrap();

        assert_eq!(read_folder_images(&index_root, &first_folder), images);
    }

    #[test]
    fn prunes_legacy_schema_dirs_while_preserving_active_v3_and_skipping_symlinked_dirs() {
        let dir = tempdir().unwrap();
        let cache_root = dir.path();
        let root = index_root(cache_root);
        let parent = folder_index_root(cache_root);
        let folder = dir.path().join("photos");
        fs::create_dir_all(&folder).unwrap();
        let images = vec![make_image(&folder, "active.jpg", 10, "100")];
        write_folder_images(&root, &folder, &images).unwrap();

        let v2_file = parent.join("v2").join("ab").join("old.json");
        let v4_file = parent.join("v4").join("cd").join("newer.json");
        let unrelated_dir = parent.join("notes");
        fs::create_dir_all(v2_file.parent().unwrap()).unwrap();
        fs::create_dir_all(v4_file.parent().unwrap()).unwrap();
        fs::create_dir_all(&unrelated_dir).unwrap();
        fs::write(&v2_file, b"legacy-v2").unwrap();
        fs::write(&v4_file, b"legacy-v4").unwrap();
        fs::write(unrelated_dir.join("keep.txt"), b"keep").unwrap();

        let outside = dir.path().join("outside-v9-target");
        fs::create_dir(&outside).unwrap();
        let outside_file = outside.join("precious.json");
        fs::write(&outside_file, b"do-not-delete").unwrap();
        let symlinked_v9 = parent.join("v9");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, &symlinked_v9).unwrap();
        #[cfg(windows)]
        {
            let result = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(&symlinked_v9)
                .arg(&outside)
                .output()
                .unwrap();
            assert!(
                result.status.success(),
                "junction fixture failed: {}",
                String::from_utf8_lossy(&result.stdout)
            );
        }

        enforce_limits(&root, MAX_SHARDS, MAX_INDEX_BYTES).unwrap();

        assert!(!parent.join("v2").exists());
        assert!(!parent.join("v4").exists());
        assert!(unrelated_dir.join("keep.txt").exists());
        assert_eq!(read_folder_images(&root, &folder), images);
        assert_eq!(fs::read(&outside_file).unwrap(), b"do-not-delete");

        #[cfg(windows)]
        fs::remove_dir(&symlinked_v9).unwrap();
        #[cfg(unix)]
        fs::remove_file(&symlinked_v9).unwrap();
    }

    #[test]
    fn prunes_empty_hex_subdirectories_after_shard_eviction() {
        let dir = tempdir().unwrap();
        let root = index_root(dir.path());
        let folder = dir.path().join("photos");
        fs::create_dir_all(&folder).unwrap();
        let images = vec![make_image(&folder, "one.jpg", 1, "100")];
        write_folder_images(&root, &folder, &images).unwrap();

        let shard = shard_path(&root, &folder_key(&folder));
        let hex_dir = shard.parent().unwrap().to_path_buf();
        assert!(hex_dir.exists());

        enforce_limits(&root, 0, 0).unwrap();

        assert!(!shard.exists());
        assert!(!hex_dir.exists());
    }

    #[test]
    fn safe_index_path_allows_reparse_ancestors_above_cache_root() {
        let dir = tempdir().unwrap();
        let real_parent = dir.path().join("real-appdata");
        fs::create_dir_all(&real_parent).unwrap();
        let junction_parent = dir.path().join("linked-appdata");

        #[cfg(unix)]
        std::os::unix::fs::symlink(&real_parent, &junction_parent).unwrap();
        #[cfg(windows)]
        {
            let result = std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(&junction_parent)
                .arg(&real_parent)
                .output()
                .unwrap();
            assert!(
                result.status.success(),
                "junction fixture failed: {}",
                String::from_utf8_lossy(&result.stdout)
            );
        }

        let cache_root = junction_parent.join("com.lightframe.app");
        let root = index_root(&cache_root);
        let folder = dir.path().join("photos");
        fs::create_dir_all(&folder).unwrap();
        let images = vec![make_image(&folder, "one.jpg", 1, "100")];

        write_folder_images(&root, &folder, &images).unwrap();
        assert_eq!(read_folder_images(&root, &folder), images);

        #[cfg(windows)]
        fs::remove_dir(&junction_parent).unwrap();
        #[cfg(unix)]
        fs::remove_file(&junction_parent).unwrap();
    }
}
