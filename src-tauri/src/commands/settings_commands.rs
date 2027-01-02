use super::{AppSettings, PersistedMarkedFolder};
use crate::atomic_file::{build_unique_sibling_path, write_text_file_atomically};
use crate::thumbnails;
use std::collections::HashSet;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard, OnceLock, RwLock};
use tauri::{AppHandle, Manager};

pub const MAX_PERSISTED_MARKED_FOLDERS: usize = 12;
pub const MAX_MARKED_PATHS_PER_FOLDER: usize = 5_000;
const MAX_MARKED_SELECTIONS_FILE_BYTES: u64 = 16 * 1024 * 1024;

static SETTINGS_IO_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static MARKED_SELECTIONS_IO_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static LAST_SETTINGS_QUARANTINE: OnceLock<Mutex<Option<String>>> = OnceLock::new();
static CACHED_SETTINGS: OnceLock<RwLock<Option<AppSettings>>> = OnceLock::new();
static SYNC_CURATION_TO_XMP_SIDECAR: AtomicBool = AtomicBool::new(false);
static SETTINGS_CACHE_INITIALIZED: AtomicBool = AtomicBool::new(false);

fn record_settings_quarantine(notice: String) {
    if let Ok(mut guard) = LAST_SETTINGS_QUARANTINE.get_or_init(|| Mutex::new(None)).lock() {
        *guard = Some(notice);
    }
}

pub(crate) fn last_settings_quarantine_notice() -> Option<String> {
    LAST_SETTINGS_QUARANTINE
        .get_or_init(|| Mutex::new(None))
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
}

fn config_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir =
        app.path().app_config_dir().map_err(|e| format!("Failed to get config dir: {}", e))?;
    fs::create_dir_all(&dir).map_err(|e| format!("Failed to create config dir: {}", e))?;
    Ok(dir)
}

fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(config_dir(app)?.join("settings.json"))
}

fn marked_selections_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(config_dir(app)?.join("marked-selections.json"))
}

fn lock_settings_io() -> Result<MutexGuard<'static, ()>, String> {
    SETTINGS_IO_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .map_err(|_| "Settings I/O lock poisoned".to_string())
}

fn lock_marked_selections_io() -> Result<MutexGuard<'static, ()>, String> {
    MARKED_SELECTIONS_IO_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .map_err(|_| "Marked selections I/O lock poisoned".to_string())
}

fn update_settings_cache(settings: &AppSettings) {
    SYNC_CURATION_TO_XMP_SIDECAR.store(settings.sync_curation_to_xmp_sidecar, Ordering::Release);
    if let Ok(mut guard) = CACHED_SETTINGS.get_or_init(|| RwLock::new(None)).write() {
        *guard = Some(settings.clone());
    }
    SETTINGS_CACHE_INITIALIZED.store(true, Ordering::Release);
}

fn update_cached_marked_folders(folders: &[PersistedMarkedFolder]) {
    if let Ok(mut guard) = CACHED_SETTINGS.get_or_init(|| RwLock::new(None)).write() {
        if let Some(settings) = guard.as_mut() {
            settings.persisted_marked_folders = folders.to_vec();
        }
    }
}

fn apply_runtime_settings(app: &AppHandle, settings: &AppSettings) {
    thumbnails::set_tile_source_cache_limit(
        thumbnails::calculate_tile_cache_limit_for_performance_mode(&settings.performance_mode),
    );
    app.state::<crate::media_executor::MediaExecutor>()
        .configure(crate::media_executor::capacity_for_mode(&settings.performance_mode));
}

fn normalize_folder_key(path: &str) -> String {
    let normalized = path.trim().replace('\\', "/");
    let trimmed = normalized.trim_end_matches('/');
    if trimmed.is_empty() {
        normalized.to_lowercase()
    } else {
        trimmed.to_lowercase()
    }
}

fn is_windows_style_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
        || path.starts_with("\\\\")
        || path.starts_with("//")
}

fn is_absolute_entry(entry: &str) -> bool {
    Path::new(entry).is_absolute()
        || entry.starts_with('/')
        || entry.starts_with('\\')
        || is_windows_style_path(entry)
}

