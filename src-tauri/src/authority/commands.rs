#![allow(clippy::too_many_arguments)]
use super::{main_only, Authority, GrantSnapshot, Operation, Snapshot};
use crate::{
    commands as legacy,
    media_executor::{MediaExecutor, MediaRequest},
    thumbnails::GeneratedImageAsset,
};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};

fn operation(
    state: &Authority,
    window: &WebviewWindow,
    session: &str,
    images: Vec<String>,
    write: bool,
    sidecars: bool,
) -> Result<Operation, String> {
    let operation = Operation {
        authority: state.clone(),
        window: window.label().into(),
        session_id: session.into(),
        image_ids: images,
        write,
        sidecars,
        destination: None,
        editor: None,
    };
    operation.paths()?;
    Ok(operation)
}
fn source(operation: &Operation) -> Result<String, String> {
    Ok(operation.paths()?[0].to_string_lossy().into_owned())
}
fn native_selection(
    app: &AppHandle,
    provided: Option<String>,
    folder: bool,
    purpose: &str,
) -> Result<Option<PathBuf>, String> {
    if let Some(path) = provided {
        let path = dunce::canonicalize(path).map_err(|_| "AUTHORITY_PATH_UNAVAILABLE")?;
        let approved = app
            .dialog()
            .message(format!("Allow LightFrame to {purpose}?\n\n{}", path.display()))
            .title("LightFrame file access")
            .buttons(MessageDialogButtons::OkCancel)
            .blocking_show();
        return Ok(approved.then_some(path));
    }
    let dialog = app.dialog().file().set_title(purpose);
    let selected = if folder { dialog.blocking_pick_folder() } else { dialog.blocking_pick_file() };
    selected
        .map(|path| path.into_path().map_err(|_| "AUTHORITY_PATH_UNAVAILABLE".into()))
        .transpose()
}
fn open_selected(
    app: &AppHandle,
    state: &Authority,
    window: &str,
    path: &Path,
    folder: bool,
    generation: u64,
) -> Result<Snapshot, String> {
    let selected = dunce::canonicalize(path).map_err(|_| "AUTHORITY_PATH_UNAVAILABLE")?;
    let root =
        if folder { selected.as_path() } else { selected.parent().ok_or("AUTHORITY_NOT_IMAGE")? };
    // Enumerated metadata is cheaper than canonicalizing/statting every cached
    // candidate. Single-file ingress issues only the selection; the existing
    // background refresh discovers siblings without delaying its first paint.
    let candidates = (!folder).then(Vec::new);
    let snapshot = match state.open_at(window, &selected, folder, candidates, generation) {
        Err(error) if folder && error == "AUTHORITY_PATH_UNAVAILABLE" => {
            let cached = app
                .path()
                .app_cache_dir()
                .ok()
                .map(|cache| {
                    crate::folder_index::read_folder_images(
                        &crate::folder_index::index_root(&cache),
                        root,
                    )
                })
                .unwrap_or_default();
            if cached.is_empty() {
                return Err(error);
            }
            state.open_at(
                window,
                &selected,
                true,
                Some(cached.into_iter().map(|image| PathBuf::from(image.path)).collect()),
                generation,
            )?
        }
        result => result?,
    };
    super::history::record_opened_root(app, &snapshot);
    Ok(snapshot)
}
fn persist_snapshot(app: &AppHandle, snapshot: &Snapshot) {
    if let Ok(cache) = app.path().app_cache_dir() {
        let images: Vec<_> = snapshot.images.iter().map(|image| image.image.clone()).collect();
        crate::folder_index::queue_folder_images(
            crate::folder_index::index_root(&cache),
            PathBuf::from(&snapshot.folder_path),
            images,
            snapshot.index_revision,
        );
    }
}
#[tauri::command]
pub async fn open_folder_session(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, Authority>,
    folder_path: Option<String>,
) -> Result<Option<Snapshot>, String> {
    main_only(window.label())?;
    let dialog = state.begin_native(window.label())?;
    let generation = state.begin_open(window.label())?;
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _dialog = dialog;
        native_selection(&app, folder_path, true, "open this folder")?
            .map(|path| open_selected(&app, &state, window.label(), &path, true, generation))
            .transpose()
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn open_file_session(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, Authority>,
    file_path: Option<String>,
) -> Result<Option<Snapshot>, String> {
    main_only(window.label())?;
    let dialog = state.begin_native(window.label())?;
    let generation = state.begin_open(window.label())?;
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let _dialog = dialog;
        native_selection(&app, file_path, false, "open this image and its folder")?
            .map(|path| open_selected(&app, &state, window.label(), &path, false, generation))
            .transpose()
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn get_folder_session(
    window: WebviewWindow,
    state: State<'_, Authority>,
    session_id: String,
) -> Result<Snapshot, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || state.snapshot(window.label(), &session_id, false))
        .await
        .map_err(|error| error.to_string())?
}
#[tauri::command]
pub async fn get_session_image(
    window: WebviewWindow,
    state: State<'_, Authority>,
    session_id: String,
    image_id: String,
) -> Result<super::SessionImage, String> {
    let state = state.inner().clone();
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        state.session_image(&label, &session_id, &image_id)
    })
    .await
    .map_err(|error| error.to_string())?
}
#[tauri::command]
pub async fn refresh_folder_session(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, Authority>,
    session_id: String,
) -> Result<Snapshot, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let snapshot = state.snapshot(window.label(), &session_id, true)?;
        persist_snapshot(&app, &snapshot);
        Ok(snapshot)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn apply_folder_delta(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, Authority>,
    session_id: String,
    changes: Vec<super::FolderDeltaChange>,
) -> Result<Snapshot, String> {
    if changes.len() > super::MAX_DELTA_CHANGES {
        return Err("AUTHORITY_BATCH_LIMIT".to_string());
    }
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let snapshot = state.apply_delta(window.label(), &session_id, &changes)?;
        persist_snapshot(&app, &snapshot);
        Ok(snapshot)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn close_folder_session(
    window: WebviewWindow,
    state: State<'_, Authority>,
    session_id: String,
    discard_only: Option<bool>,
) -> Result<(), String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let result = if discard_only.unwrap_or(false) {
            state.discard(window.label(), &session_id)
        } else {
            state.close(window.label(), &session_id)
        };
        if result.is_ok() {
            crate::folder_watcher::unwatch_folder_session(&session_id);
        }
        result
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn take_startup_session(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, Authority>,
) -> Result<Option<Snapshot>, String> {
    if !state.take_startup(window.label())? {
        return Ok(None);
    }
    let path = {
        let mut arguments = std::env::args_os().skip(1);
        let Some(first) = arguments.next() else { return Ok(None) };
        if first == "--folder" || first == "-f" {
            arguments.next().map(PathBuf::from)
        } else if !first.to_string_lossy().starts_with('-') {
            Some(PathBuf::from(first))
        } else {
            None
        }
    };
    let Some(path) = path else { return Ok(None) };
    let generation = state.begin_open(window.label())?;
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        open_selected(&app, &state, window.label(), &path, path.is_dir(), generation).map(Some)
    })
    .await
    .map_err(|error| error.to_string())?
}
#[tauri::command]
pub async fn consume_drop_session(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, Authority>,
) -> Result<Option<Snapshot>, String> {
    let Some(drop) = state.take_drop(window.label())? else { return Ok(None) };
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        open_selected(&app, &state, window.label(), &drop.path, drop.path.is_dir(), drop.generation)
            .map(Some)
    })
    .await
    .map_err(|error| error.to_string())?
}
#[tauri::command]
pub async fn grant_destination(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, Authority>,
    folder_path: Option<String>,
) -> Result<Option<GrantSnapshot>, String> {
    main_only(window.label())?;
    let dialog = state.begin_native(window.label())?;
    let state = state.inner().clone();
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let _dialog = dialog;
        native_selection(&app, folder_path, true, "write images to this folder")?
            .map(|path| state.grant_directory(&label, &path))
            .transpose()
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn grant_output(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, Authority>,
    default_name: String,
) -> Result<Option<GrantSnapshot>, String> {
    main_only(window.label())?;
    let dialog = state.begin_native(window.label())?;
    let state = state.inner().clone();
    let label = window.label().to_owned();
    let name = Path::new(&default_name)
        .file_name()
        .and_then(|v| v.to_str())
        .unwrap_or("export.png")
        .to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let _dialog = dialog;
        let selected = app
            .dialog()
            .file()
            .set_title("Save image copy")
            .set_file_name(name)
            .blocking_save_file();
        selected
            .map(|path| {
                path.into_path()
                    .map_err(|_| "AUTHORITY_PATH_UNAVAILABLE".into())
                    .and_then(|path| state.grant_output(&label, &path))
            })
            .transpose()
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn grant_external_editor(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, Authority>,
    application_path: Option<String>,
) -> Result<Option<GrantSnapshot>, String> {
    main_only(window.label())?;
    let dialog = state.begin_native(window.label())?;
    let state = state.inner().clone();
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let _dialog = dialog;
        native_selection(&app, application_path, false, "launch this external editor")?
            .map(|path| state.grant_editor(&label, &path))
            .transpose()
    })
    .await
    .map_err(|e| e.to_string())?
}

