use super::AppSettings;
use crate::atomic_file::{build_unique_sibling_path, write_text_file_atomically};
use crate::thumbnails;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, OnceLock};
use tauri::{AppHandle, Manager};

static SETTINGS_IO_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static LAST_SETTINGS_QUARANTINE: OnceLock<Mutex<Option<String>>> = OnceLock::new();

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

fn settings_path(app: &AppHandle) -> Result<PathBuf, String> {
    let config_dir =
        app.path().app_config_dir().map_err(|e| format!("Failed to get config dir: {}", e))?;
    fs::create_dir_all(&config_dir).map_err(|e| format!("Failed to create config dir: {}", e))?;
    Ok(config_dir.join("settings.json"))
}

fn lock_settings_io() -> Result<MutexGuard<'static, ()>, String> {
    SETTINGS_IO_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .map_err(|_| "Settings I/O lock poisoned".to_string())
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

pub fn read_settings_sync(app: &AppHandle) -> Result<AppSettings, String> {
    let _lock = lock_settings_io()?;
    let path = settings_path(app)?;
    let settings = read_settings_from_path(&path)?;

    thumbnails::set_tile_source_cache_limit(
        thumbnails::calculate_tile_cache_limit_for_performance_mode(&settings.performance_mode),
    );

    app.state::<crate::media_executor::MediaExecutor>()
        .configure(crate::media_executor::capacity_for_mode(&settings.performance_mode));

    Ok(settings)
}

/// Read application settings
#[tauri::command]
pub async fn read_settings(app: AppHandle) -> Result<AppSettings, String> {
    tokio::task::spawn_blocking(move || read_settings_sync(&app))
        .await
        .map_err(|e| format!("Settings read task failed: {}", e))?
}

/// Write application settings
#[tauri::command]
pub async fn write_settings(
    app: AppHandle,
    window: tauri::WebviewWindow,
    settings: AppSettings,
) -> Result<(), String> {
    crate::authority::main_only(window.label())?;
    tokio::task::spawn_blocking(move || {
        let _lock = lock_settings_io()?;
        thumbnails::set_tile_source_cache_limit(
            thumbnails::calculate_tile_cache_limit_for_performance_mode(&settings.performance_mode),
        );
        app.state::<crate::media_executor::MediaExecutor>()
            .configure(crate::media_executor::capacity_for_mode(&settings.performance_mode));
        let path = settings_path(&app)?;
        let content = serde_json::to_string_pretty(&settings)
            .map_err(|e| format!("Failed to serialize settings: {}", e))?;
        write_text_file_atomically(&path, &content, "settings")
    })
    .await
    .map_err(|e| format!("Settings write task failed: {}", e))?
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
}