fn to_relative_marked_entry(folder_path: &str, marked_path: &str) -> String {
    let folder = folder_path.trim();
    let marked = marked_path.trim();
    if folder.is_empty() || marked.is_empty() {
        return marked.to_string();
    }

    if let Ok(relative) = Path::new(marked).strip_prefix(Path::new(folder)) {
        let rel_str = relative.to_string_lossy();
        if !rel_str.is_empty() && !is_absolute_entry(&rel_str) {
            return rel_str.into_owned();
        }
    }

    let folder_norm = folder.replace('\\', "/");
    let folder_trimmed = folder_norm.trim_end_matches('/');
    let marked_norm = marked.replace('\\', "/");
    let case_insensitive = cfg!(windows) || is_windows_style_path(folder);

    if !folder_trimmed.is_empty() && marked_norm.len() > folder_trimmed.len() {
        let prefix_matches = if case_insensitive {
            marked_norm.get(..folder_trimmed.len()).is_some_and(|prefix| {
                prefix.eq_ignore_ascii_case(folder_trimmed)
                    || prefix.to_lowercase() == folder_trimmed.to_lowercase()
            })
        } else {
            marked_norm.starts_with(folder_trimmed)
        };
        if prefix_matches && marked_norm.as_bytes().get(folder_trimmed.len()) == Some(&b'/') {
            // Slice from the original `marked` string if byte lengths match, else use normalized.
            if marked.len() == marked_norm.len() {
                let suffix = &marked[folder_trimmed.len() + 1..];
                if !suffix.is_empty() && !is_absolute_entry(suffix) {
                    return suffix.to_string();
                }
            } else {
                let suffix = &marked_norm[folder_trimmed.len() + 1..];
                if !suffix.is_empty() && !is_absolute_entry(suffix) {
                    return suffix.to_string();
                }
            }
        }
    }

    marked.to_string()
}

fn from_relative_marked_entry(folder_path: &str, entry: &str) -> String {
    let entry = entry.trim();
    if entry.is_empty() || is_absolute_entry(entry) {
        return entry.to_string();
    }

    let folder = folder_path.trim();
    if folder.is_empty() {
        return entry.to_string();
    }

    let separator = if folder.contains('\\') && !folder.contains('/') {
        '\\'
    } else if folder.contains('/') && !folder.contains('\\') {
        '/'
    } else {
        std::path::MAIN_SEPARATOR
    };

    let base = folder.trim_end_matches(['/', '\\']);
    let rel = entry.trim_start_matches(['/', '\\']);
    if base.is_empty() {
        format!("{separator}{rel}")
    } else {
        format!("{base}{separator}{rel}")
    }
}

fn sanitize_marked_folders_for_memory(
    folders: Vec<PersistedMarkedFolder>,
) -> Vec<PersistedMarkedFolder> {
    let mut seen_folders = HashSet::new();
    let mut sanitized = Vec::with_capacity(folders.len().min(MAX_PERSISTED_MARKED_FOLDERS));

    for folder in folders {
        let folder_path = folder.folder_path.trim().to_string();
        if folder_path.is_empty() {
            continue;
        }
        let folder_key = normalize_folder_key(&folder_path);
        if !seen_folders.insert(folder_key) {
            continue;
        }

        let mut seen_paths = HashSet::new();
        let mut marked_paths =
            Vec::with_capacity(folder.marked_paths.len().min(MAX_MARKED_PATHS_PER_FOLDER));
        for entry in folder.marked_paths {
            let trimmed = entry.trim();
            if trimmed.is_empty() {
                continue;
            }
            let full_path = from_relative_marked_entry(&folder_path, trimmed);
            let path_key = full_path.replace('\\', "/").to_lowercase();
            if !seen_paths.insert(path_key) {
                continue;
            }
            marked_paths.push(full_path);
            if marked_paths.len() >= MAX_MARKED_PATHS_PER_FOLDER {
                break;
            }
        }

        sanitized.push(PersistedMarkedFolder {
            folder_path,
            marked_paths,
            updated_at: folder.updated_at,
        });
        if sanitized.len() >= MAX_PERSISTED_MARKED_FOLDERS {
            break;
        }
    }

    sanitized
}

fn serialize_marked_folders_for_disk(
    folders: &[PersistedMarkedFolder],
) -> Vec<PersistedMarkedFolder> {
    let mut seen_folders = HashSet::new();
    let mut disk_folders = Vec::with_capacity(folders.len().min(MAX_PERSISTED_MARKED_FOLDERS));

    for folder in folders {
        let folder_path = folder.folder_path.trim().to_string();
        if folder_path.is_empty() {
            continue;
        }
        let folder_key = normalize_folder_key(&folder_path);
        if !seen_folders.insert(folder_key) {
            continue;
        }

        let mut seen_entries = HashSet::new();
        let mut marked_paths =
            Vec::with_capacity(folder.marked_paths.len().min(MAX_MARKED_PATHS_PER_FOLDER));
        for path in &folder.marked_paths {
            let trimmed = path.trim();
            if trimmed.is_empty() {
                continue;
            }
            let relative = to_relative_marked_entry(&folder_path, trimmed);
            let entry_key = relative.replace('\\', "/").to_lowercase();
            if !seen_entries.insert(entry_key) {
                continue;
            }
            marked_paths.push(relative);
            if marked_paths.len() >= MAX_MARKED_PATHS_PER_FOLDER {
                break;
            }
        }

        disk_folders.push(PersistedMarkedFolder {
            folder_path,
            marked_paths,
            updated_at: folder.updated_at,
        });
        if disk_folders.len() >= MAX_PERSISTED_MARKED_FOLDERS {
            break;
        }
    }

    disk_folders
}

