use crate::curation::{self, ImageCurationUpdate};
use std::fs;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

static CURATION_METADATA_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

pub(crate) fn curation_config_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let config_dir =
        app.path().app_config_dir().map_err(|e| format!("Failed to get config dir: {}", e))?;
    fs::create_dir_all(&config_dir).map_err(|e| format!("Failed to create config dir: {}", e))?;
    Ok(config_dir)
}

fn lock_curation_metadata() -> Result<MutexGuard<'static, ()>, String> {
    CURATION_METADATA_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .map_err(|_| "Curation metadata lock poisoned".to_string())
}

fn unix_timestamp_seconds() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_secs()
}

pub async fn write_image_curation(
    app: AppHandle,
    file_path: String,
    favorite: bool,
    rating: i32,
) -> Result<(), String> {
    let normalized_path = file_path.trim().to_string();
    if normalized_path.is_empty() {
        return Err("file_path must not be empty".to_string());
    }

    write_image_curation_batch(
        app,
        vec![ImageCurationUpdate { file_path: normalized_path, favorite, rating }],
    )
    .await
}

pub async fn write_image_curation_batch(
    app: AppHandle,
    updates: Vec<ImageCurationUpdate>,
) -> Result<(), String> {
    let operation = crate::authority::current_operation();
    tauri::async_runtime::spawn_blocking(move || {
        crate::authority::run_captured(operation, || {
            let _lock = lock_curation_metadata()?;
            let config_dir = curation_config_dir(&app)?;
            curation::write_curation_updates(&config_dir, updates, unix_timestamp_seconds())
        })
    })
    .await
    .map_err(|error| format!("Curation write worker failed: {error}"))?
}
