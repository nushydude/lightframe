//! Tauri IPC commands for LightFrame's CPU AI job manager, model manager, Find Similar Images,
//! and Natural-Language Semantic Search.

use super::auto_tags::run_auto_tag_job;
use super::best_shots::run_rank_best_shots_job;
use super::cutout::run_remove_background_job;
use super::duplicates::{clamp_duplicate_threshold, run_find_duplicates_job};
use super::embedding_cache::{clear_embedding_cache, embedding_cache_dir};
use super::faces::run_detect_faces_job;
use super::job_manager::{set_current_thread_below_normal, AiJobManager};
use super::model_manager::{
    delete_ai_models, download_missing_artifacts, get_ai_status as read_ai_status, is_ai_ready,
    is_cutout_ready, is_face_detection_ready, is_semantic_search_ready,
};
use super::ocr::run_extract_text_job;
use super::semantic_search::{normalize_semantic_query, run_semantic_search_job};
use super::similarity::run_find_similar_job;
use super::smart_crop::run_suggest_smart_crops_job;
use super::{AiJobKind, AiJobSnapshot, AiJobStartResponse, AiStatus};
use crate::authority::{main_only, Authority, Operation};
use crate::commands::cached_performance_mode;
use std::path::PathBuf;
use tauri::{AppHandle, Manager, State, WebviewWindow};

fn build_session_operation(
    authority: &Authority,
    window_label: &str,
    session_id: &str,
    image_ids: Vec<String>,
    write: bool,
) -> Operation {
    Operation {
        authority: authority.clone(),
        window: window_label.to_string(),
        session_id: session_id.to_string(),
        image_ids,
        write,
        sidecars: false,
        destination: None,
        editor: None,
    }
}

fn resolve_candidate_paths(
    authority: &Authority,
    window_label: &str,
    session_id: &str,
    candidate_image_ids: Option<Vec<String>>,
) -> Result<Vec<PathBuf>, String> {
    authority.resolve_session_image_paths(window_label, session_id, candidate_image_ids.as_deref())
}

#[tauri::command]
pub async fn get_ai_status(app: AppHandle, window: WebviewWindow) -> Result<AiStatus, String> {
    main_only(window.label())?;
    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("Failed to resolve app cache directory: {e}"))?;
    tauri::async_runtime::spawn_blocking(move || read_ai_status(&cache_dir))
        .await
        .map_err(|e| format!("AI status worker failed: {e}"))
}

#[tauri::command]
pub async fn get_ai_jobs(
    window: WebviewWindow,
    ai_jobs: State<'_, AiJobManager>,
) -> Result<Vec<AiJobSnapshot>, String> {
    main_only(window.label())?;
    Ok(ai_jobs.list_jobs())
}

#[tauri::command]
pub async fn cancel_ai_job(
    window: WebviewWindow,
    ai_jobs: State<'_, AiJobManager>,
    job_id: String,
) -> Result<bool, String> {
    main_only(window.label())?;
    Ok(ai_jobs.cancel_job(&job_id))
}

#[tauri::command]
pub async fn download_ai_model(
    app: AppHandle,
    window: WebviewWindow,
    ai_jobs: State<'_, AiJobManager>,
) -> Result<AiJobStartResponse, String> {
    main_only(window.label())?;
    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("Failed to resolve app cache directory: {e}"))?;

    let handle = ai_jobs.try_start_job(
        AiJobKind::DownloadModel,
        "Preparing download",
        100,
        None,
        None,
        None,
        Some(app.clone()),
    )?;
    let job_id = handle.job_id().to_string();

    std::thread::Builder::new()
        .name("lightframe-ai-download".to_string())
        .spawn(move || {
            set_current_thread_below_normal();
            download_missing_artifacts(&cache_dir, handle);
        })
        .map_err(|e| format!("Failed to spawn AI download thread: {e}"))?;

    Ok(AiJobStartResponse { job_id })
}

#[tauri::command]
pub async fn delete_ai_model(
    app: AppHandle,
    window: WebviewWindow,
    ai_jobs: State<'_, AiJobManager>,
) -> Result<AiStatus, String> {
    main_only(window.label())?;
    let maintenance_guard =
        ai_jobs.try_begin_maintenance("Cannot remove AI models while an AI job is running.")?;
    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("Failed to resolve app cache directory: {e}"))?;
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = maintenance_guard;
        delete_ai_models(&cache_dir)
    })
    .await
    .map_err(|e| format!("AI model delete worker failed: {e}"))?
}