fn quarantine_corrupt_settings(path: &Path, reason: &str) -> Result<AppSettings, String> {
    let quarantine_path = build_unique_sibling_path(path, "corrupt")?;
    if let Err(quarantine_error) = fs::rename(path, &quarantine_path) {
        crate::logging::warn!(
            "settings",
            "{}. Failed to quarantine corrupt settings as '{}': {}",
            reason,
            crate::logging::redact_path(&quarantine_path),
            quarantine_error
        );
        return Err(format!(
            "{reason}. Failed to quarantine corrupt settings as '{}': {quarantine_error}",
            quarantine_path.display()
        ));
    }
    let notice = format!(
        "{}. Quarantined corrupt settings file as '{}'.",
        crate::logging::redact_text(reason),
        crate::logging::redact_path(&quarantine_path)
    );
    crate::logging::error!("settings", "{notice}");
    record_settings_quarantine(notice);
    Ok(AppSettings::default())
}

fn quarantine_corrupt_marked_selections(
    path: &Path,
    reason: &str,
) -> Result<Vec<PersistedMarkedFolder>, String> {
    let quarantine_path = build_unique_sibling_path(path, "corrupt")?;
    if let Err(quarantine_error) = fs::rename(path, &quarantine_path) {
        crate::logging::warn!(
            "settings",
            "{}. Failed to quarantine corrupt marked-selections as '{}': {}",
            reason,
            crate::logging::redact_path(&quarantine_path),
            quarantine_error
        );
        return Err(format!(
            "{reason}. Failed to quarantine corrupt marked-selections as '{}': {quarantine_error}",
            quarantine_path.display()
        ));
    }
    crate::logging::error!(
        "settings",
        "{}. Quarantined corrupt marked-selections file as '{}'.",
        crate::logging::redact_text(reason),
        crate::logging::redact_path(&quarantine_path)
    );
    Ok(Vec::new())
}

pub(crate) fn read_marked_selections_from_path(
    path: &Path,
) -> Result<Vec<PersistedMarkedFolder>, String> {
    let metadata = match fs::metadata(path) {
        Ok(meta) => meta,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(format!("Failed to stat marked selections: {error}")),
    };
    if metadata.len() > MAX_MARKED_SELECTIONS_FILE_BYTES {
        return quarantine_corrupt_marked_selections(
            path,
            &format!(
                "Marked selections file exceeds {} bytes ({} bytes)",
                MAX_MARKED_SELECTIONS_FILE_BYTES,
                metadata.len()
            ),
        );
    }

    let content = match fs::read_to_string(path) {
        Ok(content) => content,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) if error.kind() == io::ErrorKind::InvalidData => {
            return quarantine_corrupt_marked_selections(
                path,
                &format!("Failed to read marked selections: {error}"),
            );
        }
        Err(error) => return Err(format!("Failed to read marked selections: {error}")),
    };

    match serde_json::from_str::<Vec<PersistedMarkedFolder>>(&content) {
        Ok(folders) => Ok(sanitize_marked_folders_for_memory(folders)),
        Err(error) => quarantine_corrupt_marked_selections(
            path,
            &format!("Failed to parse marked selections: {error}"),
        ),
    }
}

pub(crate) fn write_marked_selections_to_path(
    path: &Path,
    folders: &[PersistedMarkedFolder],
) -> Result<(), String> {
    let disk_folders = serialize_marked_folders_for_disk(folders);
    let content = serde_json::to_string(&disk_folders)
        .map_err(|e| format!("Failed to serialize marked selections: {}", e))?;
    write_text_file_atomically(path, &content, "marked-selections")
}

