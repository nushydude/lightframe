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
) -> Result<Operation, String> {
    let operation = Operation {
        authority: state.clone(),
        window: window.label().into(),
        session_id: session.into(),
        image_ids: images,
        write,
        destination: None,
        editor: None,
    };
    operation.validate()?;
    Ok(operation)
}
fn source(operation: &Operation) -> Result<String, String> {
    Ok(operation
        .authority
        .image(&operation.window, &operation.session_id, &operation.image_ids[0], operation.write)?
        .to_string_lossy()
        .into_owned())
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
    let cached = app
        .path()
        .app_cache_dir()
        .ok()
        .map(|cache| {
            crate::folder_index::read_folder_images(&crate::folder_index::index_root(&cache), root)
        })
        .unwrap_or_default();
    let candidates = if !folder || !cached.is_empty() {
        Some(cached.into_iter().map(|image| PathBuf::from(image.path)).collect())
    } else {
        None
    };
    let snapshot = state.open_at(window, &selected, folder, candidates, generation)?;
    super::history::record_opened_root(app, &snapshot);
    Ok(snapshot)
}
fn persist_snapshot(app: &AppHandle, snapshot: &Snapshot) {
    if let Ok(cache) = app.path().app_cache_dir() {
        let images: Vec<_> = snapshot.images.iter().map(|image| image.image.clone()).collect();
        let _ = crate::folder_index::write_folder_images(
            &crate::folder_index::index_root(&cache),
            Path::new(&snapshot.folder_path),
            &images,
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
pub fn get_folder_session(
    window: WebviewWindow,
    state: State<'_, Authority>,
    session_id: String,
) -> Result<Snapshot, String> {
    state.snapshot(window.label(), &session_id, false)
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
pub fn close_folder_session(
    window: WebviewWindow,
    state: State<'_, Authority>,
    session_id: String,
    discard_only: Option<bool>,
) -> Result<(), String> {
    let result = if discard_only.unwrap_or(false) {
        state.discard(window.label(), &session_id)
    } else {
        state.close(window.label(), &session_id)
    };
    if result.is_ok() {
        crate::folder_watcher::unwatch_folder_session(&session_id);
    }
    result
}
#[tauri::command]
pub fn take_startup_session(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, Authority>,
) -> Result<Option<Snapshot>, String> {
    if !state.take_startup(window.label())? {
        return Ok(None);
    }
    let mut arguments = std::env::args_os().skip(1);
    let Some(first) = arguments.next() else { return Ok(None) };
    let path = if first == "--folder" || first == "-f" {
        arguments.next().map(PathBuf::from)
    } else if !first.to_string_lossy().starts_with('-') {
        Some(PathBuf::from(first))
    } else {
        None
    };
    path.map(|path| {
        open_selected(
            &app,
            &state,
            window.label(),
            &path,
            path.is_dir(),
            state.begin_open(window.label())?,
        )
    })
    .transpose()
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
    let selected = tauri::async_runtime::spawn_blocking(move || {
        let _dialog = dialog;
        native_selection(&app, folder_path, true, "write images to this folder")
    })
    .await
    .map_err(|e| e.to_string())??;
    selected.map(|path| state.grant_directory(window.label(), &path)).transpose()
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
    let name = Path::new(&default_name)
        .file_name()
        .and_then(|v| v.to_str())
        .unwrap_or("export.png")
        .to_owned();
    let selected = tauri::async_runtime::spawn_blocking(move || {
        let _dialog = dialog;
        app.dialog().file().set_title("Save image copy").set_file_name(name).blocking_save_file()
    })
    .await
    .map_err(|e| e.to_string())?;
    selected
        .map(|path| {
            path.into_path()
                .map_err(|_| "AUTHORITY_PATH_UNAVAILABLE".into())
                .and_then(|path| state.grant_output(window.label(), &path))
        })
        .transpose()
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
    let selected = tauri::async_runtime::spawn_blocking(move || {
        let _dialog = dialog;
        native_selection(&app, application_path, false, "launch this external editor")
    })
    .await
    .map_err(|e| e.to_string())??;
    selected.map(|path| state.grant_editor(window.label(), &path)).transpose()
}

macro_rules! media_read {
    ($name:ident, $result:ty) => {
        #[tauri::command]
        pub async fn $name(
            window: WebviewWindow,
            state: State<'_, Authority>,
            executor: State<'_, MediaExecutor>,
            request: Option<MediaRequest>,
            session_id: String,
            image_id: String,
        ) -> Result<$result, String> {
            let op = operation(&state, &window, &session_id, vec![image_id], false)?;
            let path = source(&op)?;
            super::scope(op, legacy::$name(executor, request, path)).await
        }
    };
}
media_read!(get_image_metadata, legacy::ImageMetadata);
media_read!(get_image_caption, Option<legacy::ImageCaption>);
media_read!(get_embedded_comfy_metadata, legacy::EmbeddedComfyMetadata);
media_read!(get_exif_metadata, legacy::ExifData);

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
    let op = operation(&state, &window, &session_id, vec![image_id], false)?;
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
    let op = operation(&state, &window, &session_id, vec![image_id], false)?;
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
    let op = operation(&state, &window, &session_id, vec![image_id], false)?;
    let path = source(&op)?;
    let metadata = std::fs::metadata(&path).map_err(|e| e.to_string())?;
    let modified = metadata.modified().ok().map(|time| format!("{time:?}"));
    super::scope(
        op,
        legacy::get_thumbnail(app, executor, request, path, Some(metadata.len()), modified),
    )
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
    let op = operation(&state, &window, &session_id, vec![image_id], true)?;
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
    let op = operation(&state, &window, &session_id, vec![image_id], true)?;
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
    let op = operation(&state, &window, &session_id, vec![image_id], true)?;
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
    let mut op = operation(&state, &window, &session_id, vec![image_id], true)?;
    let path = source(&op)?;
    let output = state
        .destination(window.label(), &destination_grant_id, Some(&file_name), true)?
        .to_string_lossy()
        .into_owned();
    op.destination = Some((destination_grant_id, Some(file_name), true));
    super::scope(
        op,
        legacy::save_cropped_copy(executor, request, path, crop_rect, output, rotation_degrees),
    )
    .await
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
    let mut op = operation(&state, &window, &session_id, vec![image_id], true)?;
    let path = source(&op)?;
    let output = state
        .destination(window.label(), &destination_grant_id, Some(&file_name), true)?
        .to_string_lossy()
        .into_owned();
    op.destination = Some((destination_grant_id, Some(file_name), true));
    super::scope(
        op,
        legacy::save_scaled_copy(
            executor, request, path, output, width, height, smoothing, sharpening,
        ),
    )
    .await
}

#[tauri::command]
pub async fn move_to_trash(
    window: WebviewWindow,
    state: State<'_, Authority>,
    session_id: String,
    image_id: String,
) -> Result<(), String> {
    let op = operation(&state, &window, &session_id, vec![image_id], true)?;
    tauri::async_runtime::spawn_blocking(move || {
        op.run(|| trash::delete(source(&op)?).map_err(|e| e.to_string()))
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
    let mut op = operation(&state, &window, &session_id, image_ids, true)?;
    op.destination = Some((destination_grant_id.clone(), None, true));
    tauri::async_runtime::spawn_blocking(move || {
        op.run(|| {
            let paths = op
                .image_ids
                .iter()
                .map(|image| {
                    op.authority
                        .image(&op.window, &op.session_id, image, true)
                        .map(|p| p.to_string_lossy().into_owned())
                })
                .collect::<Result<Vec<_>, _>>()?;
            let destination = op
                .authority
                .destination(&op.window, &destination_grant_id, None, true)?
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
    let mut op = operation(&state, &window, &session_id, vec![image_id], true)?;
    op.editor = Some(external_editor_grant_id.clone());
    tauri::async_runtime::spawn_blocking(move || {
        op.run(|| {
            legacy::open_in_external_application_blocking(
                source(&op)?,
                op.authority
                    .editor(&op.window, &external_editor_grant_id)?
                    .to_string_lossy()
                    .into_owned(),
            )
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
    use tauri_plugin_opener::OpenerExt;
    let op = operation(&state, &window, &session_id, vec![image_id], true)?;
    tauri::async_runtime::spawn_blocking(move || {
        op.run(|| app.opener().reveal_item_in_dir(source(&op)?).map_err(|e| e.to_string()))
    })
    .await
    .map_err(|e| e.to_string())?
}
#[tauri::command]
pub fn watch_folder(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, Authority>,
    session_id: String,
    watch_id: String,
) -> Result<(), String> {
    let op = operation(&state, &window, &session_id, Vec::new(), true)?;
    crate::folder_watcher::watch_folder(
        app,
        state.root(window.label(), &session_id)?.to_string_lossy().into_owned(),
        watch_id,
        op,
    )
}
#[tauri::command]
pub fn unwatch_folder(window: WebviewWindow, watch_id: Option<String>) -> Result<(), String> {
    main_only(window.label())?;
    crate::folder_watcher::unwatch_folder(watch_id)
}
#[tauri::command]
pub async fn read_curation_metadata_for_paths(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, Authority>,
    session_id: String,
    image_ids: Vec<String>,
) -> Result<HashMap<String, crate::curation::ImageCuration>, String> {
    let op = operation(&state, &window, &session_id, image_ids, false)?;
    let paths = op
        .image_ids
        .iter()
        .map(|image| {
            state
                .image(window.label(), &session_id, image, false)
                .map(|p| p.to_string_lossy().into_owned())
        })
        .collect::<Result<Vec<_>, _>>()?;
    super::scope(op, legacy::read_curation_metadata_for_paths(app, paths)).await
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
    let op = operation(&state, &window, &session_id, vec![image_id], true)?;
    let path = source(&op)?;
    super::scope(op, legacy::write_image_curation(app, path, favorite, rating)).await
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
    let op = operation(
        &state,
        &window,
        &session_id,
        updates.iter().map(|u| u.image_id.clone()).collect(),
        true,
    )?;
    let updates = updates
        .into_iter()
        .map(|update| {
            Ok(crate::curation::ImageCurationUpdate {
                file_path: state
                    .image(window.label(), &session_id, &update.image_id, true)?
                    .to_string_lossy()
                    .into_owned(),
                favorite: update.favorite,
                rating: update.rating,
            })
        })
        .collect::<Result<Vec<_>, String>>()?;
    super::scope(op, legacy::write_image_curation_batch(app, updates)).await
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
    let selected = tauri::async_runtime::spawn_blocking(move || {
        let _dialog = dialog;
        app.dialog().file().set_file_name("lightframe-diagnostics.json").blocking_save_file()
    })
    .await
    .map_err(|e| e.to_string())?;
    let Some(selected) = selected else { return Ok(false) };
    let path = selected.into_path().map_err(|_| "AUTHORITY_PATH_UNAVAILABLE")?;
    let grant = state.grant_output(window.label(), &path)?;
    let name = path.file_name().and_then(|v| v.to_str()).ok_or("AUTHORITY_OUTPUT_NAME")?;
    state.write_approved_output(window.label(), &grant.grant_id, name, content.as_bytes())?;
    Ok(true)
}