#[tauri::command]
pub async fn clear_ai_embedding_cache(
    app: AppHandle,
    window: WebviewWindow,
    ai_jobs: State<'_, AiJobManager>,
) -> Result<AiStatus, String> {
    main_only(window.label())?;
    let maintenance_guard = ai_jobs
        .try_begin_maintenance("Cannot clear AI embedding cache while an AI job is running.")?;
    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("Failed to resolve app cache directory: {e}"))?;
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = maintenance_guard;
        clear_embedding_cache(&embedding_cache_dir(&cache_dir))?;
        Ok(read_ai_status(&cache_dir))
    })
    .await
    .map_err(|e| format!("AI cache clear worker failed: {e}"))?
}

#[tauri::command]
pub async fn find_similar_images(
    app: AppHandle,
    window: WebviewWindow,
    authority: State<'_, Authority>,
    ai_jobs: State<'_, AiJobManager>,
    session_id: String,
    target_image_id: String,
    candidate_image_ids: Option<Vec<String>>,
) -> Result<AiJobStartResponse, String> {
    main_only(window.label())?;
    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("Failed to resolve app cache directory: {e}"))?;

    let authority_clone = authority.inner().clone();
    let window_label = window.label().to_string();
    let session_id_clone = session_id.clone();
    let target_id_clone = target_image_id.clone();
    let cache_dir_check = cache_dir.clone();
    let (target_path, candidate_paths) = tauri::async_runtime::spawn_blocking(move || {
        if !is_ai_ready(&cache_dir_check) {
            return Err("AI_MODEL_NOT_INSTALLED".to_string());
        }
        let target_path =
            authority_clone.image(&window_label, &session_id_clone, &target_id_clone, false)?;
        let candidate_paths = resolve_candidate_paths(
            &authority_clone,
            &window_label,
            &session_id_clone,
            candidate_image_ids,
        )?;
        Ok((target_path, candidate_paths))
    })
    .await
    .map_err(|e| format!("AI similarity preparation worker failed: {e}"))??;

    let performance_mode = cached_performance_mode(&app);

    let operation = build_session_operation(
        authority.inner(),
        window.label(),
        &session_id,
        vec![target_image_id],
        false,
    );

    let handle = ai_jobs.try_start_job(
        AiJobKind::FindSimilar,
        "Preparing similarity scan",
        candidate_paths.len().max(1),
        Some(session_id),
        Some(target_path.to_string_lossy().into_owned()),
        None,
        Some(app.clone()),
    )?;
    let job_id = handle.job_id().to_string();

    std::thread::Builder::new()
        .name("lightframe-ai-similarity".to_string())
        .spawn(move || {
            set_current_thread_below_normal();
            run_find_similar_job(
                &cache_dir,
                target_path,
                candidate_paths,
                &performance_mode,
                Some(operation),
                handle,
            );
        })
        .map_err(|e| format!("Failed to spawn AI similarity thread: {e}"))?;

    Ok(AiJobStartResponse { job_id })
}

#[tauri::command]
pub async fn search_images_by_text(
    app: AppHandle,
    window: WebviewWindow,
    authority: State<'_, Authority>,
    ai_jobs: State<'_, AiJobManager>,
    session_id: String,
    query: String,
    candidate_image_ids: Option<Vec<String>>,
) -> Result<AiJobStartResponse, String> {
    main_only(window.label())?;
    let normalized_query = normalize_semantic_query(&query)?;
    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("Failed to resolve app cache directory: {e}"))?;

    let authority_clone = authority.inner().clone();
    let window_label = window.label().to_string();
    let session_id_clone = session_id.clone();
    let cache_dir_check = cache_dir.clone();
    let candidate_paths = tauri::async_runtime::spawn_blocking(move || {
        if !is_semantic_search_ready(&cache_dir_check) {
            return Err("AI_MODEL_NOT_INSTALLED".to_string());
        }
        resolve_candidate_paths(
            &authority_clone,
            &window_label,
            &session_id_clone,
            candidate_image_ids,
        )
    })
    .await
    .map_err(|e| format!("AI semantic search preparation worker failed: {e}"))??;

    let performance_mode = cached_performance_mode(&app);

    let operation =
        build_session_operation(authority.inner(), window.label(), &session_id, Vec::new(), false);

    let handle = ai_jobs.try_start_job(
        AiJobKind::SemanticSearch,
        "Encoding query",
        candidate_paths.len().max(1),
        Some(session_id),
        None,
        Some(normalized_query.clone()),
        Some(app.clone()),
    )?;
    let job_id = handle.job_id().to_string();

    std::thread::Builder::new()
        .name("lightframe-ai-semantic".to_string())
        .spawn(move || {
            set_current_thread_below_normal();
            run_semantic_search_job(
                &cache_dir,
                normalized_query,
                candidate_paths,
                &performance_mode,
                Some(operation),
                handle,
            );
        })
        .map_err(|e| format!("Failed to spawn AI semantic search thread: {e}"))?;

    Ok(AiJobStartResponse { job_id })
}

