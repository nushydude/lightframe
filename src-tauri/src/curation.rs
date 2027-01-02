use crate::atomic_file::{build_unique_sibling_path, write_text_file_atomically};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

const LEGACY_FILE_NAME: &str = "curation.json";
const STORE_DIRECTORY_NAME: &str = "curation";
const JOURNAL_FILE_NAME: &str = "pending.json";
const LOCK_FILE_NAME: &str = "store.lock";

// Derived Windows alias lookup only: fixed 2 MiB per store, at most two stores.
// Membership collisions can add shard reads; full exact/unique matching below
// still decides identity. The persisted curation format is unchanged.
#[cfg(windows)]
const ALIAS_FILTER_WORDS: usize = 1024;
#[cfg(windows)]
#[derive(Default)]
struct AliasShardFilter {
    bits: Vec<u64>,
    populated: bool,
}
#[cfg(windows)]
impl AliasShardFilter {
    fn from_metadata(metadata: &HashMap<String, ImageCuration>) -> Self {
        let mut filter =
            Self { bits: vec![0; ALIAS_FILTER_WORDS], populated: !metadata.is_empty() };
        for entry in metadata.values() {
            for position in alias_positions(&entry.path) {
                filter.bits[position / 64] |= 1 << (position % 64);
            }
        }
        filter
    }
    fn may_contain(&self, positions: [usize; 3]) -> bool {
        self.populated
            && positions
                .iter()
                .all(|position| self.bits[position / 64] & (1 << (position % 64)) != 0)
    }
}
#[cfg(windows)]
fn alias_positions(path: &str) -> [usize; 3] {
    let hash =
        normalize_lookup_path(path).as_bytes().iter().fold(0xcbf29ce484222325_u64, |hash, byte| {
            (hash ^ u64::from(*byte)).wrapping_mul(0x100000001b3)
        });
    [hash, hash.rotate_left(21), hash.rotate_left(43)]
        .map(|value| value as usize & (ALIAS_FILTER_WORDS * 64 - 1))
}
#[cfg(windows)]
type ShardStamp = Option<(u64, Option<std::time::SystemTime>)>;
#[cfg(windows)]
struct AliasShardIndex {
    filters: Vec<AliasShardFilter>,
    stamps: Vec<ShardStamp>,
    dirty: [bool; 256],
    initialized: bool,
}
#[cfg(windows)]
impl AliasShardIndex {
    fn new() -> Self {
        Self {
            filters: (0..256).map(|_| AliasShardFilter::default()).collect(),
            stamps: vec![None; 256],
            dirty: [false; 256],
            initialized: false,
        }
    }

    fn update_shard_from_metadata(
        &mut self,
        config_dir: &Path,
        id: u8,
        metadata: &HashMap<String, ImageCuration>,
    ) {
        let idx = id as usize;
        if metadata.is_empty() {
            self.filters[idx] = AliasShardFilter::default();
            self.stamps[idx] = None;
            self.dirty[idx] = false;
        } else {
            let path = shard_path(config_dir, id);
            let stamp = shard_stamp(&path);
            self.filters[idx] = AliasShardFilter::from_metadata(metadata);
            self.stamps[idx] = stamp;
            self.dirty[idx] = stamp.is_none();
        }
    }
}
#[cfg(windows)]
static ALIAS_SHARD_INDEXES: Mutex<std::collections::VecDeque<(PathBuf, AliasShardIndex)>> =
    Mutex::new(std::collections::VecDeque::new());
#[cfg(windows)]
fn shard_stamp(path: &Path) -> ShardStamp {
    fs::metadata(path).ok().map(|metadata| (metadata.len(), metadata.modified().ok()))
}
#[cfg(all(test, windows))]
thread_local! {
    static INJECT_ALIAS_SCAN_FAILURE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}
#[cfg(windows)]
fn scan_shard_stamps(config_dir: &Path) -> Result<[ShardStamp; 256], String> {
    #[cfg(test)]
    if INJECT_ALIAS_SCAN_FAILURE.with(|cell| cell.get()) {
        return Err("Injected curation directory scan failure".to_string());
    }
    let mut stamps = [None; 256];
    let store_dir = store_directory(config_dir);
    let entries = match fs::read_dir(&store_dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(stamps),
        Err(error) => {
            return Err(format!(
                "Failed to scan curation store directory '{}': {}",
                store_dir.display(),
                error
            ));
        }
    };
    for entry_result in entries {
        let entry = entry_result.map_err(|error| {
            format!(
                "Failed to inspect curation store entry in '{}': {}",
                store_dir.display(),
                error
            )
        })?;
        let path = entry.path();
        let Some(id) = parse_shard_id(&path) else {
            continue;
        };
        let metadata = entry.metadata().map_err(|error| {
            format!("Failed to inspect curation shard metadata '{}': {}", path.display(), error)
        })?;
        stamps[id as usize] = Some((metadata.len(), metadata.modified().ok()));
    }
    Ok(stamps)
}
#[cfg(windows)]
fn refresh_alias_shard(
    config_dir: &Path,
    index: &mut AliasShardIndex,
    id: u8,
    observed_stamp: ShardStamp,
) -> bool {
    let path = shard_path(config_dir, id);
    match read_shard_metadata_file(&path) {
        Ok(metadata) => {
            index.filters[id as usize] = AliasShardFilter::from_metadata(&metadata);
            index.stamps[id as usize] = observed_stamp.or_else(|| shard_stamp(&path));
            index.dirty[id as usize] = false;
            true
        }
        Err(error) => {
            crate::logging::warn!(
                "curation",
                "{}. Leaving curation alias shard dirty for retry on next access.",
                crate::logging::redact_text(&error)
            );
            // Never permanently cache an empty filter with a valid stamp on a transient
            // read error; force a retry on the next read or write.
            index.stamps[id as usize] = None;
            index.dirty[id as usize] = true;
            false
        }
    }
}
#[cfg(windows)]
fn refresh_changed_alias_shards(
    config_dir: &Path,
    index: &mut AliasShardIndex,
) -> Result<usize, String> {
    let observed_stamps = scan_shard_stamps(config_dir)?;
    let mut refreshed = 0;
    for id in 0..=u8::MAX {
        let idx = id as usize;
        let observed = observed_stamps[idx];
        match (index.stamps[idx], observed, index.dirty[idx]) {
            (None, None, false) => {}
            (_, None, _) => {
                index.filters[idx] = AliasShardFilter::default();
                index.stamps[idx] = None;
                index.dirty[idx] = false;
                refreshed += 1;
            }
            (existing, Some(new_stamp), is_dirty)
                if (is_dirty || existing != Some(new_stamp))
                    && refresh_alias_shard(config_dir, index, id, Some(new_stamp)) =>
            {
                refreshed += 1;
            }
            _ => {}
        }
    }
    index.initialized = true;
    Ok(refreshed)
}
#[cfg(windows)]
fn alias_candidate_shards(config_dir: &Path, paths: &[String]) -> HashSet<u8> {
    let key = crate::authority::path_key(config_dir);
    let mut indexes = ALIAS_SHARD_INDEXES.lock().unwrap_or_else(|error| error.into_inner());
    let position = indexes.iter().position(|(stored, _)| stored == &key);
    let mut index = position
        .and_then(|position| indexes.remove(position))
        .map(|(_, index)| index)
        .unwrap_or_else(AliasShardIndex::new);
    let scan_error = refresh_changed_alias_shards(config_dir, &mut index).err();
    if let Some(error) = &scan_error {
        crate::logging::warn!(
            "curation",
            "{}. Falling back to direct shards without caching empty alias presence.",
            crate::logging::redact_text(error)
        );
    }
    let positions: Vec<_> = paths.iter().map(|path| alias_positions(path)).collect();
    let mut shards: HashSet<u8> = index
        .filters
        .iter()
        .enumerate()
        .filter_map(|(id, filter)| {
            (index.dirty[id] || positions.iter().any(|positions| filter.may_contain(*positions)))
                .then_some(id as u8)
        })
        .collect();
    if scan_error.is_some() {
        for path in paths {
            shards.insert(shard_id(path.trim()));
        }
    }
    if index.initialized {
        indexes.push_front((key, index));
        indexes.truncate(2);
    }
    shards
}
#[cfg(windows)]
fn update_alias_shard_from_metadata(
    config_dir: &Path,
    id: u8,
    metadata: &HashMap<String, ImageCuration>,
) {
    let key = crate::authority::path_key(config_dir);
    let mut indexes = ALIAS_SHARD_INDEXES.lock().unwrap_or_else(|error| error.into_inner());
    if let Some((_, index)) = indexes.iter_mut().find(|(stored, _)| stored == &key) {
        index.update_shard_from_metadata(config_dir, id, metadata);
    }
}