macro_rules! media_read {
    ($name:ident, $result:ty, $sidecars:expr) => {
        #[tauri::command]
        pub async fn $name(
            window: WebviewWindow,
            state: State<'_, Authority>,
            executor: State<'_, MediaExecutor>,
            request: Option<MediaRequest>,
            session_id: String,
            image_id: String,
        ) -> Result<$result, String> {
            let op = operation(&state, &window, &session_id, vec![image_id], false, $sidecars)?;
            let path = source(&op)?;
            super::scope(op, legacy::$name(executor, request, path)).await
        }
    };
}
media_read!(get_image_metadata, legacy::ImageMetadata, true);
media_read!(get_image_caption, Option<legacy::ImageCaption>, true);
media_read!(get_embedded_comfy_metadata, legacy::EmbeddedComfyMetadata, false);
media_read!(get_exif_metadata, legacy::ExifData, true);

#[tauri::command]
pub async fn get_preview_image(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, Authority>,
    executor: State<'_, MediaExecutor>,
    request: Option<MediaRequest>,
    session_id: String,
    image_id: String,
    max_dimension: u32,
    invalidation_bust: Option<u64>,
) -> Result<GeneratedImageAsset, String> {
    let op = operation(&state, &window, &session_id, vec![image_id], false, false)?;
    let path = source(&op)?;
    super::scope(
        op,
        legacy::get_preview_image(app, executor, request, path, max_dimension, invalidation_bust),
    )
    .await
}
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn get_image_tile(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, Authority>,
    executor: State<'_, MediaExecutor>,
    request: Option<MediaRequest>,
    session_id: String,
    image_id: String,
    source_width: u32,
    source_height: u32,
    tile_size: u32,
    tile_x: u32,
    tile_y: u32,
) -> Result<GeneratedImageAsset, String> {
    let op = operation(&state, &window, &session_id, vec![image_id], false, false)?;
    let path = source(&op)?;
    super::scope(
        op,
        legacy::get_image_tile(
            app,
            executor,
            request,
            path,
            source_width,
            source_height,
            tile_size,
            tile_x,
            tile_y,
        ),
    )
    .await
}
#[tauri::command]
pub async fn get_thumbnail(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, Authority>,
    executor: State<'_, MediaExecutor>,
    request: Option<MediaRequest>,
    session_id: String,
    image_id: String,
) -> Result<GeneratedImageAsset, String> {
    let op = operation(&state, &window, &session_id, vec![image_id], false, false)?;
    let path = source(&op)?;
    let admission = op.clone();
    let (size, modified) =
        tauri::async_runtime::spawn_blocking(move || admission.thumbnail_identity())
            .await
            .map_err(|error| error.to_string())??;
    super::scope(op, legacy::get_thumbnail(app, executor, request, path, Some(size), modified))
        .await
}
#[tauri::command]
pub async fn copy_image_to_clipboard(
    window: WebviewWindow,
    state: State<'_, Authority>,
    executor: State<'_, MediaExecutor>,
    request: Option<MediaRequest>,
    session_id: String,
    image_id: String,
) -> Result<(), String> {
    let op = operation(&state, &window, &session_id, vec![image_id], true, false)?;
    let path = source(&op)?;
    super::scope(op, legacy::copy_image_to_clipboard(executor, request, path)).await
}
#[tauri::command]
pub async fn save_rotated_image(
    window: WebviewWindow,
    state: State<'_, Authority>,
    executor: State<'_, MediaExecutor>,
    request: Option<MediaRequest>,
    session_id: String,
    image_id: String,
    rotation_degrees: i32,
) -> Result<(), String> {
    let op = operation(&state, &window, &session_id, vec![image_id], true, false)?;
    let path = source(&op)?;
    super::scope(op, legacy::save_rotated_image(executor, request, path, rotation_degrees)).await
}
#[tauri::command]
pub async fn overwrite_with_crop(
    window: WebviewWindow,
    state: State<'_, Authority>,
    executor: State<'_, MediaExecutor>,
    request: Option<MediaRequest>,
    session_id: String,
    image_id: String,
    crop_rect: legacy::CropRect,
    rotation_degrees: Option<i32>,
) -> Result<(), String> {
    let op = operation(&state, &window, &session_id, vec![image_id], true, false)?;
    let path = source(&op)?;
    super::scope(
        op,
        legacy::overwrite_with_crop(executor, request, path, crop_rect, rotation_degrees),
    )
    .await
}
#[tauri::command]
pub async fn save_cropped_copy(
    window: WebviewWindow,
    state: State<'_, Authority>,
    executor: State<'_, MediaExecutor>,
    request: Option<MediaRequest>,
    session_id: String,
    image_id: String,
    destination_grant_id: String,
    file_name: String,
    crop_rect: legacy::CropRect,
    rotation_degrees: Option<i32>,
) -> Result<(), String> {
    let mut op = operation(&state, &window, &session_id, vec![image_id], true, false)?;
    let path = source(&op)?;
    let label = window.label().to_owned();
    let state_for_dest = state.inner().clone();
    let grant_for_dest = destination_grant_id.clone();
    let name_for_dest = file_name.clone();
    let output = tauri::async_runtime::spawn_blocking(move || {
        state_for_dest
            .destination(&label, &grant_for_dest, Some(&name_for_dest), true)
            .map(|p| p.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| e.to_string())??;
    op.destination = Some((destination_grant_id.clone(), Some(file_name), true));
    let result = super::scope(
        op,
        legacy::save_cropped_copy(executor, request, path, crop_rect, output, rotation_degrees),
    )
    .await;
    if result.is_ok() {
        state.consume_output_grant(window.label(), &destination_grant_id);
    }
    result
}
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn save_scaled_copy(
    window: WebviewWindow,
    state: State<'_, Authority>,
    executor: State<'_, MediaExecutor>,
    request: Option<MediaRequest>,
    session_id: String,
    image_id: String,
    destination_grant_id: String,
    file_name: String,
    width: u32,
    height: u32,
    smoothing: f32,
    sharpening: f32,
) -> Result<(), String> {
    let mut op = operation(&state, &window, &session_id, vec![image_id], true, false)?;
    let path = source(&op)?;
    let label = window.label().to_owned();
    let state_for_dest = state.inner().clone();
    let grant_for_dest = destination_grant_id.clone();
    let name_for_dest = file_name.clone();
    let output = tauri::async_runtime::spawn_blocking(move || {
        state_for_dest
            .destination(&label, &grant_for_dest, Some(&name_for_dest), true)
            .map(|p| p.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| e.to_string())??;
    op.destination = Some((destination_grant_id.clone(), Some(file_name), true));
    let result = super::scope(
        op,
        legacy::save_scaled_copy(
            executor, request, path, output, width, height, smoothing, sharpening,
        ),
    )
    .await;
    if result.is_ok() {
        state.consume_output_grant(window.label(), &destination_grant_id);
    }
    result
}

#[tauri::command]
pub async fn move_to_trash(
    window: WebviewWindow,
    state: State<'_, Authority>,
    session_id: String,
    image_id: String,
) -> Result<(), String> {
    let op = operation(&state, &window, &session_id, vec![image_id], true, true)?;
    tauri::async_runtime::spawn_blocking(move || {
        op.run_validated(|validated| {
            let path = validated
                .paths
                .into_iter()
                .next()
                .ok_or_else(|| "AUTHORITY_IMAGE_DENIED".to_string())?;
            trash::delete(&path).map_err(|e| e.to_string())?;
            let _ = op.authority.record_deleted_image(&op.window, &op.session_id, path);
            Ok(())
        })
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn restore_last_trashed_image(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, Authority>,
    session_id: String,
) -> Result<Option<super::RestoredImageSnapshot>, String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let restored = state.restore_last_deleted(window.label(), &session_id)?;
        if let Some(ref result) = restored {
            persist_snapshot(&app, &result.snapshot);
        }
        Ok(restored)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn transfer_images_to_folder(
    window: WebviewWindow,
    state: State<'_, Authority>,
    session_id: String,
    image_ids: Vec<String>,
    destination_grant_id: String,
    mode: legacy::ImageTransferMode,
) -> Result<legacy::ImageTransferResult, String> {
    if image_ids.len() > super::MAX_IPC_IMAGE_BATCH {
        return Err("AUTHORITY_BATCH_LIMIT".to_string());
    }
    let mut op = operation(&state, &window, &session_id, image_ids, true, true)?;
    op.destination = Some((destination_grant_id, None, true));
    tauri::async_runtime::spawn_blocking(move || {
        op.run_validated(|validated| {
            let paths =
                validated.paths.into_iter().map(|p| p.to_string_lossy().into_owned()).collect();
            let destination = validated
                .destination
                .ok_or_else(|| "AUTHORITY_GRANT_DENIED".to_string())?
                .to_string_lossy()
                .into_owned();
            Ok(legacy::transfer_images_to_folder_blocking(paths, destination, mode))
        })
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn open_in_external_application(
    window: WebviewWindow,
    state: State<'_, Authority>,
    session_id: String,
    image_id: String,
    external_editor_grant_id: String,
) -> Result<(), String> {
    let mut op = operation(&state, &window, &session_id, vec![image_id], true, true)?;
    op.editor = Some(external_editor_grant_id);
    tauri::async_runtime::spawn_blocking(move || {
        op.run_validated(|validated| {
            let target = validated
                .paths
                .into_iter()
                .next()
                .ok_or_else(|| "AUTHORITY_IMAGE_DENIED".to_string())?
                .to_string_lossy()
                .into_owned();
            let editor = validated
                .editor
                .ok_or_else(|| "AUTHORITY_EDITOR_DENIED".to_string())?
                .to_string_lossy()
                .into_owned();
            legacy::open_in_external_application_blocking(target, editor)
        })
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn reveal_image(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, Authority>,
    session_id: String,
    image_id: String,
) -> Result<(), String> {
    let op = operation(&state, &window, &session_id, vec![image_id], true, true)?;
    tauri::async_runtime::spawn_blocking(move || {
        // Perform cached LightCommander discovery outside Authority.operation.read().
        let detected_exe = crate::file_manager::detect_lightcommander_exe_cached();
        op.run_validated(|validated| {
            let target =
                validated.paths.first().ok_or_else(|| "AUTHORITY_IMAGE_DENIED".to_string())?;
            crate::file_manager::reveal_item_with_detected(&app, target, detected_exe.as_deref())
        })
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn reveal_folder(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, Authority>,
    session_id: String,
) -> Result<(), String> {
    let op = operation(&state, &window, &session_id, Vec::new(), true, false)?;
    tauri::async_runtime::spawn_blocking(move || {
        // Perform cached LightCommander discovery outside Authority.operation.read().
        let detected_exe = crate::file_manager::detect_lightcommander_exe_cached();
        op.run_validated(|validated| {
            crate::file_manager::reveal_item_with_detected(
                &app,
                &validated.root,
                detected_exe.as_deref(),
            )
        })
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn watch_folder(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, Authority>,
    session_id: String,
    watch_id: String,
) -> Result<(), String> {
    let state = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        let op = operation(&state, &window, &session_id, Vec::new(), true, false)?;
        let root = state.root(window.label(), &session_id)?.to_string_lossy().into_owned();
        crate::folder_watcher::watch_folder(app, root, watch_id, op)
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn unwatch_folder(window: WebviewWindow, watch_id: Option<String>) -> Result<(), String> {
    main_only(window.label())?;
    tauri::async_runtime::spawn_blocking(move || crate::folder_watcher::unwatch_folder(watch_id))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
pub async fn read_curation_metadata_for_paths(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, Authority>,
    session_id: String,
    image_ids: Vec<String>,
) -> Result<HashMap<String, crate::curation::ImageCuration>, String> {
    if image_ids.len() > super::MAX_IPC_IMAGE_BATCH {
        return Err("AUTHORITY_BATCH_LIMIT".to_string());
    }
    let op = operation(&state, &window, &session_id, image_ids, false, false)?;
    tauri::async_runtime::spawn_blocking(move || {
        op.run_curation_read(|paths| {
            let config_dir = legacy::curation_config_dir(&app)?;
            crate::curation::read_curation_metadata_for_paths(&config_dir, &paths)
        })
    })
    .await
    .map_err(|error| format!("Curation read worker failed: {error}"))?
}
async fn best_effort_sync_xmp_sidecars(
    app: AppHandle,
    op: Operation,
    updates: Vec<(PathBuf, u8, bool)>,
) {
    if legacy::cached_sync_curation_to_xmp_sidecar() == Some(false) {
        return;
    }
    let _ = tauri::async_runtime::spawn_blocking(move || {
        let enabled = legacy::cached_sync_curation_to_xmp_sidecar().unwrap_or_else(|| {
            legacy::cached_settings(&app).map(|s| s.sync_curation_to_xmp_sidecar).unwrap_or(false)
        });
        if !enabled {
            return;
        }
        let _ = op.run_validated(|validated| {
            for (path, rating, favorite) in updates {
                if let Err(error) = crate::xmp_sidecar::upsert_xmp_curation_sidecar(
                    &validated.root,
                    &path,
                    rating,
                    favorite,
                ) {
                    crate::logging::warn!(
                        "authority",
                        "Failed to sync XMP sidecar for '{}': {}",
                        crate::logging::redact_path(&path),
                        error
                    );
                }
            }
            Ok(())
        });
    })
    .await;
}

#[tauri::command]
pub async fn write_image_curation(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, Authority>,
    session_id: String,
    image_id: String,
    favorite: bool,
    rating: i32,
) -> Result<(), String> {
    let op = operation(&state, &window, &session_id, vec![image_id], true, false)?;
    let path = source(&op)?;
    super::scope(
        op.clone(),
        legacy::write_image_curation(app.clone(), path.clone(), favorite, rating),
    )
    .await?;
    best_effort_sync_xmp_sidecars(
        app,
        op,
        vec![(PathBuf::from(path), rating.clamp(0, 5) as u8, favorite)],
    )
    .await;
    Ok(())
}
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CurationUpdate {
    image_id: String,
    favorite: bool,
    rating: i32,
}
#[tauri::command]
pub async fn write_image_curation_batch(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, Authority>,
    session_id: String,
    updates: Vec<CurationUpdate>,
) -> Result<(), String> {
    if updates.len() > super::MAX_IPC_IMAGE_BATCH {
        return Err("AUTHORITY_BATCH_LIMIT".to_string());
    }
    let op = operation(
        &state,
        &window,
        &session_id,
        updates.iter().map(|u| u.image_id.clone()).collect(),
        true,
        false,
    )?;
    let paths = op.paths()?;
    let xmp_updates: Vec<(PathBuf, u8, bool)> = updates
        .iter()
        .zip(&paths)
        .map(|(update, path)| (path.clone(), update.rating.clamp(0, 5) as u8, update.favorite))
        .collect();
    let updates = updates
        .into_iter()
        .zip(paths)
        .map(|(update, path)| {
            Ok(crate::curation::ImageCurationUpdate {
                file_path: path.to_string_lossy().into_owned(),
                favorite: update.favorite,
                rating: update.rating,
            })
        })
        .collect::<Result<Vec<_>, String>>()?;
    super::scope(op.clone(), legacy::write_image_curation_batch(app.clone(), updates)).await?;
    best_effort_sync_xmp_sidecars(app, op, xmp_updates).await;
    Ok(())
}
#[tauri::command]
pub async fn clear_image_curation(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, Authority>,
    session_id: String,
    image_id: String,
) -> Result<(), String> {
    write_image_curation(app, window, state, session_id, image_id, false, 0).await
}
#[tauri::command]
pub async fn save_diagnostics_snapshot(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, Authority>,
    content: String,
) -> Result<bool, String> {
    main_only(window.label())?;
    let dialog = state.begin_native(window.label())?;
    if content.len() > 4 * 1024 * 1024 {
        return Err("Diagnostics export is unexpectedly large".into());
    }
    let state = state.inner().clone();
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        let _dialog = dialog;
        let selected =
            app.dialog().file().set_file_name("lightframe-diagnostics.json").blocking_save_file();
        let Some(selected) = selected else { return Ok(false) };
        let path = selected.into_path().map_err(|_| "AUTHORITY_PATH_UNAVAILABLE")?;
        let grant = state.grant_output(&label, &path)?;
        let name = path.file_name().and_then(|v| v.to_str()).ok_or("AUTHORITY_OUTPUT_NAME")?;
        state.write_approved_output(&label, &grant.grant_id, name, content.as_bytes())?;
        Ok(true)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn get_thumbnail_metrics_batch(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, Authority>,
    executor: State<'_, MediaExecutor>,
    request: Option<MediaRequest>,
    session_id: String,
    image_ids: Vec<String>,
) -> Result<Vec<crate::image_analysis::ThumbnailMetricsResult>, String> {
    let capped_ids: Vec<String> =
        image_ids.into_iter().take(crate::image_analysis::MAX_METRICS_BATCH_SIZE).collect();
    if capped_ids.is_empty() {
        return Ok(Vec::new());
    }
    let op = operation(&state, &window, &session_id, capped_ids, false, false)?;
    let paths = op.paths()?;
    let app_cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|error| format!("Failed to resolve cache dir: {error}"))?;
    let thumbnail_cache_dir = app_cache_dir.join("thumbnails");
    super::scope(
        op,
        executor.execute(
            request,
            crate::media_executor::Priority::BackgroundPreload,
            None,
            move || {
                crate::image_analysis::compute_thumbnail_metrics_batch(paths, &thumbnail_cache_dir)
            },
        ),
    )
    .await
}

#[tauri::command]
pub async fn get_animation_info(
    window: WebviewWindow,
    state: State<'_, Authority>,
    executor: State<'_, MediaExecutor>,
    request: Option<MediaRequest>,
    session_id: String,
    image_id: String,
) -> Result<crate::animation::AnimationInfo, String> {
    let op = operation(&state, &window, &session_id, vec![image_id], false, false)?;
    let path = source(&op)?;
    let key = Some(format!("animation-info:{path:?}"));
    super::scope(
        op,
        executor.execute(
            request,
            crate::media_executor::Priority::CurrentMetadata,
            key,
            move || crate::animation::get_animation_info_for_path(Path::new(&path)),
        ),
    )
    .await
}

#[tauri::command]
pub async fn get_animation_frame(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, Authority>,
    executor: State<'_, MediaExecutor>,
    request: Option<MediaRequest>,
    session_id: String,
    image_id: String,
    frame_index: usize,
) -> Result<GeneratedImageAsset, String> {
    let op = operation(&state, &window, &session_id, vec![image_id], false, false)?;
    let path = source(&op)?;
    let app_cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|error| format!("Failed to resolve cache dir: {error}"))?;
    let animation_cache_dir = app_cache_dir.join("animation-frames");
    let generation = crate::thumbnails::CacheGeneration::capture(&animation_cache_dir)?;
    let key = Some(format!("animation-frame:{}:{path:?}:{frame_index}", generation.epoch()));
    super::scope(
        op,
        executor.execute(
            request,
            crate::media_executor::Priority::CurrentPreview,
            key,
            move || {
                crate::animation::get_animation_frame_for_path_with_generation(
                    Path::new(&path),
                    frame_index,
                    &animation_cache_dir,
                    generation,
                )
            },
        ),
    )
    .await
}

#[tauri::command]
pub async fn search_folder_captions(
    window: WebviewWindow,
    state: State<'_, Authority>,
    session_id: String,
    query: String,
) -> Result<Vec<String>, String> {
    if query.len() > super::MAX_CAPTION_QUERY_BYTES {
        return Err("AUTHORITY_QUERY_TOO_LONG".to_string());
    }
    let state = state.inner().clone();
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || {
        state.search_folder_captions(&label, &session_id, &query)
    })
    .await
    .map_err(|error| format!("Caption search worker failed: {error}"))?
}