#[tauri::command]
pub async fn extract_text_from_image(
    app: AppHandle,
    window: WebviewWindow,
    authority: State<'_, Authority>,
    ai_jobs: State<'_, AiJobManager>,
    session_id: String,
    target_image_id: String,
) -> Result<AiJobStartResponse, String> {
    main_only(window.label())?;
    let authority_clone = authority.inner().clone();
    let window_label = window.label().to_string();
    let session_id_clone = session_id.clone();
    let target_id_clone = target_image_id.clone();
    let target_path = tauri::async_runtime::spawn_blocking(move || {
        authority_clone.image(&window_label, &session_id_clone, &target_id_clone, false)
    })
    .await
    .map_err(|e| format!("AI OCR preparation worker failed: {e}"))??;

    let operation = build_session_operation(
        authority.inner(),
        window.label(),
        &session_id,
        vec![target_image_id],
        false,
    );

    let handle = ai_jobs.try_start_job(
        AiJobKind::ExtractText,
        "Preparing text extraction",
        1,
        Some(session_id),
        Some(target_path.to_string_lossy().into_owned()),
        None,
        Some(app.clone()),
    )?;
    let job_id = handle.job_id().to_string();

    std::thread::Builder::new()
        .name("lightframe-ai-ocr".to_string())
        .spawn(move || {
            set_current_thread_below_normal();
            run_extract_text_job(target_path, Some(operation), handle);
        })
        .map_err(|e| format!("Failed to spawn AI OCR thread: {e}"))?;

    Ok(AiJobStartResponse { job_id })
}

#[tauri::command]
pub async fn find_duplicate_clusters(
    app: AppHandle,
    window: WebviewWindow,
    authority: State<'_, Authority>,
    ai_jobs: State<'_, AiJobManager>,
    session_id: String,
    candidate_image_ids: Option<Vec<String>>,
    min_similarity: Option<f32>,
) -> Result<AiJobStartResponse, String> {
    main_only(window.label())?;
    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("Failed to resolve app cache directory: {e}"))?;

    let authority_clone = authority.inner().clone();
    let window_label = window.label().to_string();
    let session_id_clone = session_id.clone();
    let cache_dir_check = cache_dir.clone();
    let candidate_paths = tauri::async_runtime::spawn_blocking(move || {
        if !is_ai_ready(&cache_dir_check) {
            return Err("AI_MODEL_NOT_INSTALLED".to_string());
        }
        resolve_candidate_paths(
            &authority_clone,
            &window_label,
            &session_id_clone,
            candidate_image_ids,
        )
    })
    .await
    .map_err(|e| format!("AI duplicate preparation worker failed: {e}"))??;

    let threshold = clamp_duplicate_threshold(min_similarity);
    let performance_mode = cached_performance_mode(&app);

    let operation =
        build_session_operation(authority.inner(), window.label(), &session_id, Vec::new(), false);

    let handle = ai_jobs.try_start_job(
        AiJobKind::FindDuplicates,
        "Preparing duplicate scan",
        candidate_paths.len().max(1),
        Some(session_id),
        None,
        None,
        Some(app.clone()),
    )?;
    let job_id = handle.job_id().to_string();

    std::thread::Builder::new()
        .name("lightframe-ai-duplicates".to_string())
        .spawn(move || {
            set_current_thread_below_normal();
            run_find_duplicates_job(
                &cache_dir,
                candidate_paths,
                threshold,
                &performance_mode,
                Some(operation),
                handle,
            );
        })
        .map_err(|e| format!("Failed to spawn AI duplicate scan thread: {e}"))?;

    Ok(AiJobStartResponse { job_id })
}