#[cfg(windows)]
fn unique_alias_targets(paths: &[String]) -> HashMap<String, Option<String>> {
    let mut targets = HashMap::new();
    for path in paths {
        let entry =
            targets.entry(normalize_lookup_path(path)).or_insert_with(|| Some(path.clone()));
        if entry.as_ref() != Some(path) {
            *entry = None;
        }
    }
    targets
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub(crate) struct ImageCuration {
    pub path: String,
    pub favorite: bool,
    pub rating: u8,
    pub updated_at: u64,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ImageCurationUpdate {
    pub file_path: String,
    pub favorite: bool,
    pub rating: i32,
}

#[derive(Debug, Serialize, Deserialize)]
struct CurationJournal {
    updated_at: u64,
    updates: Vec<ImageCurationUpdate>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    prune_alias_keys: Vec<String>,
}

fn store_directory(config_dir: &Path) -> PathBuf {
    config_dir.join(STORE_DIRECTORY_NAME)
}

fn journal_path(config_dir: &Path) -> PathBuf {
    store_directory(config_dir).join(JOURNAL_FILE_NAME)
}

fn acquire_store_lock(config_dir: &Path) -> Result<fs::File, String> {
    let directory = store_directory(config_dir);
    fs::create_dir_all(&directory)
        .map_err(|error| format!("Failed to create curation store: {error}"))?;
    let lock_path = directory.join(LOCK_FILE_NAME);
    let lock_file = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(&lock_path)
        .map_err(|error| {
            format!("Failed to open curation store lock '{}': {error}", lock_path.display())
        })?;
    lock_file.lock().map_err(|error| {
        format!("Failed to lock curation store '{}': {error}", lock_path.display())
    })?;
    Ok(lock_file)
}

fn shard_id(file_path: &str) -> u8 {
    let hash = file_path.as_bytes().iter().fold(0xcbf29ce484222325_u64, |hash, byte| {
        (hash ^ u64::from(*byte)).wrapping_mul(0x100000001b3)
    });
    (hash & 0xff) as u8
}

fn shard_path(config_dir: &Path, id: u8) -> PathBuf {
    store_directory(config_dir).join(format!("{id:02x}.json"))
}

#[cfg(any(windows, test))]
fn parse_shard_id(path: &Path) -> Option<u8> {
    let file_name = path.file_name()?.to_str()?;
    let hex = file_name.strip_suffix(".json")?;
    if hex.len() != 2 {
        return None;
    }
    u8::from_str_radix(hex, 16).ok()
}

fn normalize_metadata(metadata: HashMap<String, ImageCuration>) -> HashMap<String, ImageCuration> {
    let mut normalized = HashMap::new();
    for (key, mut value) in metadata {
        let normalized_path = if value.path.trim().is_empty() {
            key.trim().to_string()
        } else {
            value.path.trim().to_string()
        };
        if normalized_path.is_empty() {
            continue;
        }

        value.path = normalized_path.clone();
        value.rating = value.rating.min(5);
        if value.favorite || value.rating > 0 {
            normalized.insert(normalized_path, value);
        }
    }
    normalized
}

fn read_metadata_file(path: &Path) -> Result<HashMap<String, ImageCuration>, String> {
    if !path.exists() {
        return Ok(HashMap::new());
    }
    let content = fs::read_to_string(path).map_err(|error| {
        format!("Failed to read curation metadata '{}': {}", path.display(), error)
    })?;
    let parsed =
        serde_json::from_str::<HashMap<String, ImageCuration>>(&content).map_err(|error| {
            format!("Failed to parse curation metadata '{}': {}", path.display(), error)
        })?;
    Ok(normalize_metadata(parsed))
}

fn is_journal_destination(destination: &Path) -> bool {
    destination.file_name().and_then(|name| name.to_str()) == Some(JOURNAL_FILE_NAME)
}

fn read_journal_file_unquarantined(path: &Path) -> Result<CurationJournal, String> {
    let content = fs::read_to_string(path).map_err(|error| {
        format!("Failed to read curation journal '{}': {}", path.display(), error)
    })?;
    serde_json::from_str::<CurationJournal>(&content).map_err(|error| {
        format!("Failed to parse curation journal '{}': {}", path.display(), error)
    })
}

fn validate_staged_file(destination: &Path, candidate: &Path) -> Result<(), String> {
    if is_journal_destination(destination) {
        read_journal_file_unquarantined(candidate).map(|_| ())
    } else {
        read_metadata_file_unquarantined(candidate).map(|_| ())
    }
}

fn read_metadata_file_unquarantined(path: &Path) -> Result<HashMap<String, ImageCuration>, String> {
    let content = fs::read_to_string(path).map_err(|error| {
        format!("Failed to read curation metadata '{}': {}", path.display(), error)
    })?;
    let parsed =
        serde_json::from_str::<HashMap<String, ImageCuration>>(&content).map_err(|error| {
            format!("Failed to parse curation metadata '{}': {}", path.display(), error)
        })?;
    Ok(normalize_metadata(parsed))
}

fn parse_backup_sort_key(path: &Path) -> (u128, u64, std::time::SystemTime) {
    let mtime = fs::metadata(path)
        .and_then(|metadata| metadata.modified())
        .unwrap_or(std::time::UNIX_EPOCH);

    let Some(file_name) = path.file_name().and_then(|name| name.to_str()) else {
        return (0, 0, mtime);
    };

    let Some((_, backup_suffix)) = [".lightframe-backup-", ".lightframe-replace-backup-"]
        .into_iter()
        .find_map(|marker| file_name.split_once(marker))
    else {
        return (0, 0, mtime);
    };

    let Some(version) = backup_suffix.strip_suffix(".json") else {
        return (0, 0, mtime);
    };

    let mut parts = version.split('-');
    let timestamp = parts.next().and_then(|value| value.parse::<u128>().ok()).unwrap_or(0);
    let attempt = parts.next_back().and_then(|value| value.parse::<u64>().ok()).unwrap_or(0);

    (timestamp, attempt, mtime)
}

#[cfg(test)]
thread_local! {
    static INJECT_PROMOTION_FAILURE: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

#[cfg(test)]
pub fn set_inject_promotion_failure(fail: bool) {
    INJECT_PROMOTION_FAILURE.with(|cell| cell.set(fail));
}

fn should_inject_promotion_failure() -> bool {
    #[cfg(test)]
    {
        INJECT_PROMOTION_FAILURE.with(|cell| cell.get())
    }
    #[cfg(not(test))]
    {
        false
    }
}

fn read_shard_metadata_file(path: &Path) -> Result<HashMap<String, ImageCuration>, String> {
    if !path.exists() {
        return Ok(HashMap::new());
    }
    let content = fs::read_to_string(path).map_err(|error| {
        format!("Failed to read curation metadata '{}': {}", path.display(), error)
    })?;
    match serde_json::from_str::<HashMap<String, ImageCuration>>(&content) {
        Ok(parsed) => Ok(normalize_metadata(parsed)),
        Err(parse_error) => {
            let quarantine_path = build_unique_sibling_path(path, "corrupt")?;
            fs::rename(path, &quarantine_path).map_err(|quarantine_error| {
                format!(
                    "Failed to parse curation metadata '{}': {}. Failed to quarantine the invalid shard as '{}': {}",
                    path.display(),
                    parse_error,
                    quarantine_path.display(),
                    quarantine_error
                )
            })?;
            crate::logging::warn!(
                "curation",
                "Failed to parse curation metadata '{}': {}. Quarantined the invalid shard as '{}'.",
                crate::logging::redact_path(path),
                parse_error,
                crate::logging::redact_path(&quarantine_path)
            );

            if let Some(parent) = path.parent() {
                if let Ok(entries) = fs::read_dir(parent) {
                    let mut backups = Vec::new();
                    for entry in entries.flatten() {
                        let backup_path = entry.path();
                        if let Some(destination) = staged_backup_destination(parent, &backup_path) {
                            if destination.file_name() == path.file_name() {
                                backups.push(backup_path);
                            }
                        }
                    }
                    backups.sort_by_key(|backup| parse_backup_sort_key(backup));
                    while let Some(candidate_backup) = backups.pop() {
                        match read_metadata_file_unquarantined(&candidate_backup) {
                            Ok(parsed_backup) => {
                                if should_inject_promotion_failure() {
                                    return Err(format!(
                                        "Failed to promote newest valid staged backup '{}' to '{}': Injected promotion failure",
                                        candidate_backup.display(),
                                        path.display()
                                    ));
                                }
                                return fs::rename(&candidate_backup, path)
                                    .map(|_| {
                                        crate::logging::info!(
                                            "curation",
                                            "Recovered curation shard metadata from staged backup '{}'.",
                                            crate::logging::redact_path(&candidate_backup)
                                        );
                                        parsed_backup
                                    })
                                    .map_err(|rename_err| {
                                        format!(
                                            "Failed to promote newest valid staged backup '{}' to '{}': {}",
                                            candidate_backup.display(),
                                            path.display(),
                                            rename_err
                                        )
                                    });
                            }
                            Err(parse_err) => {
                                crate::logging::warn!(
                                    "curation",
                                    "Skipping invalid/corrupt staged backup '{}' during auto-recovery: {}",
                                    crate::logging::redact_path(&candidate_backup),
                                    crate::logging::redact_text(&parse_err)
                                );
                            }
                        }
                    }
                }
            }

            Ok(HashMap::new())
        }
    }
}

fn staged_backup_destination(store_dir: &Path, path: &Path) -> Option<PathBuf> {
    let file_name = path.file_name()?.to_str()?;
    let (destination_stem, backup_suffix) = [".lightframe-backup-", ".lightframe-replace-backup-"]
        .into_iter()
        .find_map(|marker| file_name.split_once(marker))?;
    let version = backup_suffix.strip_suffix(".json")?;
    let parts: Vec<&str> = version.split('-').collect();
    if !(2..=3).contains(&parts.len())
        || parts
            .iter()
            .any(|part| part.is_empty() || !part.bytes().all(|byte| byte.is_ascii_digit()))
    {
        return None;
    }
    if destination_stem != "pending"
        && (destination_stem.len() != 2 || u8::from_str_radix(destination_stem, 16).is_err())
    {
        return None;
    }
    Some(store_dir.join(format!("{destination_stem}.json")))
}

fn recovered_backup_stores() -> &'static Mutex<HashSet<PathBuf>> {
    static RECOVERED: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
    RECOVERED.get_or_init(|| Mutex::new(HashSet::new()))
}

fn recover_staged_backups(config_dir: &Path) -> Result<(), String> {
    let store_dir = store_directory(config_dir);
    let store_key = std::path::absolute(&store_dir).unwrap_or_else(|_| store_dir.clone());
    if recovered_backup_stores()
        .lock()
        .unwrap_or_else(|error| error.into_inner())
        .contains(&store_key)
        && !journal_path(config_dir).exists()
    {
        return Ok(());
    }
    let mut backups_by_destination = HashMap::<PathBuf, Vec<PathBuf>>::new();
    for entry in fs::read_dir(&store_dir)
        .map_err(|error| format!("Failed to inspect curation backups: {error}"))?
    {
        let backup_path = entry
            .map_err(|error| format!("Failed to inspect curation backup entry: {error}"))?
            .path();
        if let Some(destination) = staged_backup_destination(&store_dir, &backup_path) {
            backups_by_destination.entry(destination).or_default().push(backup_path);
        }
    }

    let mut all_destinations_valid_or_restored = true;

    for (destination, mut backups) in backups_by_destination {
        let destination_valid =
            destination.exists() && validate_staged_file(&destination, &destination).is_ok();
        let mut restored_successfully = destination_valid;

        if !destination_valid {
            backups.sort_by_key(|path| parse_backup_sort_key(path));
            while let Some(backup_path) = backups.pop() {
                if validate_staged_file(&destination, &backup_path).is_err() {
                    let quarantine_path = build_unique_sibling_path(&backup_path, "corrupt-backup")
                        .unwrap_or_else(|_| backup_path.with_extension("corrupt"));
                    let _ = fs::rename(&backup_path, &quarantine_path);
                    crate::logging::warn!(
                        "curation",
                        "Quarantined invalid staged backup '{}'.",
                        crate::logging::redact_path(&backup_path)
                    );
                    continue;
                }

                if destination.exists() {
                    let quarantine_path = build_unique_sibling_path(&destination, "corrupt")?;
                    let _ = fs::rename(&destination, &quarantine_path);
                }

                fs::rename(&backup_path, &destination).map_err(|error| {
                    format!(
                        "Failed to restore staged curation backup '{}' to '{}': {}",
                        backup_path.display(),
                        destination.display(),
                        error
                    )
                })?;

                crate::logging::info!(
                    "curation",
                    "Restored staged curation backup '{}' to '{}'.",
                    crate::logging::redact_path(&backup_path),
                    crate::logging::redact_path(&destination)
                );
                restored_successfully = true;
                break;
            }
        }

        if restored_successfully {
            for remaining_backup in backups {
                let _ = fs::remove_file(&remaining_backup);
            }
        } else {
            all_destinations_valid_or_restored = false;
        }
    }

    if all_destinations_valid_or_restored {
        recovered_backup_stores()
            .lock()
            .unwrap_or_else(|error| error.into_inner())
            .insert(store_key);
    }
    Ok(())
}

fn read_legacy_metadata(path: &Path) -> HashMap<String, ImageCuration> {
    match read_metadata_file(path) {
        Ok(metadata) => metadata,
        Err(error) => {
            crate::logging::warn!(
                "curation",
                "{}. Falling back to empty state.",
                crate::logging::redact_text(&error)
            );
            HashMap::new()
        }
    }
}

fn write_metadata_file(
    path: &Path,
    metadata: &HashMap<String, ImageCuration>,
) -> Result<(), String> {
    let content = serde_json::to_string(metadata)
        .map_err(|error| format!("Failed to serialize curation metadata: {error}"))?;
    write_text_file_atomically(path, &content, "curation metadata")
}

fn group_metadata_by_shard(
    metadata: HashMap<String, ImageCuration>,
) -> HashMap<u8, HashMap<String, ImageCuration>> {
    let mut grouped = HashMap::<u8, HashMap<String, ImageCuration>>::new();
    for (path, entry) in metadata {
        grouped.entry(shard_id(&path)).or_default().insert(path, entry);
    }
    grouped
}

fn next_legacy_backup_path(legacy_path: &Path) -> Result<PathBuf, String> {
    let preferred = legacy_path.with_file_name("curation.v1.migrated.json");
    if !preferred.exists() {
        return Ok(preferred);
    }
    build_unique_sibling_path(&preferred, "backup")
}

fn migrate_legacy_store(config_dir: &Path) -> Result<(), String> {
    let legacy_path = config_dir.join(LEGACY_FILE_NAME);
    if !legacy_path.exists() {
        return Ok(());
    }

    fs::create_dir_all(store_directory(config_dir))
        .map_err(|error| format!("Failed to create curation store: {error}"))?;
    for (id, legacy_entries) in group_metadata_by_shard(read_legacy_metadata(&legacy_path)) {
        let path = shard_path(config_dir, id);
        let mut shard = legacy_entries;
        // Existing shard values may come from a newer store restored alongside a legacy backup.
        // Prefer them so migration can never overwrite a more recent edit.
        shard.extend(read_shard_metadata_file(&path)?);
        write_metadata_file(&path, &shard)?;
    }

    let backup_path = next_legacy_backup_path(&legacy_path)?;
    fs::rename(&legacy_path, &backup_path).map_err(|error| {
        format!(
            "Failed to archive migrated curation metadata '{}' to '{}': {}",
            legacy_path.display(),
            backup_path.display(),
            error
        )
    })
}

fn normalize_updates(updates: Vec<ImageCurationUpdate>) -> Vec<ImageCurationUpdate> {
    updates
        .into_iter()
        .filter_map(|mut update| {
            update.file_path = update.file_path.trim().to_string();
            (!update.file_path.is_empty()).then_some(update)
        })
        .collect()
}

fn apply_update(
    metadata: &mut HashMap<String, ImageCuration>,
    update: &ImageCurationUpdate,
    updated_at: u64,
) {
    let rating = update.rating.clamp(0, 5) as u8;
    if !update.favorite && rating == 0 {
        metadata.remove(&update.file_path);
        return;
    }
    metadata.insert(
        update.file_path.clone(),
        ImageCuration {
            path: update.file_path.clone(),
            favorite: update.favorite,
            rating,
            updated_at,
        },
    );
}

fn apply_updates(config_dir: &Path, journal: &CurationJournal) -> Result<(), String> {
    let mut grouped = HashMap::<u8, Vec<&ImageCurationUpdate>>::new();
    for update in &journal.updates {
        grouped.entry(shard_id(&update.file_path)).or_default().push(update);
    }
    #[cfg(windows)]
    let (exact_update_paths, prune_alias_keys) = {
        let exact: HashSet<&str> =
            journal.updates.iter().map(|update| update.file_path.as_str()).collect();
        let prune: HashSet<&str> = journal.prune_alias_keys.iter().map(String::as_str).collect();
        (exact, prune)
    };

    for (id, updates) in grouped {
        let path = shard_path(config_dir, id);
        let mut shard = read_shard_metadata_file(&path)?;
        #[cfg(windows)]
        if !prune_alias_keys.is_empty() {
            shard.retain(|key, _| {
                exact_update_paths.contains(key.as_str())
                    || !prune_alias_keys.contains(normalize_lookup_path(key).as_str())
            });
        }
        for update in updates {
            apply_update(&mut shard, update, journal.updated_at);
        }

        if shard.is_empty() {
            if path.exists() {
                fs::remove_file(&path).map_err(|error| {
                    format!("Failed to remove empty curation shard '{}': {}", path.display(), error)
                })?;
            }
        } else {
            write_metadata_file(&path, &shard)?;
        }
        #[cfg(windows)]
        update_alias_shard_from_metadata(config_dir, id, &shard);
    }
    Ok(())
}

fn quarantine_corrupt_journal(path: &Path, reason: &str) -> Result<(), String> {
    let quarantine_path = build_unique_sibling_path(path, "corrupt")?;
    fs::rename(path, &quarantine_path).map_err(|quarantine_error| {
        format!(
            "{reason}. Failed to quarantine the invalid journal as '{}': {quarantine_error}",
            quarantine_path.display()
        )
    })?;
    crate::logging::warn!(
        "curation",
        "{}. Quarantined the invalid journal as '{}'.",
        crate::logging::redact_text(reason),
        crate::logging::redact_path(&quarantine_path)
    );
    Ok(())
}

fn recover_pending_journal(config_dir: &Path) -> Result<(), String> {
    let path = journal_path(config_dir);
    if !path.exists() {
        return Ok(());
    }
    let content = match fs::read_to_string(&path) {
        Ok(content) => content,
        Err(error) if error.kind() == std::io::ErrorKind::InvalidData => {
            return quarantine_corrupt_journal(
                &path,
                &format!("Failed to read pending curation journal: {error}"),
            );
        }
        Err(error) => {
            return Err(format!("Failed to read pending curation journal: {error}"));
        }
    };
    let journal: CurationJournal = match serde_json::from_str(&content) {
        Ok(journal) => journal,
        Err(error) => {
            return quarantine_corrupt_journal(
                &path,
                &format!("Failed to parse pending curation journal: {error}"),
            );
        }
    };
    apply_updates(config_dir, &journal)?;
    fs::remove_file(&path)
        .map_err(|error| format!("Failed to clear recovered curation journal: {error}"))
}

fn prepare_store(config_dir: &Path) -> Result<(), String> {
    fs::create_dir_all(config_dir)
        .map_err(|error| format!("Failed to create curation config directory: {error}"))?;
    fs::create_dir_all(store_directory(config_dir))
        .map_err(|error| format!("Failed to create curation store: {error}"))?;
    recover_staged_backups(config_dir)?;
    migrate_legacy_store(config_dir)?;
    recover_pending_journal(config_dir)
}

#[cfg(test)]
pub(crate) fn read_curation_metadata(
    config_dir: &Path,
) -> Result<HashMap<String, ImageCuration>, String> {
    let _store_lock = acquire_store_lock(config_dir)?;
    read_curation_metadata_locked(config_dir)
}

/// Read only the shards addressed by the active folder or startup file list. Stored paths are
/// normalized only for matching; the original spelling remains the persisted key for legacy data.
pub(crate) fn read_curation_metadata_for_paths(
    config_dir: &Path,
    file_paths: &[String],
) -> Result<HashMap<String, ImageCuration>, String> {
    let _store_lock = acquire_store_lock(config_dir)?;
    prepare_store(config_dir)?;
    #[cfg(not(windows))]
    let requested = file_paths
        .iter()
        .map(|path| path.trim())
        .filter(|path| !path.is_empty())
        .map(normalize_lookup_path)
        .collect::<HashSet<_>>();
    #[cfg(not(windows))]
    let shard_ids = file_paths.iter().map(|path| shard_id(path.trim())).collect::<HashSet<_>>();
    #[cfg(windows)]
    let shard_ids = alias_candidate_shards(config_dir, file_paths);
    #[cfg(windows)]
    let requested_aliases: HashSet<_> =
        file_paths.iter().map(|path| normalize_lookup_path(path)).collect();
    let mut metadata = HashMap::new();
    for id in shard_ids {
        let path = shard_path(config_dir, id);
        match read_shard_metadata_file(&path) {
            Ok(shard) => {
                #[cfg(not(windows))]
                metadata.extend(
                    shard.into_iter().filter(|(_, value)| {
                        requested.contains(&normalize_lookup_path(&value.path))
                    }),
                );
                #[cfg(windows)]
                metadata.extend(shard.into_iter().filter(|(_, entry)| {
                    requested_aliases.contains(&normalize_lookup_path(&entry.path))
                }));
            }
            Err(error) => {
                crate::logging::warn!(
                    "curation",
                    "{}. Skipping this shard while loading healthy curation data.",
                    crate::logging::redact_text(&error)
                );
            }
        }
    }
    #[cfg(windows)]
    {
        Ok(resolve_windows_curation_aliases(metadata, file_paths))
    }
    #[cfg(not(windows))]
    {
        Ok(metadata)
    }
}

#[cfg(windows)]
fn resolve_windows_curation_aliases(
    metadata: HashMap<String, ImageCuration>,
    requested: &[String],
) -> HashMap<String, ImageCuration> {
    let exact: HashSet<_> = requested.iter().collect();
    let targets = unique_alias_targets(requested);
    let mut resolved = HashMap::<String, (bool, ImageCuration)>::new();
    for entry in metadata.into_values() {
        let is_exact = exact.contains(&entry.path);
        let target = if is_exact {
            Some(&entry.path)
        } else {
            targets.get(&normalize_lookup_path(&entry.path)).and_then(Option::as_ref)
        };
        let Some(target) = target else { continue };
        let replace = resolved.get(target).is_none_or(|(previous_exact, previous)| {
            (is_exact && !previous_exact)
                || (is_exact == *previous_exact
                    && (entry.updated_at, &entry.path) > (previous.updated_at, &previous.path))
        });
        if replace {
            resolved.insert(target.clone(), (is_exact, entry));
        }
    }
    resolved
        .into_iter()
        .map(|(path, (_, mut entry))| {
            entry.path = path.clone();
            (path, entry)
        })
        .collect()
}

#[cfg(windows)]
fn remove_historical_alias_updates(
    config_dir: &Path,
    updates: Vec<ImageCurationUpdate>,
) -> (Vec<ImageCurationUpdate>, Vec<String>) {
    let paths: Vec<_> = updates.iter().map(|update| update.file_path.clone()).collect();
    let exact: HashSet<_> = paths.iter().collect();
    let targets = unique_alias_targets(&paths);
    let target_shards: HashSet<u8> = paths.iter().map(|path| shard_id(path)).collect();
    let mut clears = Vec::new();
    for id in alias_candidate_shards(config_dir, &paths) {
        if target_shards.contains(&id) {
            continue;
        }
        if let Ok(metadata) = read_shard_metadata_file(&shard_path(config_dir, id)) {
            for entry in metadata.into_values() {
                if !exact.contains(&entry.path)
                    && targets.get(&normalize_lookup_path(&entry.path)).is_some_and(Option::is_some)
                {
                    clears.push(ImageCurationUpdate {
                        file_path: entry.path,
                        favorite: false,
                        rating: 0,
                    });
                }
            }
        }
    }
    let prune_alias_keys =
        targets.into_iter().filter_map(|(normalized, target)| target.map(|_| normalized)).collect();
    clears.extend(updates);
    (clears, prune_alias_keys)
}

fn normalize_lookup_path(path: &str) -> String {
    #[cfg(windows)]
    {
        let path = path.trim().replace('\\', "/").to_lowercase();
        if let Some(unc) = path.strip_prefix("//?/unc/") {
            format!("//{unc}")
        } else {
            path.strip_prefix("//?/").unwrap_or(&path).to_owned()
        }
    }
    #[cfg(not(windows))]
    {
        path.trim().to_owned()
    }
}

#[cfg(test)]
fn read_curation_metadata_locked(
    config_dir: &Path,
) -> Result<HashMap<String, ImageCuration>, String> {
    prepare_store(config_dir)?;
    let mut metadata = HashMap::new();
    for entry in fs::read_dir(store_directory(config_dir))
        .map_err(|error| format!("Failed to read curation store: {error}"))?
    {
        let path = entry
            .map_err(|error| format!("Failed to inspect curation store entry: {error}"))?
            .path();
        if parse_shard_id(&path).is_some() {
            match read_shard_metadata_file(&path) {
                Ok(shard) => metadata.extend(shard),
                Err(error) => {
                    crate::logging::warn!(
                        "curation",
                        "{}. Skipping this shard while loading healthy curation data.",
                        crate::logging::redact_text(&error)
                    );
                }
            }
        }
    }
    Ok(metadata)
}

pub(crate) fn write_curation_updates(
    config_dir: &Path,
    updates: Vec<ImageCurationUpdate>,
    updated_at: u64,
) -> Result<(), String> {
    let updates = normalize_updates(updates);
    if updates.is_empty() {
        return Ok(());
    }

    let _store_lock = acquire_store_lock(config_dir)?;
    prepare_store(config_dir)?;
    #[cfg(windows)]
    let (updates, prune_alias_keys) = remove_historical_alias_updates(config_dir, updates);
    #[cfg(not(windows))]
    let prune_alias_keys = Vec::new();
    let journal = CurationJournal { updated_at, updates, prune_alias_keys };
    let journal_content = serde_json::to_string(&journal)
        .map_err(|error| format!("Failed to serialize curation journal: {error}"))?;
    let path = journal_path(config_dir);
    write_text_file_atomically(&path, &journal_content, "curation journal")?;
    apply_updates(config_dir, &journal)?;
    fs::remove_file(&path).map_err(|error| format!("Failed to clear curation journal: {error}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;
    use tempfile::tempdir;

    fn update(path: &str, favorite: bool, rating: i32) -> ImageCurationUpdate {
        ImageCurationUpdate { file_path: path.to_string(), favorite, rating }
    }

    #[cfg(windows)]
    fn seed_historical_records(config: &Path, records: &[(&str, u8, u64)]) {
        prepare_store(config).unwrap();
        let mut shards = HashMap::<u8, HashMap<String, ImageCuration>>::new();
        for (path, rating, updated_at) in records {
            shards.entry(shard_id(path)).or_default().insert(
                (*path).into(),
                ImageCuration {
                    path: (*path).into(),
                    favorite: true,
                    rating: *rating,
                    updated_at: *updated_at,
                },
            );
        }
        for (id, records) in shards {
            write_metadata_file(&shard_path(config, id), &records).unwrap();
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_historical_aliases_restore_edit_and_clear_without_data_migration() {
        let dir = tempdir().unwrap();
        let canonical = r"C:\Photos\Portrait.png";
        let historical = "c:/PHOTOS/portrait.PNG";
        seed_historical_records(dir.path(), &[(historical, 4, 10)]);
        let requested = vec![canonical.to_owned()];
        let restored = read_curation_metadata_for_paths(dir.path(), &requested).unwrap();
        assert_eq!(restored.len(), 1);
        assert_eq!(restored[canonical].path, canonical);
        assert_eq!(restored[canonical].rating, 4);
        assert!(restored[canonical].favorite);

        write_curation_updates(dir.path(), vec![update(canonical, false, 2)], 20).unwrap();
        let edited = read_curation_metadata_for_paths(dir.path(), &requested).unwrap();
        assert_eq!(edited[canonical].rating, 2);
        assert!(!edited[canonical].favorite);
        assert!(!read_curation_metadata(dir.path()).unwrap().contains_key(historical));
        write_curation_updates(dir.path(), vec![update(canonical, false, 0)], 30).unwrap();
        assert!(read_curation_metadata_for_paths(dir.path(), &requested).unwrap().is_empty());
        assert!(read_curation_metadata(dir.path()).unwrap().is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn windows_write_and_clear_prune_both_same_shard_and_cross_shard_historical_aliases() {
        let dir = tempdir().unwrap();
        let canonical = r"C:\Photos\Alphabet\Portrait.png";
        let canonical_shard = shard_id(canonical);
        let canonical_norm = normalize_lookup_path(canonical);
        let letter_positions: Vec<usize> = canonical
            .char_indices()
            .filter_map(|(idx, ch)| ch.is_ascii_alphabetic().then_some(idx))
            .collect();
        let mut same_shard_alias = None;
        let mut cross_shard_alias = None;
        for mask in 1_u32..(1_u32 << letter_positions.len().min(16)) {
            let mut bytes = canonical.as_bytes().to_vec();
            for (bit, &pos) in letter_positions.iter().take(16).enumerate() {
                if (mask & (1 << bit)) != 0 {
                    bytes[pos] = if bytes[pos].is_ascii_lowercase() {
                        bytes[pos].to_ascii_uppercase()
                    } else {
                        bytes[pos].to_ascii_lowercase()
                    };
                }
            }
            let candidate = String::from_utf8(bytes).unwrap();
            assert_eq!(normalize_lookup_path(&candidate), canonical_norm);
            if candidate == canonical {
                continue;
            }
            if shard_id(&candidate) == canonical_shard && same_shard_alias.is_none() {
                same_shard_alias = Some(candidate);
            } else if shard_id(&candidate) != canonical_shard && cross_shard_alias.is_none() {
                cross_shard_alias = Some(candidate);
            }
            if same_shard_alias.is_some() && cross_shard_alias.is_some() {
                break;
            }
        }
        let same_shard_alias = same_shard_alias.expect("same-shard alias variant");
        let cross_shard_alias = cross_shard_alias.expect("cross-shard alias variant");

        seed_historical_records(
            dir.path(),
            &[(&same_shard_alias, 3, 10), (&cross_shard_alias, 5, 15)],
        );

        let requested = vec![canonical.to_owned()];
        write_curation_updates(dir.path(), vec![update(canonical, false, 2)], 20).unwrap();
        let all = read_curation_metadata(dir.path()).unwrap();
        assert_eq!(all.len(), 1);
        assert_eq!(all[canonical].rating, 2);
        assert!(!all.contains_key(&same_shard_alias));
        assert!(!all.contains_key(&cross_shard_alias));
        let scoped = read_curation_metadata_for_paths(dir.path(), &requested).unwrap();
        assert_eq!(scoped.len(), 1);
        assert_eq!(scoped[canonical].rating, 2);

        write_curation_updates(dir.path(), vec![update(canonical, false, 0)], 30).unwrap();
        assert!(read_curation_metadata(dir.path()).unwrap().is_empty());
        assert!(read_curation_metadata_for_paths(dir.path(), &requested).unwrap().is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn windows_alias_resolution_prefers_exact_and_requires_unique_authorized_target() {
        let dir = tempdir().unwrap();
        let canonical = r"C:\Photos\Portrait.png";
        let historical = "c:/PHOTOS/portrait.PNG";
        seed_historical_records(dir.path(), &[(canonical, 2, 10), (historical, 5, 20)]);
        let exact = read_curation_metadata_for_paths(dir.path(), &[canonical.into()]).unwrap();
        assert_eq!(exact.len(), 1);
        assert_eq!(exact[canonical].rating, 2);
        let ambiguous = read_curation_metadata_for_paths(
            dir.path(),
            &[r"C:\PHOTOS\PORTRAIT.PNG".into(), "c:/photos/Portrait.png".into()],
        )
        .unwrap();
        assert!(ambiguous.is_empty());
        let unrelated =
            read_curation_metadata_for_paths(dir.path(), &[r"C:\Photos\Another.png".into()])
                .unwrap();
        assert!(unrelated.is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn windows_alias_shard_index_reuses_unchanged_shards_and_refreshes_only_changed_data() {
        let dir = tempdir().unwrap();
        let historical = "c:/PHOTOS/portrait.PNG";
        seed_historical_records(dir.path(), &[(historical, 4, 10)]);
        let mut index = AliasShardIndex::new();
        assert_eq!(refresh_changed_alias_shards(dir.path(), &mut index).unwrap(), 1);
        assert_eq!(refresh_changed_alias_shards(dir.path(), &mut index).unwrap(), 0);
        assert!(index.filters[shard_id(historical) as usize]
            .may_contain(alias_positions(r"C:\Photos\Portrait.png")));
        fs::remove_file(shard_path(dir.path(), shard_id(historical))).unwrap();
        assert_eq!(refresh_changed_alias_shards(dir.path(), &mut index).unwrap(), 1);
        assert!(!index.filters[shard_id(historical) as usize]
            .may_contain(alias_positions(r"C:\Photos\Portrait.png")));
        assert!(
            index.filters.iter().map(|filter| filter.bits.len() * size_of::<u64>()).sum::<usize>()
                <= 2 * 1024 * 1024
        );
    }

    #[cfg(windows)]
    #[test]
    fn windows_alias_index_retries_after_transient_shard_and_directory_read_errors() {
        use std::os::windows::fs::OpenOptionsExt;

        let dir = tempdir().unwrap();
        let canonical = r"C:\Photos\Transient.png";
        let historical = "c:/PHOTOS/transient.PNG";
        let historical_shard = shard_id(historical);
        seed_historical_records(dir.path(), &[(historical, 5, 10)]);

        // Transient directory scan failure must NOT initialize or poison the index.
        let mut index = AliasShardIndex::new();
        INJECT_ALIAS_SCAN_FAILURE.with(|cell| cell.set(true));
        assert!(refresh_changed_alias_shards(dir.path(), &mut index).is_err());
        assert!(!index.initialized);
        let during_scan_err =
            read_curation_metadata_for_paths(dir.path(), &[canonical.to_owned()]).unwrap();
        INJECT_ALIAS_SCAN_FAILURE.with(|cell| cell.set(false));
        assert!(during_scan_err.is_empty());

        // Immediately after directory scan recovers, refresh and alias lookup must succeed.
        assert_eq!(refresh_changed_alias_shards(dir.path(), &mut index).unwrap(), 1);
        assert!(index.initialized);
        assert!(index.filters[historical_shard as usize].may_contain(alias_positions(canonical)));
        let after_scan_recovery =
            read_curation_metadata_for_paths(dir.path(), &[canonical.to_owned()]).unwrap();
        assert_eq!(after_scan_recovery.len(), 1);
        assert_eq!(after_scan_recovery[canonical].rating, 5);

        // Now force a real Windows sharing violation on the shard file while keeping
        // the file's (len, mtime) stamp completely unchanged.
        let dir2 = tempdir().unwrap();
        seed_historical_records(dir2.path(), &[(historical, 4, 20)]);
        let mut index2 = AliasShardIndex::new();
        let locked_shard = fs::OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(shard_path(dir2.path(), historical_shard))
            .unwrap();
        assert_eq!(refresh_changed_alias_shards(dir2.path(), &mut index2).unwrap(), 0);
        assert!(index2.dirty[historical_shard as usize]);
        assert!(index2.stamps[historical_shard as usize].is_none());
        let during_lock =
            read_curation_metadata_for_paths(dir2.path(), &[canonical.to_owned()]).unwrap();
        assert!(during_lock.is_empty());
        drop(locked_shard);

        // The shard file did not change on disk, yet the transient read error must not
        // have poisoned the Bloom filter cache: the next refresh/read must retry and succeed.
        assert_eq!(refresh_changed_alias_shards(dir2.path(), &mut index2).unwrap(), 1);
        assert!(!index2.dirty[historical_shard as usize]);
        assert!(index2.stamps[historical_shard as usize].is_some());
        assert!(index2.filters[historical_shard as usize].may_contain(alias_positions(canonical)));
        let after_unlock =
            read_curation_metadata_for_paths(dir2.path(), &[canonical.to_owned()]).unwrap();
        assert_eq!(after_unlock.len(), 1);
        assert_eq!(after_unlock[canonical].rating, 4);
    }

    #[cfg(windows)]
    #[test]
    fn windows_alias_index_updates_shard_presence_accurately_on_write_and_clear() {
        let dir = tempdir().unwrap();
        let photo = r"C:\Photos\Updated.png";
        let alias = "c:/photos/UPDATED.PNG";
        let photo_shard = shard_id(photo);

        // Initialize an isolated index on an empty store so parallel tests cannot evict it.
        prepare_store(dir.path()).unwrap();
        let mut index = AliasShardIndex::new();
        assert_eq!(refresh_changed_alias_shards(dir.path(), &mut index).unwrap(), 0);
        assert!(!index.filters[photo_shard as usize].may_contain(alias_positions(alias)));

        // Write persists the shard; updating the index in-place keeps stamp synced (0 rescans).
        write_curation_updates(dir.path(), vec![update(photo, true, 3)], 100).unwrap();
        let written_shard = read_shard_metadata_file(&shard_path(dir.path(), photo_shard)).unwrap();
        index.update_shard_from_metadata(dir.path(), photo_shard, &written_shard);
        assert!(index.filters[photo_shard as usize].may_contain(alias_positions(alias)));
        assert!(!index.dirty[photo_shard as usize]);
        assert_eq!(refresh_changed_alias_shards(dir.path(), &mut index).unwrap(), 0);

        let loaded = read_curation_metadata_for_paths(dir.path(), &[alias.to_owned()]).unwrap();
        assert_eq!(loaded.len(), 1);
        assert_eq!(loaded[alias].rating, 3);

        // Clearing removes the shard and clears cached presence accurately (0 rescans).
        write_curation_updates(dir.path(), vec![update(photo, false, 0)], 200).unwrap();
        index.update_shard_from_metadata(dir.path(), photo_shard, &HashMap::new());
        assert!(!index.filters[photo_shard as usize].may_contain(alias_positions(alias)));
        assert!(index.stamps[photo_shard as usize].is_none());
        assert_eq!(refresh_changed_alias_shards(dir.path(), &mut index).unwrap(), 0);
        assert!(read_curation_metadata_for_paths(dir.path(), &[alias.to_owned()])
            .unwrap()
            .is_empty());
    }

    #[test]
    fn applies_updates_and_removes_default_entries() {
        let dir = tempdir().unwrap();
        write_curation_updates(dir.path(), vec![update("C:/images/photo.jpg", true, 9)], 42)
            .unwrap();
        let metadata = read_curation_metadata(dir.path()).unwrap();
        assert_eq!(metadata["C:/images/photo.jpg"].rating, 5);
        assert_eq!(metadata["C:/images/photo.jpg"].updated_at, 42);

        write_curation_updates(dir.path(), vec![update("C:/images/photo.jpg", false, 0)], 44)
            .unwrap();
        assert!(read_curation_metadata(dir.path()).unwrap().is_empty());
    }

    #[test]
    fn migrates_legacy_json_without_data_loss() {
        let dir = tempdir().unwrap();
        let legacy_path = dir.path().join(LEGACY_FILE_NAME);
        fs::write(
            &legacy_path,
            r#"{"C:/images/one.jpg":{"path":"","favorite":true,"rating":7,"updated_at":1},"C:/images/empty.jpg":{"path":"C:/images/empty.jpg","favorite":false,"rating":0,"updated_at":2}}"#,
        )
        .unwrap();

        let metadata = read_curation_metadata(dir.path()).unwrap();

        assert_eq!(metadata.len(), 1);
        assert_eq!(metadata["C:/images/one.jpg"].rating, 5);
        assert!(!legacy_path.exists());
        assert!(dir.path().join("curation.v1.migrated.json").exists());
        assert!(shard_path(dir.path(), shard_id("C:/images/one.jpg")).exists());
    }

    #[test]
    fn recovers_an_interrupted_multi_shard_batch_from_the_journal() {
        let dir = tempdir().unwrap();
        prepare_store(dir.path()).unwrap();
        let updates = (0..100)
            .map(|index| update(&format!("C:/images/{index}.jpg"), true, index % 6))
            .collect();
        let journal = CurationJournal { updated_at: 88, updates, prune_alias_keys: Vec::new() };
        let content = serde_json::to_string(&journal).unwrap();
        write_curation_updates(dir.path(), journal.updates.iter().take(50).cloned().collect(), 77)
            .unwrap();
        write_text_file_atomically(&journal_path(dir.path()), &content, "test journal").unwrap();

        let metadata = read_curation_metadata(dir.path()).unwrap();

        assert_eq!(metadata.len(), 100);
        assert!(metadata.values().all(|entry| entry.updated_at == 88));
        assert!(!journal_path(dir.path()).exists());
    }

    #[test]
    fn restores_a_staged_shard_backup_before_replaying_the_journal() {
        let dir = tempdir().unwrap();
        let updated_path = "C:/images/updated.jpg";
        let shard = shard_id(updated_path);
        let unrelated_path = (0..10_000)
            .map(|index| format!("C:/images/unrelated-{index}.jpg"))
            .find(|path| shard_id(path) == shard && path != updated_path)
            .unwrap();
        let backup_path = store_directory(dir.path())
            .join(format!("{shard:02x}.lightframe-replace-backup-123456789-0.json"));
        write_curation_updates(
            dir.path(),
            vec![update(updated_path, true, 2), update(&unrelated_path, true, 4)],
            1,
        )
        .unwrap();
        fs::rename(shard_path(dir.path(), shard), &backup_path).unwrap();
        let journal = CurationJournal {
            updated_at: 2,
            updates: vec![update(updated_path, true, 5)],
            prune_alias_keys: Vec::new(),
        };
        fs::write(journal_path(dir.path()), serde_json::to_string(&journal).unwrap()).unwrap();

        let metadata = read_curation_metadata(dir.path()).unwrap();

        assert_eq!(metadata.len(), 2);
        assert_eq!(metadata[&unrelated_path].rating, 4);
        assert_eq!(metadata[updated_path].rating, 5);
        assert!(!backup_path.exists());
        assert!(!journal_path(dir.path()).exists());
    }

    #[test]
    fn never_restores_a_staged_backup_over_a_live_shard() {
        let dir = tempdir().unwrap();
        let live_path = "C:/images/live.jpg";
        let shard = shard_id(live_path);
        fs::create_dir_all(store_directory(dir.path())).unwrap();
        let live_entry =
            ImageCuration { path: live_path.to_string(), favorite: true, rating: 5, updated_at: 2 };
        fs::write(
            shard_path(dir.path(), shard),
            serde_json::to_string(&HashMap::from([(live_path.to_string(), live_entry)])).unwrap(),
        )
        .unwrap();
        let backup_path = store_directory(dir.path())
            .join(format!("{shard:02x}.lightframe-backup-123456789-0.json"));
        let stale_path = "C:/images/stale.jpg";
        let stale_entry = ImageCuration {
            path: stale_path.to_string(),
            favorite: true,
            rating: 1,
            updated_at: 1,
        };
        fs::write(
            &backup_path,
            serde_json::to_string(&HashMap::from([(stale_path.to_string(), stale_entry)])).unwrap(),
        )
        .unwrap();

        let metadata = read_curation_metadata(dir.path()).unwrap();

        assert_eq!(metadata.len(), 1);
        assert_eq!(metadata[live_path].rating, 5);
        assert!(!backup_path.exists());
    }

    #[test]
    fn malformed_shard_is_quarantined_without_hiding_healthy_shards() {
        let dir = tempdir().unwrap();
        let damaged_path = "C:/images/damaged.jpg";
        let damaged_shard = shard_id(damaged_path);
        let healthy_path = (0..1_000)
            .map(|index| format!("C:/images/healthy-{index}.jpg"))
            .find(|path| shard_id(path) != damaged_shard)
            .unwrap();
        write_curation_updates(
            dir.path(),
            vec![update(damaged_path, true, 5), update(&healthy_path, true, 4)],
            1,
        )
        .unwrap();
        fs::write(shard_path(dir.path(), damaged_shard), "{not-json").unwrap();

        let metadata = read_curation_metadata(dir.path()).unwrap();

        assert_eq!(metadata.len(), 1);
        assert_eq!(metadata[&healthy_path].rating, 4);
        assert!(!metadata.contains_key(damaged_path));
        assert!(fs::read_dir(store_directory(dir.path())).unwrap().filter_map(Result::ok).any(
            |entry| entry
                .file_name()
                .to_string_lossy()
                .starts_with(&format!("{damaged_shard:02x}.corrupt-"))
        ));
    }

    #[test]
    fn read_curation_metadata_auto_recovers_staged_replace_backups() {
        let dir = tempdir().unwrap();
        let path = "C:/photos/cat.jpg";
        let target_shard = shard_id(path);
        let shard_file = shard_path(dir.path(), target_shard);
        fs::create_dir_all(store_directory(dir.path())).unwrap();

        let backup_path = store_directory(dir.path()).join(format!(
            "{target_shard:02x}.lightframe-replace-backup-1700000000000000000-0.json"
        ));
        let mut map = HashMap::new();
        map.insert(
            path.to_string(),
            ImageCuration { path: path.to_string(), favorite: true, rating: 5, updated_at: 100 },
        );
        fs::write(&backup_path, serde_json::to_string(&map).unwrap()).unwrap();
        fs::write(&shard_file, "{corrupt-json-truncated").unwrap();

        let metadata = read_curation_metadata(dir.path()).unwrap();
        assert_eq!(metadata.get(path).map(|c| c.rating), Some(5));
        assert!(shard_file.exists());
    }

    #[test]
    fn store_lock_rejects_a_second_independent_holder() {
        let dir = tempdir().unwrap();
        let held_lock = acquire_store_lock(dir.path()).unwrap();
        let lock_path = store_directory(dir.path()).join(LOCK_FILE_NAME);
        let second_lock = fs::OpenOptions::new().read(true).write(true).open(lock_path).unwrap();

        assert!(matches!(second_lock.try_lock(), Err(std::fs::TryLockError::WouldBlock)));
        drop(held_lock);

        second_lock.try_lock().unwrap();
    }

    #[test]
    fn single_edit_reads_and_rewrites_only_its_shard() {
        let dir = tempdir().unwrap();
        let paths: Vec<String> =
            (0..10_000).map(|index| format!("C:/library/{index}.jpg")).collect();
        let updates = paths.iter().map(|path| update(path, true, 3)).collect();
        write_curation_updates(dir.path(), updates, 1).unwrap();
        let target = &paths[4_321];
        let target_shard = shard_id(target);
        let untouched: HashMap<u8, Vec<u8>> = fs::read_dir(store_directory(dir.path()))
            .unwrap()
            .filter_map(Result::ok)
            .filter_map(|entry| {
                let id = parse_shard_id(&entry.path())?;
                (id != target_shard).then(|| (id, fs::read(entry.path()).unwrap()))
            })
            .collect();

        write_curation_updates(dir.path(), vec![update(target, false, 1)], 2).unwrap();

        for (id, bytes) in untouched {
            assert_eq!(fs::read(shard_path(dir.path(), id)).unwrap(), bytes);
        }
        assert_eq!(read_curation_metadata(dir.path()).unwrap()[target].updated_at, 2);
    }

    #[test]
    fn folder_scoped_reads_return_only_requested_records_at_library_scale() {
        for count in [10_000, 100_000] {
            let dir = tempdir().unwrap();
            prepare_store(dir.path()).unwrap();
            let mut grouped = HashMap::<u8, HashMap<String, ImageCuration>>::new();
            for index in 0..count {
                let path = format!("C:/library/unrelated/{index}.jpg");
                grouped.entry(shard_id(&path)).or_default().insert(
                    path.clone(),
                    ImageCuration { path, favorite: true, rating: 3, updated_at: 1 },
                );
            }
            let requested =
                ["C:/library/active/one.jpg".to_string(), "C:/library/active/two.jpg".to_string()];
            for path in &requested {
                grouped.entry(shard_id(path)).or_default().insert(
                    path.clone(),
                    ImageCuration { path: path.clone(), favorite: true, rating: 5, updated_at: 2 },
                );
            }
            for (id, shard) in grouped {
                write_metadata_file(&shard_path(dir.path(), id), &shard).unwrap();
            }

            let metadata = read_curation_metadata_for_paths(dir.path(), &requested).unwrap();
            assert_eq!(metadata.len(), requested.len());
            assert!(metadata.keys().all(|path| path.starts_with("C:/library/active/")));
        }
    }

    #[test]
    #[ignore = "manual scalability benchmark"]
    fn benchmark_curation_shards_at_10k_and_100k_entries() {
        for count in [10_000, 100_000] {
            let dir = tempdir().unwrap();
            let updates: Vec<_> = (0..count)
                .map(|index| update(&format!("C:/library/{index}.jpg"), true, 3))
                .collect();
            let seed_started = Instant::now();
            write_curation_updates(dir.path(), updates, 1).unwrap();
            let seed_elapsed = seed_started.elapsed();
            let edit_started = Instant::now();
            write_curation_updates(
                dir.path(),
                vec![update(&format!("C:/library/{}.jpg", count / 2), true, 5)],
                2,
            )
            .unwrap();
            println!(
                "curation benchmark: {count} entries, seed={:?}, single_edit={:?}",
                seed_elapsed,
                edit_started.elapsed()
            );
        }
    }

    #[test]
    fn read_curation_metadata_recovers_from_valid_older_backup_when_newest_is_malformed() {
        let dir = tempdir().unwrap();
        let path = "C:/photos/dog.jpg";
        let target_shard = shard_id(path);
        let shard_file = shard_path(dir.path(), target_shard);
        fs::create_dir_all(store_directory(dir.path())).unwrap();

        let newer_corrupt_backup = store_directory(dir.path()).join(format!(
            "{target_shard:02x}.lightframe-replace-backup-1700000000000000002-0.json"
        ));
        let older_valid_backup = store_directory(dir.path()).join(format!(
            "{target_shard:02x}.lightframe-replace-backup-1700000000000000001-0.json"
        ));

        fs::write(&newer_corrupt_backup, "{invalid-corrupt-json").unwrap();

        let mut valid_map = HashMap::new();
        valid_map.insert(
            path.to_string(),
            ImageCuration { path: path.to_string(), favorite: true, rating: 4, updated_at: 50 },
        );
        fs::write(&older_valid_backup, serde_json::to_string(&valid_map).unwrap()).unwrap();
        fs::write(&shard_file, "{corrupt-destination-shard").unwrap();

        let metadata = read_curation_metadata(dir.path()).unwrap();
        assert_eq!(metadata.get(path).map(|c| c.rating), Some(4));
        assert!(shard_file.exists());
    }

    #[test]
    fn read_shard_metadata_file_propagates_rename_failure_and_preserves_newest_backup() {
        let dir = tempdir().unwrap();
        let path = "C:/photos/cat.jpg";
        let target_shard = shard_id(path);
        let shard_file = shard_path(dir.path(), target_shard);
        fs::create_dir_all(store_directory(dir.path())).unwrap();

        let older_valid_backup = store_directory(dir.path()).join(format!(
            "{target_shard:02x}.lightframe-replace-backup-1700000000000000001-0.json"
        ));
        let newer_valid_backup = store_directory(dir.path()).join(format!(
            "{target_shard:02x}.lightframe-replace-backup-1700000000000000002-0.json"
        ));

        let mut older_map = HashMap::new();
        older_map.insert(
            path.to_string(),
            ImageCuration { path: path.to_string(), favorite: false, rating: 2, updated_at: 10 },
        );
        fs::write(&older_valid_backup, serde_json::to_string(&older_map).unwrap()).unwrap();

        let mut newer_map = HashMap::new();
        newer_map.insert(
            path.to_string(),
            ImageCuration { path: path.to_string(), favorite: true, rating: 5, updated_at: 20 },
        );
        fs::write(&newer_valid_backup, serde_json::to_string(&newer_map).unwrap()).unwrap();

        fs::write(&shard_file, "{corrupt-shard").unwrap();

        // Inject promotion failure via test seam so fs::read_to_string(shard_file) succeeds and quarantines,
        // read_metadata_file_unquarantined(newer_valid_backup) succeeds,
        // and promotion operation is explicitly reached and fails.
        set_inject_promotion_failure(true);

        let recovery_result = read_shard_metadata_file(&shard_file);
        assert!(recovery_result.is_err());
        let err_msg = recovery_result.unwrap_err();
        assert!(
            err_msg.contains("Failed to promote newest valid staged backup"),
            "Expected promotion error message, got: {err_msg}"
        );
        assert!(newer_valid_backup.exists());
        assert!(older_valid_backup.exists());

        // Clear test seam failure injection, recreate corrupt shard file, and verify retry promotion succeeds
        set_inject_promotion_failure(false);
        fs::write(&shard_file, "{corrupt-shard-retry").unwrap();

        let recovered = read_shard_metadata_file(&shard_file).unwrap();
        assert_eq!(recovered.get(path).map(|c| c.rating), Some(5));
        assert!(!newer_valid_backup.exists());
    }

    #[test]
    fn pending_journal_staged_backup_is_restored_and_replayed() {
        let dir = tempdir().unwrap();
        fs::create_dir_all(store_directory(dir.path())).unwrap();
        let photo_path = "C:/photos/journal-recovered.jpg";
        let journal = CurationJournal {
            updated_at: 123,
            updates: vec![update(photo_path, true, 4)],
            prune_alias_keys: Vec::new(),
        };
        let backup_path = store_directory(dir.path())
            .join("pending.lightframe-replace-backup-1700000000000000000-0.json");
        fs::write(&backup_path, serde_json::to_string(&journal).unwrap()).unwrap();
        fs::write(journal_path(dir.path()), "{corrupt-journal").unwrap();

        let metadata = read_curation_metadata(dir.path()).unwrap();

        assert_eq!(metadata.len(), 1);
        assert_eq!(metadata[photo_path].rating, 4);
        assert!(metadata[photo_path].favorite);
        assert!(!journal_path(dir.path()).exists());
        assert!(!backup_path.exists());
        assert!(fs::read_dir(store_directory(dir.path()))
            .unwrap()
            .filter_map(Result::ok)
            .any(|entry| entry.file_name().to_string_lossy().starts_with("pending.corrupt-")));
    }

    #[test]
    fn corrupt_pending_journal_without_backup_is_quarantined_without_bricking_store() {
        let dir = tempdir().unwrap();
        let existing_path = "C:/photos/existing.jpg";
        let new_path = "C:/photos/new-after-quarantine.jpg";
        write_curation_updates(dir.path(), vec![update(existing_path, true, 5)], 10).unwrap();

        fs::write(journal_path(dir.path()), "{").unwrap();

        let metadata = read_curation_metadata(dir.path()).unwrap();
        assert_eq!(metadata.len(), 1);
        assert_eq!(metadata[existing_path].rating, 5);
        assert!(!journal_path(dir.path()).exists());
        assert!(fs::read_dir(store_directory(dir.path()))
            .unwrap()
            .filter_map(Result::ok)
            .any(|entry| entry.file_name().to_string_lossy().starts_with("pending.corrupt-")));

        write_curation_updates(dir.path(), vec![update(new_path, false, 3)], 20).unwrap();
        let updated = read_curation_metadata(dir.path()).unwrap();
        assert_eq!(updated.len(), 2);
        assert_eq!(updated[existing_path].rating, 5);
        assert_eq!(updated[new_path].rating, 3);
    }

    #[test]
    fn invalid_utf8_pending_journal_is_quarantined_while_directory_error_returns_err() {
        let dir = tempdir().unwrap();
        let existing_path = "C:/photos/healthy.jpg";
        write_curation_updates(dir.path(), vec![update(existing_path, true, 4)], 10).unwrap();

        fs::write(journal_path(dir.path()), [0xff, 0xfe, 0xfd]).unwrap();
        let metadata = read_curation_metadata(dir.path()).unwrap();
        assert_eq!(metadata[existing_path].rating, 4);
        assert!(fs::read_dir(store_directory(dir.path()))
            .unwrap()
            .filter_map(Result::ok)
            .any(|entry| entry.file_name().to_string_lossy().starts_with("pending.corrupt-")));

        // A directory at pending.json triggers a non-InvalidData I/O error and must NOT be quarantined.
        fs::create_dir(journal_path(dir.path())).unwrap();
        let err = read_curation_metadata(dir.path()).unwrap_err();
        assert!(err.contains("Failed to read pending curation journal"));
        assert!(journal_path(dir.path()).is_dir());
    }
}