pub(crate) fn read_settings_from_path(path: &Path) -> Result<AppSettings, String> {
    let content = match fs::read_to_string(path) {
        Ok(content) => content,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            return Ok(AppSettings::default());
        }
        Err(error) if error.kind() == io::ErrorKind::InvalidData => {
            return quarantine_corrupt_settings(path, &format!("Failed to read settings: {error}"));
        }
        Err(error) => {
            return Err(format!("Failed to read settings: {error}"));
        }
    };

    match serde_json::from_str::<AppSettings>(&content) {
        Ok(settings) => Ok(settings),
        Err(error) => {
            quarantine_corrupt_settings(path, &format!("Failed to parse settings: {error}"))
        }
    }
}

fn read_settings_and_migrate_from_paths(
    settings_file: &Path,
    marked_file: &Path,
) -> Result<AppSettings, String> {
    let mut settings = read_settings_from_path(settings_file)?;

    if marked_file.exists() {
        settings.persisted_marked_folders = read_marked_selections_from_path(marked_file)?;
    } else if !settings.persisted_marked_folders.is_empty() {
        let migrated = sanitize_marked_folders_for_memory(settings.persisted_marked_folders);
        if let Err(error) = write_marked_selections_to_path(marked_file, &migrated) {
            crate::logging::warn!(
                "settings",
                "Failed to migrate legacy persisted_marked_folders to marked-selections.json: {}",
                error
            );
        }
        settings.persisted_marked_folders = migrated;
    }

    Ok(settings)
}

fn write_settings_to_paths(
    settings_file: &Path,
    marked_file: &Path,
    settings: &AppSettings,
    cached_marked: Option<&[PersistedMarkedFolder]>,
) -> Result<(), String> {
    // Never strip legacy `persisted_marked_folders` from `settings.json` unless
    // `marked-selections.json` already exists or has been durably written first.
    if !marked_file.exists() {
        let legacy_marks: Vec<PersistedMarkedFolder> =
            if let Some(cached) = cached_marked.filter(|entries| !entries.is_empty()) {
                cached.to_vec()
            } else if !settings.persisted_marked_folders.is_empty() {
                settings.persisted_marked_folders.clone()
            } else if settings_file.is_file() {
                read_settings_from_path(settings_file)?.persisted_marked_folders
            } else {
                Vec::new()
            };

        if !legacy_marks.is_empty() {
            let migrated = sanitize_marked_folders_for_memory(legacy_marks);
            write_marked_selections_to_path(marked_file, &migrated)?;
        }
    }

    let mut settings_for_disk = settings.clone();
    settings_for_disk.persisted_marked_folders.clear();
    let content = serde_json::to_string_pretty(&settings_for_disk)
        .map_err(|e| format!("Failed to serialize settings: {}", e))?;
    write_text_file_atomically(settings_file, &content, "settings")
}

/// Pure settings read (with legacy marked-selections migration) that populates
/// the in-memory settings cache without side effects on `MediaExecutor` or tile cache.
pub(crate) fn read_settings_pure_sync(app: &AppHandle) -> Result<AppSettings, String> {
    let _settings_lock = lock_settings_io()?;
    let _marked_lock = lock_marked_selections_io()?;
    let settings_file = settings_path(app)?;
    let marked_file = marked_selections_path(app)?;
    let settings = read_settings_and_migrate_from_paths(&settings_file, &marked_file)?;
    update_settings_cache(&settings);
    Ok(settings)
}

/// Fast-path atomic check for `sync_curation_to_xmp_sidecar`.
/// Returns `Some(bool)` once settings have been loaded or written, avoiding
/// disk I/O and `spawn_blocking` on every favorite/rating click.
pub(crate) fn cached_sync_curation_to_xmp_sidecar() -> Option<bool> {
    if SETTINGS_CACHE_INITIALIZED.load(Ordering::Acquire) {
        Some(SYNC_CURATION_TO_XMP_SIDECAR.load(Ordering::Acquire))
    } else {
        None
    }
}

/// Returns cached `AppSettings` without disk I/O or `MediaExecutor` reconfiguration.
/// Falls back to a pure disk read only if settings have not been loaded yet.
pub(crate) fn cached_settings(app: &AppHandle) -> Result<AppSettings, String> {
    if SETTINGS_CACHE_INITIALIZED.load(Ordering::Acquire) {
        if let Ok(guard) = CACHED_SETTINGS.get_or_init(|| RwLock::new(None)).read() {
            if let Some(settings) = guard.as_ref() {
                return Ok(settings.clone());
            }
        }
    }
    read_settings_pure_sync(app)
}

/// Returns the cached `performance_mode` string without re-reading `settings.json`
/// or reconfiguring `MediaExecutor`.
pub(crate) fn cached_performance_mode(app: &AppHandle) -> String {
    cached_settings(app).map(|s| s.performance_mode).unwrap_or_else(|_| "balanced".to_string())
}