#[tauri::command]
pub async fn auto_tag_images(
    app: AppHandle,
    window: WebviewWindow,
    authority: State<'_, Authority>,
    ai_jobs: State<'_, AiJobManager>,
    session_id: String,
    candidate_image_ids: Option<Vec<String>>,
) -> Result<AiJobStartResponse, String> {
    main_only(window.label())?;
    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("Failed to resolve app cache directory: {e}"))?;

    let authority_clone = authority.inner().clone();
    let window_label = window.label().to_string();
    let session_id_clone = session_id.clone();
    let cache_dir_check = cache_dir.clone();
    let candidate_paths = tauri::async_runtime::spawn_blocking(move || {
        if !is_semantic_search_ready(&cache_dir_check) {
            return Err("AI_MODEL_NOT_INSTALLED".to_string());
        }
        resolve_candidate_paths(
            &authority_clone,
            &window_label,
            &session_id_clone,
            candidate_image_ids,
        )
    })
    .await
    .map_err(|e| format!("AI auto-tag preparation worker failed: {e}"))??;

    let performance_mode = cached_performance_mode(&app);

    let operation =
        build_session_operation(authority.inner(), window.label(), &session_id, Vec::new(), false);

    let handle = ai_jobs.try_start_job(
        AiJobKind::AutoTag,
        "Encoding category labels",
        candidate_paths.len().max(1),
        Some(session_id),
        None,
        None,
        Some(app.clone()),
    )?;
    let job_id = handle.job_id().to_string();

    std::thread::Builder::new()
        .name("lightframe-ai-autotag".to_string())
        .spawn(move || {
            set_current_thread_below_normal();
            run_auto_tag_job(
                &cache_dir,
                candidate_paths,
                &performance_mode,
                Some(operation),
                handle,
            );
        })
        .map_err(|e| format!("Failed to spawn AI auto-tagging thread: {e}"))?;

    Ok(AiJobStartResponse { job_id })
}

#[tauri::command]
pub async fn rank_best_shots(
    app: AppHandle,
    window: WebviewWindow,
    authority: State<'_, Authority>,
    ai_jobs: State<'_, AiJobManager>,
    session_id: String,
    candidate_image_ids: Option<Vec<String>>,
) -> Result<AiJobStartResponse, String> {
    main_only(window.label())?;
    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("Failed to resolve app cache directory: {e}"))?;

    let authority_clone = authority.inner().clone();
    let window_label = window.label().to_string();
    let session_id_clone = session_id.clone();
    let cache_dir_check = cache_dir.clone();
    let candidate_paths = tauri::async_runtime::spawn_blocking(move || {
        if !is_semantic_search_ready(&cache_dir_check) {
            return Err("AI_MODEL_NOT_INSTALLED".to_string());
        }
        resolve_candidate_paths(
            &authority_clone,
            &window_label,
            &session_id_clone,
            candidate_image_ids,
        )
    })
    .await
    .map_err(|e| format!("AI best-shot preparation worker failed: {e}"))??;

    let performance_mode = cached_performance_mode(&app);

    let operation =
        build_session_operation(authority.inner(), window.label(), &session_id, Vec::new(), false);

    let handle = ai_jobs.try_start_job(
        AiJobKind::RankBestShots,
        "Preparing aesthetic rubric",
        candidate_paths.len().max(1),
        Some(session_id),
        None,
        None,
        Some(app.clone()),
    )?;
    let job_id = handle.job_id().to_string();

    std::thread::Builder::new()
        .name("lightframe-ai-best-shots".to_string())
        .spawn(move || {
            set_current_thread_below_normal();
            run_rank_best_shots_job(
                &cache_dir,
                candidate_paths,
                &performance_mode,
                Some(operation),
                handle,
            );
        })
        .map_err(|e| format!("Failed to spawn AI best shot ranking thread: {e}"))?;

    Ok(AiJobStartResponse { job_id })
}

#[tauri::command]
pub async fn detect_faces(
    app: AppHandle,
    window: WebviewWindow,
    authority: State<'_, Authority>,
    ai_jobs: State<'_, AiJobManager>,
    session_id: String,
    candidate_image_ids: Option<Vec<String>>,
) -> Result<AiJobStartResponse, String> {
    main_only(window.label())?;
    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("Failed to resolve app cache directory: {e}"))?;

    let authority_clone = authority.inner().clone();
    let window_label = window.label().to_string();
    let session_id_clone = session_id.clone();
    let cache_dir_check = cache_dir.clone();
    let candidate_paths = tauri::async_runtime::spawn_blocking(move || {
        if !is_face_detection_ready(&cache_dir_check) {
            return Err("AI_MODEL_NOT_INSTALLED".to_string());
        }
        resolve_candidate_paths(
            &authority_clone,
            &window_label,
            &session_id_clone,
            candidate_image_ids,
        )
    })
    .await
    .map_err(|e| format!("AI face detection preparation worker failed: {e}"))??;

    let performance_mode = cached_performance_mode(&app);

    let operation =
        build_session_operation(authority.inner(), window.label(), &session_id, Vec::new(), false);

    let handle = ai_jobs.try_start_job(
        AiJobKind::DetectFaces,
        "Preparing face detection",
        candidate_paths.len().max(1),
        Some(session_id),
        None,
        None,
        Some(app.clone()),
    )?;
    let job_id = handle.job_id().to_string();

    std::thread::Builder::new()
        .name("lightframe-ai-faces".to_string())
        .spawn(move || {
            set_current_thread_below_normal();
            run_detect_faces_job(
                &cache_dir,
                candidate_paths,
                &performance_mode,
                Some(operation),
                handle,
            );
        })
        .map_err(|e| format!("Failed to spawn AI face detection thread: {e}"))?;

    Ok(AiJobStartResponse { job_id })
}

