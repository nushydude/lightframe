mod ai;
mod animation;
mod atomic_file;
mod authority;
mod commands;
mod curation;
mod display_inhibition;
mod file_manager;
mod folder_index;
mod folder_watcher;
mod generated_cache_maintenance;
mod image_analysis;
mod image_metadata;
pub mod image_resource_policy;
mod logging;
mod media_executor;
mod media_protocol;
mod native_codecs;
mod path_normalization;
mod raw_preview;
mod startup_window;
mod thumbnails;
mod update_channels;
mod windows_jump_list;
mod windows_shortcuts;
mod xmp_sidecar;

use std::ffi::OsString;
use std::path::PathBuf;
use tauri::{Manager, State};

pub(crate) const ISOLATED_DATA_DIR_ENV: &str = "LIGHTFRAME_ISOLATED_DATA_DIR";

pub(crate) fn parse_isolated_data_dir(raw: Option<OsString>) -> Option<PathBuf> {
    let raw = raw?;
    if raw.to_string_lossy().trim().is_empty() {
        return None;
    }
    let path = PathBuf::from(raw);
    if !path.is_absolute() {
        return None;
    }
    Some(path)
}

pub(crate) fn resolve_isolated_data_dir_from_env() -> Option<PathBuf> {
    parse_isolated_data_dir(std::env::var_os(ISOLATED_DATA_DIR_ENV))
}

#[tauri::command]
fn acquire_slideshow_display_inhibition(
    window: tauri::WebviewWindow,
    inhibition: State<'_, display_inhibition::DisplayInhibition>,
) -> Result<(), String> {
    authority::main_only(window.label())?;
    inhibition.inner().acquire()
}

#[tauri::command]
fn release_slideshow_display_inhibition(
    window: tauri::WebviewWindow,
    inhibition: State<'_, display_inhibition::DisplayInhibition>,
) -> Result<(), String> {
    authority::main_only(window.label())?;
    inhibition.inner().release()
}