pub fn read_settings_sync(app: &AppHandle) -> Result<AppSettings, String> {
    let settings = read_settings_pure_sync(app)?;
    apply_runtime_settings(app, &settings);
    Ok(settings)
}

pub(crate) fn redact_settings_for_window(
    window_label: &str,
    mut settings: AppSettings,
) -> AppSettings {
    if window_label != "main" {
        settings.recent_folders.clear();
        settings.quick_destinations.clear();
        settings.persisted_marked_folders.clear();
        settings.external_editor_path = None;
        settings.external_editor_label = None;
    }
    settings
}

/// Read application settings (redacting user directory history and external editor config for non-main windows)
#[tauri::command]
pub async fn read_settings(
    app: AppHandle,
    window: tauri::WebviewWindow,
) -> Result<AppSettings, String> {
    let window_label = window.label().to_owned();
    tokio::task::spawn_blocking(move || {
        let settings =
            if window_label == "main" { read_settings_sync(&app)? } else { cached_settings(&app)? };
        Ok(redact_settings_for_window(&window_label, settings))
    })
    .await
    .map_err(|e| format!("Settings read task failed: {}", e))?
}

/// Write application settings (strips `persisted_marked_folders` from `settings.json`
/// only once `marked-selections.json` exists or has been durably migrated)
#[tauri::command]
pub async fn write_settings(
    app: AppHandle,
    window: tauri::WebviewWindow,
    settings: AppSettings,
) -> Result<(), String> {
    crate::authority::main_only(window.label())?;
    tokio::task::spawn_blocking(move || {
        let _settings_lock = lock_settings_io()?;
        let _marked_lock = lock_marked_selections_io()?;
        let settings_file = settings_path(&app)?;
        let marked_file = marked_selections_path(&app)?;
        let cached_marked = CACHED_SETTINGS
            .get_or_init(|| RwLock::new(None))
            .read()
            .ok()
            .and_then(|guard| guard.as_ref().map(|s| s.persisted_marked_folders.clone()));
        write_settings_to_paths(&settings_file, &marked_file, &settings, cached_marked.as_deref())?;
        apply_runtime_settings(&app, &settings);

        // Atomically preserve cached marked selections under a single write lock
        // so concurrent `write_marked_selections` updates cannot be lost.
        SYNC_CURATION_TO_XMP_SIDECAR
            .store(settings.sync_curation_to_xmp_sidecar, Ordering::Release);
        if let Ok(mut guard) = CACHED_SETTINGS.get_or_init(|| RwLock::new(None)).write() {
            let mut next_cached = settings;
            if let Some(existing) = guard.as_ref() {
                if next_cached.persisted_marked_folders.is_empty()
                    && !existing.persisted_marked_folders.is_empty()
                {
                    next_cached.persisted_marked_folders =
                        existing.persisted_marked_folders.clone();
                }
            }
            *guard = Some(next_cached);
        }
        SETTINGS_CACHE_INITIALIZED.store(true, Ordering::Release);
        Ok(())
    })
    .await
    .map_err(|e| format!("Settings write task failed: {}", e))?
}