#[tauri::command]
pub async fn suggest_smart_crops(
    app: AppHandle,
    window: WebviewWindow,
    authority: State<'_, Authority>,
    ai_jobs: State<'_, AiJobManager>,
    session_id: String,
    target_image_id: String,
) -> Result<AiJobStartResponse, String> {
    main_only(window.label())?;
    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("Failed to resolve app cache directory: {e}"))?;

    let authority_clone = authority.inner().clone();
    let window_label = window.label().to_string();
    let session_id_clone = session_id.clone();
    let target_id_clone = target_image_id.clone();
    let target_path = tauri::async_runtime::spawn_blocking(move || {
        authority_clone.image(&window_label, &session_id_clone, &target_id_clone, false)
    })
    .await
    .map_err(|e| format!("AI smart crop preparation worker failed: {e}"))??;

    let performance_mode = cached_performance_mode(&app);

    let operation = build_session_operation(
        authority.inner(),
        window.label(),
        &session_id,
        vec![target_image_id],
        false,
    );

    let handle = ai_jobs.try_start_job(
        AiJobKind::SuggestSmartCrops,
        "Analyzing composition",
        1,
        Some(session_id),
        Some(target_path.to_string_lossy().into_owned()),
        None,
        Some(app.clone()),
    )?;
    let job_id = handle.job_id().to_string();

    std::thread::Builder::new()
        .name("lightframe-ai-smart-crop".to_string())
        .spawn(move || {
            set_current_thread_below_normal();
            run_suggest_smart_crops_job(
                &cache_dir,
                target_path,
                &performance_mode,
                Some(operation),
                handle,
            );
        })
        .map_err(|e| format!("Failed to spawn AI smart crop thread: {e}"))?;

    Ok(AiJobStartResponse { job_id })
}

#[tauri::command]
pub async fn remove_image_background(
    app: AppHandle,
    window: WebviewWindow,
    authority: State<'_, Authority>,
    ai_jobs: State<'_, AiJobManager>,
    session_id: String,
    target_image_id: String,
) -> Result<AiJobStartResponse, String> {
    main_only(window.label())?;
    let cache_dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("Failed to resolve app cache directory: {e}"))?;

    let authority_clone = authority.inner().clone();
    let window_label = window.label().to_string();
    let session_id_clone = session_id.clone();
    let target_id_clone = target_image_id.clone();
    let cache_dir_check = cache_dir.clone();
    let target_path = tauri::async_runtime::spawn_blocking(move || {
        if !is_cutout_ready(&cache_dir_check) {
            return Err("AI_MODEL_NOT_INSTALLED".to_string());
        }
        authority_clone.image(&window_label, &session_id_clone, &target_id_clone, true)
    })
    .await
    .map_err(|e| format!("AI cutout preparation worker failed: {e}"))??;

    let performance_mode = cached_performance_mode(&app);

    let operation = build_session_operation(
        authority.inner(),
        window.label(),
        &session_id,
        vec![target_image_id],
        true,
    );

    let handle = ai_jobs.try_start_job(
        AiJobKind::RemoveBackground,
        "Preparing subject cutout",
        4,
        Some(session_id),
        Some(target_path.to_string_lossy().into_owned()),
        None,
        Some(app.clone()),
    )?;
    let job_id = handle.job_id().to_string();

    std::thread::Builder::new()
        .name("lightframe-ai-cutout".to_string())
        .spawn(move || {
            set_current_thread_below_normal();
            run_remove_background_job(
                &cache_dir,
                target_path,
                &performance_mode,
                Some(operation),
                handle,
            );
        })
        .map_err(|e| format!("Failed to spawn AI subject cutout thread: {e}"))?;

    Ok(AiJobStartResponse { job_id })
}