#[tauri::command]
async fn update_recent_folders_jump_list(
    app: tauri::AppHandle,
    window: tauri::WebviewWindow,
    recent_folders: Vec<commands::RecentFolder>,
) -> Result<Vec<String>, String> {
    authority::main_only(window.label())?;
    if app.config().identifier != "com.lightframe.app"
        || app.config().app.app_directories_override.is_some()
    {
        return Ok(Vec::new());
    }
    let Some(recent_folders) = authority::history::jump_list_entries(&app, recent_folders)? else {
        return Ok(Vec::new());
    };
    tauri::async_runtime::spawn_blocking(move || {
        windows_jump_list::update_recent_folders_jump_list(recent_folders)
    })
    .await
    .map_err(|error| format!("Recent folders Jump List worker failed: {error}"))?
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let isolated_data_dir = resolve_isolated_data_dir_from_env();
    let isolated_mode = isolated_data_dir.is_some();

    logging::init_early();
    logging::install_panic_hook();

    if !isolated_mode {
        if let Err(error) = windows_jump_list::set_process_app_user_model_id() {
            logging::warn!("startup", "Failed to set LightFrame AppUserModelID: {error}");
        }
    }

    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_process::init());

    #[cfg(desktop)]
    {
        builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    }

    let executor = media_executor::MediaExecutor::default();
    executor.install_global();
    builder
        .register_asynchronous_uri_scheme_protocol("lightframe-media", |ctx, request, responder| {
            media_protocol::handle_media_protocol_request(ctx, request, responder);
        })
        .manage(executor)
        .manage(authority::Authority::default())
        .manage(display_inhibition::DisplayInhibition::default())
        .manage(ai::job_manager::AiJobManager::default())
        .setup(|app| {
            logging::init_app_logging(app.handle());
            let settings = commands::read_settings_sync(app.handle()).unwrap_or_default();
            if let Some(main_window) = app.get_webview_window("main") {
                startup_window::restore_main_window_bounds(&main_window, &settings);
                let _ = main_window.show();
            }
            if let Ok(cache_dir) = app.path().app_cache_dir() {
                ai::model_manager::cleanup_pending_runtime_deletion(&cache_dir);
            }
            startup_window::spawn_cli_preview_prewarm(app.handle());
            if app.config().identifier == "com.lightframe.app"
                && app.config().app.app_directories_override.is_none()
            {
                windows_shortcuts::repair_lightframe_shortcuts_async(
                    app.path().app_cache_dir().ok(),
                );
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }

            if let tauri::WindowEvent::DragDrop(tauri::DragDropEvent::Drop { paths, .. }) = event {
                if let Some(path) = paths.first() {
                    let state = window.app_handle().state::<authority::Authority>();
                    let _ = state.queue_native_drop("main", path);
                }
            }

            if matches!(event, tauri::WindowEvent::CloseRequested { .. }) {
                // Signal cancellation to all workers BEFORE revoking authority,
                // and never block the Win32 UI thread on operation.write() or
                // watcher worker.join().
                if let Some(ai_jobs) =
                    window.app_handle().try_state::<ai::job_manager::AiJobManager>()
                {
                    ai_jobs.cancel_all_jobs();
                }
                ai::trim_idle_ai_caches();
                if let Some(executor) =
                    window.app_handle().try_state::<media_executor::MediaExecutor>()
                {
                    executor.shutdown();
                }
                folder_watcher::signal_unwatch_active_folder();
                let authority = window.app_handle().state::<authority::Authority>().inner().clone();
                authority.begin_revoke_window("main");
                let _ = std::thread::Builder::new()
                    .name("authority-revoke-drain".to_string())
                    .spawn(move || {
                        authority.drain_operations();
                    });
                if let Some(inhibition) =
                    window.app_handle().try_state::<display_inhibition::DisplayInhibition>()
                {
                    let _ = inhibition.inner().release();
                }
                if let Some(projector_window) = window.app_handle().get_webview_window("secondary")
                {
                    let _ = projector_window.close();
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            media_executor::cancel_media_request,
            media_executor::configure_media_executor,
            media_executor::get_media_executor_stats,
            authority::commands::open_folder_session,
            authority::commands::open_file_session,
            authority::commands::get_folder_session,
            authority::commands::get_session_image,
            authority::commands::refresh_folder_session,
            authority::commands::apply_folder_delta,
            authority::commands::close_folder_session,
            authority::commands::take_startup_session,
            authority::commands::consume_drop_session,
            authority::commands::grant_destination,
            authority::commands::grant_output,
            authority::commands::grant_external_editor,
            authority::commands::watch_folder,
            authority::commands::unwatch_folder,
            authority::commands::get_image_metadata,
            authority::commands::get_image_caption,
            authority::commands::get_embedded_comfy_metadata,
            commands::get_codec_health,
            commands::clear_generated_image_cache,
            commands::retry_native_codecs,
            commands::trim_idle_media_caches,
            commands::set_webview_memory_usage_target,
            authority::commands::get_preview_image,
            authority::commands::get_image_tile,
            commands::read_settings,
            commands::write_settings,
            commands::write_marked_selections,
            update_channels::check_update_channel,
            authority::commands::save_diagnostics_snapshot,
            authority::commands::read_curation_metadata_for_paths,
            authority::commands::write_image_curation,
            authority::commands::write_image_curation_batch,
            authority::commands::clear_image_curation,
            authority::commands::move_to_trash,
            authority::commands::restore_last_trashed_image,
            authority::commands::transfer_images_to_folder,
            authority::commands::copy_image_to_clipboard,
            authority::commands::open_in_external_application,
            authority::commands::reveal_image,
            authority::commands::reveal_folder,
            authority::commands::get_exif_metadata,
            authority::commands::save_rotated_image,
            authority::commands::save_cropped_copy,
            authority::commands::save_scaled_copy,
            authority::commands::overwrite_with_crop,
            authority::commands::get_thumbnail,
            authority::commands::get_thumbnail_metrics_batch,
            authority::commands::get_animation_info,
            authority::commands::get_animation_frame,
            authority::commands::search_folder_captions,
            ai::commands::get_ai_status,
            ai::commands::get_ai_jobs,
            ai::commands::cancel_ai_job,
            ai::commands::download_ai_model,
            ai::commands::delete_ai_model,
            ai::commands::clear_ai_embedding_cache,
            ai::commands::find_similar_images,
            ai::commands::search_images_by_text,
            ai::commands::extract_text_from_image,
            ai::commands::find_duplicate_clusters,
            ai::commands::auto_tag_images,
            ai::commands::rank_best_shots,
            ai::commands::detect_faces,
            ai::commands::suggest_smart_crops,
            ai::commands::remove_image_background,
            acquire_slideshow_display_inhibition,
            release_slideshow_display_inhibition,
            update_recent_folders_jump_list,
            logging::log_client_event,
            logging::get_diagnostics_logs,
            logging::open_logs_folder,
        ])
        .build({
            let mut context = tauri::generate_context!();
            if let Some(dir) = isolated_data_dir {
                let _ = std::fs::create_dir_all(&dir);
                context.config_mut().app.app_directories_override =
                    Some(tauri::utils::config::AppDirectoriesOverride::Root(dir));
            }
            context
        })
        .expect("error while building tauri application")
        .run(|app, event| {
            if matches!(event, tauri::RunEvent::Exit) {
                if let Some(ai_jobs) = app.try_state::<ai::job_manager::AiJobManager>() {
                    ai_jobs.cancel_all_jobs();
                }
                ai::trim_idle_ai_caches();
                app.state::<media_executor::MediaExecutor>().shutdown();
                folder_watcher::signal_unwatch_active_folder();
                app.state::<authority::Authority>().begin_revoke_window("main");
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_isolated_data_dir_accepts_only_non_empty_absolute_paths() {
        assert_eq!(parse_isolated_data_dir(None), None);
        assert_eq!(parse_isolated_data_dir(Some(OsString::from(""))), None);
        assert_eq!(parse_isolated_data_dir(Some(OsString::from("   \t  "))), None);
        assert_eq!(parse_isolated_data_dir(Some(OsString::from("relative/smoke-dir"))), None);

        let absolute = std::env::temp_dir().join("lightframe-isolated-smoke-test");
        assert_eq!(
            parse_isolated_data_dir(Some(absolute.clone().into_os_string())),
            Some(absolute)
        );
    }

    #[test]
    fn main_only_guard_allows_main_and_rejects_secondary_and_unknown_windows() {
        assert!(authority::main_only("main").is_ok());
        assert_eq!(authority::main_only("secondary").unwrap_err(), "AUTHORITY_WINDOW_DENIED");
        assert_eq!(authority::main_only("popup").unwrap_err(), "AUTHORITY_WINDOW_DENIED");
    }
}