/// Write persisted marked folder selections to dedicated `marked-selections.json`
#[tauri::command]
pub async fn write_marked_selections(
    app: AppHandle,
    window: tauri::WebviewWindow,
    folders: Vec<PersistedMarkedFolder>,
) -> Result<(), String> {
    crate::authority::main_only(window.label())?;
    tokio::task::spawn_blocking(move || {
        let _lock = lock_marked_selections_io()?;
        let path = marked_selections_path(&app)?;
        let sanitized = sanitize_marked_folders_for_memory(folders);
        write_marked_selections_to_path(&path, &sanitized)?;
        update_cached_marked_folders(&sanitized);
        Ok(())
    })
    .await
    .map_err(|e| format!("Marked selections write task failed: {}", e))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn missing_settings_file_returns_defaults() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("settings.json");

        let settings = read_settings_from_path(&path).unwrap();
        assert_eq!(settings.theme, AppSettings::default().theme);
        assert!(!path.exists());
    }

    #[test]
    fn redact_settings_for_secondary_clears_directory_history_and_preserves_ui_prefs() {
        let mut settings = AppSettings::default();
        settings.theme = "light".to_string();
        settings.default_fit_mode = "actual".to_string();
        settings.recent_folders = vec![super::super::RecentFolder {
            path: r"C:\Users\Alice\Private".to_string(),
            label: "Private".to_string(),
            opened_at: 123,
        }];
        settings.quick_destinations = vec![super::super::QuickDestination {
            id: "dest-1".to_string(),
            path: r"C:\Users\Alice\Export".to_string(),
            label: "Export".to_string(),
        }];
        settings.persisted_marked_folders = vec![PersistedMarkedFolder {
            folder_path: r"C:\Users\Alice\Private".to_string(),
            marked_paths: vec![r"C:\Users\Alice\Private\secret.jpg".to_string()],
            updated_at: 456,
        }];
        settings.external_editor_path = Some(r"C:\Program Files\Editor\editor.exe".to_string());
        settings.external_editor_label = Some("Editor".to_string());

        let main_view = redact_settings_for_window("main", settings.clone());
        assert_eq!(main_view.recent_folders.len(), 1);
        assert_eq!(main_view.quick_destinations.len(), 1);
        assert_eq!(main_view.persisted_marked_folders.len(), 1);
        assert_eq!(
            main_view.external_editor_path.as_deref(),
            Some(r"C:\Program Files\Editor\editor.exe")
        );
        assert_eq!(main_view.external_editor_label.as_deref(), Some("Editor"));

        let secondary_view = redact_settings_for_window("secondary", settings);
        assert_eq!(secondary_view.theme, "light");
        assert_eq!(secondary_view.default_fit_mode, "actual");
        assert!(secondary_view.recent_folders.is_empty());
        assert!(secondary_view.quick_destinations.is_empty());
        assert!(secondary_view.persisted_marked_folders.is_empty());
        assert_eq!(secondary_view.external_editor_path, None);
        assert_eq!(secondary_view.external_editor_label, None);
    }

    #[test]
    fn corrupt_settings_json_is_quarantined_and_returns_defaults() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("settings.json");
        fs::write(&path, "{not-valid-json").unwrap();

        let settings = read_settings_from_path(&path).unwrap();
        assert_eq!(settings.theme, AppSettings::default().theme);
        assert!(!path.exists());
        let quarantined: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(Result::ok)
            .filter(|entry| entry.file_name().to_string_lossy().starts_with("settings.corrupt-"))
            .collect();
        assert_eq!(quarantined.len(), 1);
        assert_eq!(fs::read_to_string(quarantined[0].path()).unwrap(), "{not-valid-json");
        assert!(last_settings_quarantine_notice()
            .is_some_and(|notice| notice.contains("Quarantined corrupt settings file")));
    }

    #[test]
    fn invalid_utf8_settings_file_is_quarantined_and_returns_defaults() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("settings.json");
        fs::write(&path, [0xff, 0xfe, 0xfd]).unwrap();

        let settings = read_settings_from_path(&path).unwrap();
        assert_eq!(settings.theme, AppSettings::default().theme);
        assert!(!path.exists());
        assert!(fs::read_dir(dir.path())
            .unwrap()
            .filter_map(Result::ok)
            .any(|entry| entry.file_name().to_string_lossy().starts_with("settings.corrupt-")));
    }

    #[test]
    fn transient_io_error_at_settings_path_is_not_quarantined_and_returns_err() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("settings.json");
        fs::create_dir(&path).unwrap();

        let err = read_settings_from_path(&path).unwrap_err();
        assert!(err.contains("Failed to read settings"));
        assert!(path.is_dir());
        assert!(!fs::read_dir(dir.path())
            .unwrap()
            .filter_map(Result::ok)
            .any(|entry| entry.file_name().to_string_lossy().starts_with("settings.corrupt-")));
    }

    #[test]
    fn marked_selections_store_relative_filenames_on_disk_and_reconstruct_full_paths_on_read() {
        let dir = tempdir().unwrap();
        let marked_file = dir.path().join("marked-selections.json");
        let input = vec![
            PersistedMarkedFolder {
                folder_path: r"C:\Photos\Trip".to_string(),
                marked_paths: vec![
                    r"C:\Photos\Trip\img001.jpg".to_string(),
                    r"C:\Photos\Trip\sub\img002.png".to_string(),
                    r"D:\External\other.jpg".to_string(),
                ],
                updated_at: 100,
            },
            PersistedMarkedFolder {
                folder_path: "/home/user/gallery".to_string(),
                marked_paths: vec!["/home/user/gallery/a.webp".to_string()],
                updated_at: 200,
            },
        ];

        write_marked_selections_to_path(&marked_file, &input).unwrap();
        let raw = fs::read_to_string(&marked_file).unwrap();
        // Compact JSON (no pretty-print newlines) and relative filenames on disk.
        assert!(!raw.contains('\n'));
        assert!(raw.contains(r#""img001.jpg""#));
        assert!(raw.contains(r#""a.webp""#));
        assert!(!raw.contains(r"C:\\Photos\\Trip\\img001.jpg"));

        let loaded = read_marked_selections_from_path(&marked_file).unwrap();
        assert_eq!(loaded.len(), 2);
        assert_eq!(
            loaded[0].marked_paths,
            vec![
                r"C:\Photos\Trip\img001.jpg".to_string(),
                r"C:\Photos\Trip\sub\img002.png".to_string(),
                r"D:\External\other.jpg".to_string(),
            ]
        );
        assert_eq!(loaded[1].marked_paths, vec!["/home/user/gallery/a.webp".to_string()]);
    }

    #[test]
    fn legacy_settings_marked_folders_migrate_to_dedicated_file_and_are_omitted_on_save() {
        let dir = tempdir().unwrap();
        let settings_file = dir.path().join("settings.json");
        let marked_file = dir.path().join("marked-selections.json");

        let mut legacy = AppSettings::default();
        legacy.persisted_marked_folders = vec![PersistedMarkedFolder {
            folder_path: r"C:\Photos\Legacy".to_string(),
            marked_paths: vec![r"C:\Photos\Legacy\one.jpg".to_string()],
            updated_at: 42,
        }];
        fs::write(&settings_file, serde_json::to_string_pretty(&legacy).unwrap()).unwrap();

        let loaded = read_settings_and_migrate_from_paths(&settings_file, &marked_file).unwrap();
        assert!(marked_file.exists());
        assert_eq!(loaded.persisted_marked_folders.len(), 1);
        assert_eq!(
            loaded.persisted_marked_folders[0].marked_paths,
            vec![r"C:\Photos\Legacy\one.jpg".to_string()]
        );

        // Subsequent write_settings omits persisted_marked_folders from settings.json.
        write_settings_to_paths(&settings_file, &marked_file, &loaded, None).unwrap();
        let rewritten = fs::read_to_string(&settings_file).unwrap();
        assert!(!rewritten.contains("persisted_marked_folders"));

        // Reading again still returns the migrated selections from marked-selections.json.
        let reloaded = read_settings_and_migrate_from_paths(&settings_file, &marked_file).unwrap();
        assert_eq!(reloaded.persisted_marked_folders, loaded.persisted_marked_folders);
    }

    #[test]
    fn failed_migration_write_refuses_to_strip_legacy_marks_from_settings_json() {
        let dir = tempdir().unwrap();
        let settings_file = dir.path().join("settings.json");
        let marked_dir_blocker = dir.path().join("readonly-parent").join("marked-selections.json");
        // Make marked_file's parent a regular file so creating marked-selections.json fails
        // while `!marked_file.exists()` is true.
        fs::write(dir.path().join("readonly-parent"), b"not-a-dir").unwrap();

        let mut legacy = AppSettings::default();
        legacy.persisted_marked_folders = vec![PersistedMarkedFolder {
            folder_path: r"C:\Photos\Legacy".to_string(),
            marked_paths: vec![r"C:\Photos\Legacy\keep-me.jpg".to_string()],
            updated_at: 99,
        }];
        let original_json = serde_json::to_string_pretty(&legacy).unwrap();
        fs::write(&settings_file, &original_json).unwrap();

        // Subsequent core settings write (with empty persisted_marked_folders in payload)
        // must fail instead of stripping legacy marks from settings.json.
        let mut updated = AppSettings::default();
        updated.theme = "light".to_string();
        let err = write_settings_to_paths(
            &settings_file,
            &marked_dir_blocker,
            &updated,
            Some(&legacy.persisted_marked_folders),
        )
        .unwrap_err();
        assert!(!err.is_empty());

        // Original settings.json with legacy marks is completely preserved.
        let preserved = read_settings_from_path(&settings_file).unwrap();
        assert_eq!(preserved.persisted_marked_folders, legacy.persisted_marked_folders);
        assert_eq!(preserved.theme, legacy.theme);
    }

    #[cfg(windows)]
    #[test]
    fn write_settings_to_paths_fails_closed_when_unreadable_settings_precedes_marked_file() {
        use std::os::windows::fs::OpenOptionsExt;

        let dir = tempdir().unwrap();
        let settings_file = dir.path().join("settings.json");
        let marked_file = dir.path().join("marked-selections.json");

        let mut legacy = AppSettings::default();
        legacy.persisted_marked_folders = vec![PersistedMarkedFolder {
            folder_path: r"C:\Photos\Legacy".to_string(),
            marked_paths: vec![r"C:\Photos\Legacy\keep-me.jpg".to_string()],
            updated_at: 99,
        }];
        let original_json = serde_json::to_string_pretty(&legacy).unwrap();
        fs::write(&settings_file, &original_json).unwrap();

        // Hold an exclusive lock on settings.json to simulate a transient read error.
        let lock_handle =
            fs::OpenOptions::new().read(true).share_mode(0).open(&settings_file).unwrap();

        let mut updated = AppSettings::default();
        updated.theme = "light".to_string();
        let err =
            write_settings_to_paths(&settings_file, &marked_file, &updated, None).unwrap_err();
        assert!(err.contains("Failed to read settings"), "{err}");
        drop(lock_handle);

        assert!(!marked_file.exists());
        let preserved = read_settings_from_path(&settings_file).unwrap();
        assert_eq!(preserved.persisted_marked_folders, legacy.persisted_marked_folders);
        assert_eq!(preserved.theme, legacy.theme);
    }

    #[test]
    fn max_capacity_60000_realistic_marked_entries_reload_without_quarantine() {
        let dir = tempdir().unwrap();
        let marked_file = dir.path().join("marked-selections.json");

        let folders: Vec<PersistedMarkedFolder> = (0..MAX_PERSISTED_MARKED_FOLDERS)
            .map(|folder_idx| {
                let folder_path = format!(r"C:\Users\Photographer\Pictures\2026_Session_{folder_idx:02}");
                let marked_paths = (0..MAX_MARKED_PATHS_PER_FOLDER)
                    .map(|img_idx| {
                        format!(
                            r"{folder_path}\IMG_20260815_143022_CameraA_Shot_{img_idx:05}_edited.jpg"
                        )
                    })
                    .collect();
                PersistedMarkedFolder { folder_path, marked_paths, updated_at: folder_idx as u64 }
            })
            .collect();

        write_marked_selections_to_path(&marked_file, &folders).unwrap();
        let file_size = fs::metadata(&marked_file).unwrap().len();
        assert!(
            file_size > 2 * 1024 * 1024,
            "expected realistic 60k file > 2 MiB, got {file_size}"
        );
        assert!(file_size < MAX_MARKED_SELECTIONS_FILE_BYTES);

        let reloaded = read_marked_selections_from_path(&marked_file).unwrap();
        assert_eq!(reloaded.len(), MAX_PERSISTED_MARKED_FOLDERS);
        let total_entries: usize = reloaded.iter().map(|f| f.marked_paths.len()).sum();
        assert_eq!(total_entries, MAX_PERSISTED_MARKED_FOLDERS * MAX_MARKED_PATHS_PER_FOLDER);
        assert!(marked_file.exists());
    }

    #[test]
    fn marked_selections_enforce_caps_and_quarantine_corrupt_files() {
        let dir = tempdir().unwrap();
        let marked_file = dir.path().join("marked-selections.json");

        let too_many_folders: Vec<PersistedMarkedFolder> = (0..20)
            .map(|idx| PersistedMarkedFolder {
                folder_path: format!("/photos/folder-{idx}"),
                marked_paths: (0..5_020)
                    .map(|p| format!("/photos/folder-{idx}/img-{p}.jpg"))
                    .collect(),
                updated_at: idx as u64,
            })
            .collect();
        write_marked_selections_to_path(&marked_file, &too_many_folders).unwrap();
        let loaded = read_marked_selections_from_path(&marked_file).unwrap();
        assert_eq!(loaded.len(), MAX_PERSISTED_MARKED_FOLDERS);
        assert_eq!(loaded[0].marked_paths.len(), MAX_MARKED_PATHS_PER_FOLDER);

        // Corrupt JSON is quarantined cleanly.
        fs::write(&marked_file, "{corrupt").unwrap();
        let recovered = read_marked_selections_from_path(&marked_file).unwrap();
        assert!(recovered.is_empty());
        assert!(!marked_file.exists());
        assert!(fs::read_dir(dir.path()).unwrap().filter_map(Result::ok).any(|entry| entry
            .file_name()
            .to_string_lossy()
            .starts_with("marked-selections.corrupt-")));
    }

    #[test]
    fn settings_cache_updates_xmp_sync_atomic_flag() {
        let mut settings = AppSettings::default();
        settings.sync_curation_to_xmp_sidecar = true;
        update_settings_cache(&settings);
        assert_eq!(cached_sync_curation_to_xmp_sidecar(), Some(true));

        settings.sync_curation_to_xmp_sidecar = false;
        update_settings_cache(&settings);
        assert_eq!(cached_sync_curation_to_xmp_sidecar(), Some(false));
    }
}
