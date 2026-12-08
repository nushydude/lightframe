//! On-demand CPU AI model & ONNX Runtime shared-library manager.
//! Zero neural weights or runtime binaries are bundled in the installer.
//! Artifacts are downloaded on demand into `<app_cache_dir>/ai-models/` with
//! streaming progress, cooperative cancellation, SHA-256 verification, and atomic placement.

use super::embedding_cache::{embedding_cache_dir, embedding_cache_stats};
use super::job_manager::AiJobHandle;
use super::AiStatus;
use crate::atomic_file::{build_unique_sibling_path, replace_file_safely};
use sha2::{Digest, Sha256};
use std::fmt::Write as _;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

pub const DEFAULT_MODEL_ID: &str = "clip-vit-base-patch32-int8";
pub const DEFAULT_MODEL_NAME: &str = "CLIP ViT-B/32 Vision + Text (INT8 CPU)";
pub const MODEL_FILE_NAME: &str = "vision_model_quantized.onnx";
pub const TEXT_MODEL_FILE_NAME: &str = "text_model_quantized.onnx";
pub const TOKENIZER_FILE_NAME: &str = "clip_tokenizer.json";
pub const FACE_MODEL_FILE_NAME: &str = "face_detection_yunet_2023mar.onnx";
pub const CUTOUT_MODEL_FILE_NAME: &str = "u2netp.onnx";

#[cfg(target_os = "windows")]
pub const RUNTIME_LIB_FILE_NAME: &str = "onnxruntime.dll";
#[cfg(target_os = "macos")]
pub const RUNTIME_LIB_FILE_NAME: &str = "libonnxruntime.dylib";
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
pub const RUNTIME_LIB_FILE_NAME: &str = "libonnxruntime.so";

const DOWNLOAD_CHUNK_BYTES: usize = 64 * 1024;
const MAX_ARTIFACT_BYTES: u64 = 512 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AiArtifactSpec {
    pub id: &'static str,
    pub display_name: &'static str,
    pub url: &'static str,
    pub target_filename: &'static str,
    pub expected_sha256: &'static str,
    pub expected_bytes: u64,
    pub archive_member_suffix: Option<&'static str>,
}

pub fn vision_model_spec() -> AiArtifactSpec {
    AiArtifactSpec {
        id: DEFAULT_MODEL_ID,
        display_name: "CLIP ViT-B/32 Vision (INT8 CPU)",
        url: "https://huggingface.co/Xenova/clip-vit-base-patch32/resolve/main/onnx/vision_model_quantized.onnx",
        target_filename: MODEL_FILE_NAME,
        expected_sha256: "583fd1110a514667812fee7d684952aaf82a99b959760c8d7dca7e0ab9839299",
        expected_bytes: 89_117_001,
        archive_member_suffix: None,
    }
}

pub fn text_model_spec() -> AiArtifactSpec {
    AiArtifactSpec {
        id: "clip-vit-base-patch32-text-int8",
        display_name: "CLIP ViT-B/32 Text (INT8 CPU)",
        url: "https://huggingface.co/Xenova/clip-vit-base-patch32/resolve/main/onnx/text_model_quantized.onnx",
        target_filename: TEXT_MODEL_FILE_NAME,
        expected_sha256: "73baab855d406190da9faa498cfedf65f15cf309f4cc7385b7b032e6d08e5c3a",
        expected_bytes: 64_504_507,
        archive_member_suffix: None,
    }
}

pub fn tokenizer_spec() -> AiArtifactSpec {
    AiArtifactSpec {
        id: "clip-vit-base-patch32-tokenizer",
        display_name: "CLIP ViT-B/32 Tokenizer",
        url: "https://huggingface.co/Xenova/clip-vit-base-patch32/resolve/main/tokenizer.json",
        target_filename: TOKENIZER_FILE_NAME,
        expected_sha256: "f7f3b7af117d467b58374797691a6438d3e6b9e9cef800dfd5dced7f697a90cd",
        expected_bytes: 2_224_119,
        archive_member_suffix: None,
    }
}

pub fn face_model_spec() -> AiArtifactSpec {
    AiArtifactSpec {
        id: "yunet-face-detection-2023mar",
        display_name: "YuNet Face Detector (ONNX CPU)",
        url: "https://huggingface.co/opencv/face_detection_yunet/resolve/main/face_detection_yunet_2023mar.onnx",
        target_filename: FACE_MODEL_FILE_NAME,
        expected_sha256: "8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4",
        expected_bytes: 232_589,
        archive_member_suffix: None,
    }
}

pub fn cutout_model_spec() -> AiArtifactSpec {
    AiArtifactSpec {
        id: "u2netp-subject-cutout",
        display_name: "U2-Net-p Subject Cutout (ONNX CPU)",
        url: "https://github.com/danielgatis/rembg/releases/download/v0.0.0/u2netp.onnx",
        target_filename: CUTOUT_MODEL_FILE_NAME,
        expected_sha256: "309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8",
        expected_bytes: 4_574_861,
        archive_member_suffix: None,
    }
}

pub fn runtime_library_spec() -> Option<AiArtifactSpec> {
    #[cfg(all(target_os = "windows", target_arch = "x86_64"))]
    {
        Some(AiArtifactSpec {
            id: "onnxruntime-win-x64-1.21.0",
            display_name: "ONNX Runtime CPU (Windows x64)",
            url: "https://github.com/microsoft/onnxruntime/releases/download/v1.21.0/onnxruntime-win-x64-1.21.0.zip",
            target_filename: RUNTIME_LIB_FILE_NAME,
            expected_sha256: "5c07bb2805cd666dda75fa9bfa60e75f2f90d478b952298dd9d55c00740d81bf",
            expected_bytes: 28_500_000,
            archive_member_suffix: Some("/lib/onnxruntime.dll"),
        })
    }
    #[cfg(not(all(target_os = "windows", target_arch = "x86_64")))]
    {
        None
    }
}

pub fn ai_models_dir(app_cache_dir: &Path) -> PathBuf {
    app_cache_dir.join("ai-models")
}

pub fn model_file_path(app_cache_dir: &Path) -> PathBuf {
    ai_models_dir(app_cache_dir).join(MODEL_FILE_NAME)
}

pub fn text_model_file_path(app_cache_dir: &Path) -> PathBuf {
    ai_models_dir(app_cache_dir).join(TEXT_MODEL_FILE_NAME)
}

pub fn tokenizer_file_path(app_cache_dir: &Path) -> PathBuf {
    ai_models_dir(app_cache_dir).join(TOKENIZER_FILE_NAME)
}

pub fn face_model_file_path(app_cache_dir: &Path) -> PathBuf {
    ai_models_dir(app_cache_dir).join(FACE_MODEL_FILE_NAME)
}

pub fn cutout_model_file_path(app_cache_dir: &Path) -> PathBuf {
    ai_models_dir(app_cache_dir).join(CUTOUT_MODEL_FILE_NAME)
}

pub fn runtime_file_path(app_cache_dir: &Path) -> PathBuf {
    ai_models_dir(app_cache_dir).join(RUNTIME_LIB_FILE_NAME)
}

fn is_non_empty_file(path: &Path) -> bool {
    fs::metadata(path).ok().is_some_and(|meta| meta.is_file() && meta.len() > 0)
}

/// Fast readiness check inspecting only the vision model and runtime files without walking caches.
pub fn is_ai_ready(app_cache_dir: &Path) -> bool {
    is_non_empty_file(&model_file_path(app_cache_dir))
        && is_non_empty_file(&runtime_file_path(app_cache_dir))
}

/// Fast readiness check for natural-language semantic search (vision + text + tokenizer + runtime).
pub fn is_semantic_search_ready(app_cache_dir: &Path) -> bool {
    is_ai_ready(app_cache_dir)
        && is_non_empty_file(&text_model_file_path(app_cache_dir))
        && is_non_empty_file(&tokenizer_file_path(app_cache_dir))
}

/// Fast readiness check for CPU face detection (YuNet model + ONNX Runtime).
pub fn is_face_detection_ready(app_cache_dir: &Path) -> bool {
    is_non_empty_file(&face_model_file_path(app_cache_dir))
        && is_non_empty_file(&runtime_file_path(app_cache_dir))
}

/// Fast readiness check for CPU subject cutout (U2-Net-p model + ONNX Runtime).
pub fn is_cutout_ready(app_cache_dir: &Path) -> bool {
    is_non_empty_file(&cutout_model_file_path(app_cache_dir))
        && is_non_empty_file(&runtime_file_path(app_cache_dir))
}

pub fn get_ai_status(app_cache_dir: &Path) -> AiStatus {
    let model_path = model_file_path(app_cache_dir);
    let text_model_path = text_model_file_path(app_cache_dir);
    let tokenizer_path = tokenizer_file_path(app_cache_dir);
    let face_model_path = face_model_file_path(app_cache_dir);
    let cutout_model_path = cutout_model_file_path(app_cache_dir);
    let runtime_path = runtime_file_path(app_cache_dir);

    let vision_size_bytes =
        fs::metadata(&model_path).ok().filter(|m| m.is_file()).map_or(0, |m| m.len());
    let text_size_bytes =
        fs::metadata(&text_model_path).ok().filter(|m| m.is_file()).map_or(0, |m| m.len());
    let tokenizer_size_bytes =
        fs::metadata(&tokenizer_path).ok().filter(|m| m.is_file()).map_or(0, |m| m.len());
    let face_size_bytes =
        fs::metadata(&face_model_path).ok().filter(|m| m.is_file()).map_or(0, |m| m.len());
    let cutout_size_bytes =
        fs::metadata(&cutout_model_path).ok().filter(|m| m.is_file()).map_or(0, |m| m.len());
    let runtime_size_bytes =
        fs::metadata(&runtime_path).ok().filter(|m| m.is_file()).map_or(0, |m| m.len());

    let model_installed = vision_size_bytes > 0;
    let text_model_installed = text_size_bytes > 0;
    let tokenizer_installed = tokenizer_size_bytes > 0;
    let face_model_installed = face_size_bytes > 0;
    let cutout_model_installed = cutout_size_bytes > 0;
    let runtime_installed = runtime_size_bytes > 0;
    let model_size_bytes = vision_size_bytes
        .saturating_add(text_size_bytes)
        .saturating_add(tokenizer_size_bytes)
        .saturating_add(face_size_bytes)
        .saturating_add(cutout_size_bytes);

    let emb_stats = embedding_cache_stats(&embedding_cache_dir(app_cache_dir));
    let vision_spec = vision_model_spec();
    let text_spec = text_model_spec();
    let tok_spec = tokenizer_spec();
    let face_spec = face_model_spec();
    let cutout_spec = cutout_model_spec();
    let runtime_spec = runtime_library_spec();
    let expected_download_bytes = vision_spec
        .expected_bytes
        .saturating_add(text_spec.expected_bytes)
        .saturating_add(tok_spec.expected_bytes)
        .saturating_add(face_spec.expected_bytes)
        .saturating_add(cutout_spec.expected_bytes)
        .saturating_add(runtime_spec.as_ref().map_or(0, |spec| spec.expected_bytes));

    AiStatus {
        ready: model_installed && runtime_installed,
        semantic_search_ready: model_installed
            && text_model_installed
            && tokenizer_installed
            && runtime_installed,
        face_detection_ready: face_model_installed && runtime_installed,
        cutout_ready: cutout_model_installed && runtime_installed,
        model_installed,
        text_model_installed,
        tokenizer_installed,
        face_model_installed,
        cutout_model_installed,
        runtime_installed,
        model_id: DEFAULT_MODEL_ID.to_string(),
        model_name: DEFAULT_MODEL_NAME.to_string(),
        model_path: model_installed.then(|| model_path.to_string_lossy().into_owned()),
        runtime_path: runtime_installed.then(|| runtime_path.to_string_lossy().into_owned()),
        model_size_bytes,
        runtime_size_bytes,
        expected_download_bytes,
        embedding_cache_size_bytes: emb_stats.total_bytes,
        embedding_cache_entries: emb_stats.entry_count,
        total_disk_usage_bytes: model_size_bytes
            .saturating_add(runtime_size_bytes)
            .saturating_add(emb_stats.total_bytes),
        execution_provider: "CPU".to_string(),
        platform_supported: runtime_spec.is_some() || runtime_installed,
    }
}

pub fn compute_file_sha256(path: &Path) -> Result<String, String> {
    let mut file = File::open(path)
        .map_err(|e| format!("Failed to open '{}' for hashing: {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let read = file
            .read(&mut buf)
            .map_err(|e| format!("Failed to read '{}' for hashing: {e}", path.display()))?;
        if read == 0 {
            break;
        }
        hasher.update(&buf[..read]);
    }
    let digest = hasher.finalize();
    let mut hex = String::with_capacity(64);
    for byte in digest {
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Ok(hex)
}

pub fn verify_file_sha256(path: &Path, expected_hex: &str) -> Result<String, String> {
    let actual = compute_file_sha256(path)?;
    if !actual.eq_ignore_ascii_case(expected_hex.trim()) {
        return Err(format!(
            "SHA-256 verification failed for '{}': expected {}, got {}",
            path.display(),
            expected_hex.trim(),
            actual
        ));
    }
    Ok(actual)
}

fn create_temp_sibling(destination: &Path, label: &str) -> Result<(PathBuf, File), String> {
    let parent = destination
        .parent()
        .ok_or_else(|| "Artifact destination must have a parent directory".to_string())?;
    fs::create_dir_all(parent)
        .map_err(|e| format!("Failed to create AI models directory '{}': {e}", parent.display()))?;

    loop {
        let candidate = build_unique_sibling_path(destination, label)?;
        match OpenOptions::new().write(true).create_new(true).open(&candidate) {
            Ok(file) => return Ok((candidate, file)),
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(err) => return Err(format!("Failed to create temporary artifact file: {err}")),
        }
    }
}

fn finalize_atomic(temp_path: &Path, destination: &Path) -> Result<(), String> {
    if destination.exists() {
        replace_file_safely(temp_path, destination)
    } else {
        fs::rename(temp_path, destination).map_err(|err| {
            let _ = fs::remove_file(temp_path);
            format!("Failed to finalize AI artifact '{}': {err}", destination.display())
        })
    }
}

/// Streams bytes from `reader` into a temp file, checking `cancel_flag` between chunks,
/// verifying the SHA-256 digest, and placing the artifact (or extracted zip member) atomically.
pub fn stream_verify_and_install_from_reader<R: Read>(
    reader: &mut R,
    destination: &Path,
    expected_sha256: &str,
    archive_member_suffix: Option<&str>,
    cancel_flag: &AtomicBool,
    mut on_progress: impl FnMut(u64),
) -> Result<u64, String> {
    let (download_temp, mut temp_file) = create_temp_sibling(destination, "lightframe-ai-dl")?;
    let mut buf = vec![0u8; DOWNLOAD_CHUNK_BYTES];
    let mut downloaded: u64 = 0;

    let stream_res = (|| -> Result<(), String> {
        loop {
            if cancel_flag.load(Ordering::SeqCst) {
                return Err("AI_JOB_CANCELLED".to_string());
            }
            let n = reader.read(&mut buf).map_err(|e| format!("Download read interrupted: {e}"))?;
            if n == 0 {
                break;
            }
            downloaded = downloaded.saturating_add(n as u64);
            if downloaded > MAX_ARTIFACT_BYTES {
                return Err("Downloaded AI artifact exceeds safe size limit".to_string());
            }
            temp_file
                .write_all(&buf[..n])
                .map_err(|e| format!("Failed to write AI artifact chunk: {e}"))?;
            on_progress(downloaded);
        }
        temp_file.sync_all().map_err(|e| format!("Failed to sync downloaded AI artifact: {e}"))
    })();
    drop(temp_file);

    if let Err(err) = stream_res {
        let _ = fs::remove_file(&download_temp);
        return Err(err);
    }

    if let Err(err) = verify_file_sha256(&download_temp, expected_sha256) {
        let _ = fs::remove_file(&download_temp);
        return Err(err);
    }

    if let Some(member_suffix) = archive_member_suffix {
        let extract_res =
            extract_zip_member_atomically(&download_temp, member_suffix, destination, cancel_flag);
        let _ = fs::remove_file(&download_temp);
        extract_res?;
    } else {
        finalize_atomic(&download_temp, destination)?;
    }

    Ok(downloaded)
}

pub fn extract_zip_member_atomically(
    zip_path: &Path,
    member_suffix: &str,
    destination: &Path,
    cancel_flag: &AtomicBool,
) -> Result<u64, String> {
    let file = File::open(zip_path).map_err(|e| format!("Failed to open runtime archive: {e}"))?;
    let mut archive = zip::ZipArchive::new(file)
        .map_err(|e| format!("Failed to read runtime zip archive: {e}"))?;

    let suffix_lower = member_suffix.to_ascii_lowercase();
    let mut target_index = None;
    for i in 0..archive.len() {
        let entry =
            archive.by_index(i).map_err(|e| format!("Failed to inspect zip entry {i}: {e}"))?;
        let entry_name =
            entry.name().map_err(|e| format!("Failed to read zip entry name {i}: {e}"))?;
        let normalized = entry_name.replace('\\', "/").to_ascii_lowercase();
        if normalized.ends_with(&suffix_lower) {
            target_index = Some(i);
            break;
        }
    }

    let index = target_index.ok_or_else(|| {
        format!("Runtime archive did not contain expected library '{member_suffix}'")
    })?;
    let mut entry = archive
        .by_index(index)
        .map_err(|e| format!("Failed to open runtime archive entry: {e}"))?;

    let (extract_temp, mut out_file) = create_temp_sibling(destination, "lightframe-ai-extract")?;
    let mut buf = vec![0u8; DOWNLOAD_CHUNK_BYTES];
    let mut written: u64 = 0;

    let copy_res = (|| -> Result<(), String> {
        loop {
            if cancel_flag.load(Ordering::SeqCst) {
                return Err("AI_JOB_CANCELLED".to_string());
            }
            let n = entry
                .read(&mut buf)
                .map_err(|e| format!("Failed reading runtime archive entry: {e}"))?;
            if n == 0 {
                break;
            }
            written = written.saturating_add(n as u64);
            if written > MAX_ARTIFACT_BYTES {
                return Err("Extracted runtime library exceeds safe size limit".to_string());
            }
            out_file
                .write_all(&buf[..n])
                .map_err(|e| format!("Failed writing extracted runtime library: {e}"))?;
        }
        out_file.sync_all().map_err(|e| format!("Failed syncing extracted runtime library: {e}"))
    })();
    drop(out_file);

    if let Err(err) = copy_res {
        let _ = fs::remove_file(&extract_temp);
        return Err(err);
    }

    finalize_atomic(&extract_temp, destination)?;
    Ok(written)
}

fn download_single_artifact(
    spec: &AiArtifactSpec,
    destination: &Path,
    handle: &AiJobHandle,
    base_bytes: u64,
    total_bytes: u64,
) -> Result<u64, String> {
    if handle.is_cancelled() {
        return Err("AI_JOB_CANCELLED".to_string());
    }
    let config = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_secs(600)))
        .timeout_connect(Some(Duration::from_secs(30)))
        .build();
    let agent: ureq::Agent = config.into();
    let response = agent
        .get(spec.url)
        .header("User-Agent", "LightFrame-CPU-AI")
        .call()
        .map_err(|e| format!("Failed to download {}: {e}", spec.display_name))?;

    let cancel_flag = handle.cancel_flag();
    let mut reader = response.into_body().into_reader();
    let mut last_reported_mb = 0u64;
    let phase_label = format!("Downloading {}", spec.display_name);

    stream_verify_and_install_from_reader(
        &mut reader,
        destination,
        spec.expected_sha256,
        spec.archive_member_suffix,
        &cancel_flag,
        |artifact_bytes| {
            let overall = base_bytes.saturating_add(artifact_bytes);
            let mb = overall / (512 * 1024);
            if mb > last_reported_mb {
                last_reported_mb = mb;
                let completed_kb = (overall / 1024) as usize;
                let total_kb = (total_bytes.max(overall) / 1024).max(1) as usize;
                handle.update_progress(
                    phase_label.clone(),
                    completed_kb,
                    total_kb,
                    Some(format!(
                        "{:.1} / {:.1} MB",
                        overall as f64 / (1024.0 * 1024.0),
                        total_bytes.max(overall) as f64 / (1024.0 * 1024.0)
                    )),
                );
            }
        },
    )
}

/// Downloads any missing AI model / tokenizer / ONNX Runtime artifacts with progress & SHA-256 verification.
pub fn download_missing_artifacts(app_cache_dir: &Path, handle: AiJobHandle) {
    let status = get_ai_status(app_cache_dir);
    let vision_spec = vision_model_spec();
    let text_spec = text_model_spec();
    let tok_spec = tokenizer_spec();
    let face_spec = face_model_spec();
    let cutout_spec = cutout_model_spec();
    let runtime_spec = runtime_library_spec();

    if !status.runtime_installed && runtime_spec.is_none() {
        handle.finish_failed(
            "Automatic ONNX Runtime download is currently only configured for Windows x64.",
        );
        return;
    }

    let mut plan: Vec<(AiArtifactSpec, PathBuf)> = Vec::new();
    if !status.runtime_installed {
        if let Some(spec) = runtime_spec {
            plan.push((spec, runtime_file_path(app_cache_dir)));
        }
    }
    if !status.model_installed {
        plan.push((vision_spec, model_file_path(app_cache_dir)));
    }
    if !status.text_model_installed {
        plan.push((text_spec, text_model_file_path(app_cache_dir)));
    }
    if !status.tokenizer_installed {
        plan.push((tok_spec, tokenizer_file_path(app_cache_dir)));
    }
    if !status.face_model_installed {
        plan.push((face_spec, face_model_file_path(app_cache_dir)));
    }
    if !status.cutout_model_installed {
        plan.push((cutout_spec, cutout_model_file_path(app_cache_dir)));
    }

    if plan.is_empty() {
        handle.finish_completed(
            "Ready",
            1,
            1,
            Some("CPU AI models, tokenizer, and runtime are already installed.".to_string()),
            None,
        );
        return;
    }

    let total_bytes: u64 = plan.iter().map(|(spec, _)| spec.expected_bytes).sum();
    let total_kb = (total_bytes / 1024).max(1) as usize;
    let mut completed_bytes: u64 = 0;

    for (spec, destination) in plan {
        handle.update_progress(
            format!("Downloading {}", spec.display_name),
            (completed_bytes / 1024) as usize,
            total_kb,
            Some(format!("Starting {}…", spec.display_name)),
        );

        match download_single_artifact(&spec, &destination, &handle, completed_bytes, total_bytes) {
            Ok(bytes) => {
                completed_bytes = completed_bytes.saturating_add(bytes);
                handle.update_progress(
                    format!("Verified {}", spec.display_name),
                    (completed_bytes / 1024) as usize,
                    total_kb,
                    Some(format!("SHA-256 verified for {}", spec.display_name)),
                );
            }
            Err(err) if err == "AI_JOB_CANCELLED" => {
                handle.finish_cancelled(Some("Model download cancelled.".to_string()));
                return;
            }
            Err(err) => {
                handle.finish_failed(err);
                return;
            }
        }
    }

    handle.finish_completed(
        "Ready",
        total_kb,
        total_kb,
        Some("CPU AI model and runtime installed and verified.".to_string()),
        None,
    );
}

pub fn delete_ai_models(app_cache_dir: &Path) -> Result<AiStatus, String> {
    let dir = ai_models_dir(app_cache_dir);
    if dir.exists() {
        for path in [
            model_file_path(app_cache_dir),
            text_model_file_path(app_cache_dir),
            tokenizer_file_path(app_cache_dir),
            face_model_file_path(app_cache_dir),
            cutout_model_file_path(app_cache_dir),
            runtime_file_path(app_cache_dir),
        ] {
            if path.exists() {
                fs::remove_file(&path)
                    .map_err(|e| format!("Failed to remove '{}': {e}", path.display()))?;
            }
        }
    }
    Ok(get_ai_status(app_cache_dir))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use tempfile::tempdir;

    fn hex_sha256(bytes: &[u8]) -> String {
        let digest = Sha256::digest(bytes);
        let mut hex = String::with_capacity(64);
        for byte in digest {
            let _ = write!(&mut hex, "{byte:02x}");
        }
        hex
    }

    #[test]
    fn verifies_sha256_and_installs_plain_artifact_atomically() {
        let dir = tempdir().unwrap();
        let dest = model_file_path(dir.path());
        let payload = b"synthetic-onnx-model-bytes-for-test";
        let expected = hex_sha256(payload);
        let cancel = AtomicBool::new(false);

        let mut cursor = Cursor::new(payload);
        let written = stream_verify_and_install_from_reader(
            &mut cursor,
            &dest,
            &expected,
            None,
            &cancel,
            |_| {},
        )
        .expect("install should succeed");

        assert_eq!(written, payload.len() as u64);
        assert_eq!(fs::read(&dest).unwrap(), payload);
        assert_eq!(verify_file_sha256(&dest, &expected).unwrap(), expected);
    }

    #[test]
    fn rejects_checksum_mismatch_and_leaves_no_partial_file() {
        let dir = tempdir().unwrap();
        let dest = model_file_path(dir.path());
        let payload = b"corrupted-payload";
        let cancel = AtomicBool::new(false);
        let mut cursor = Cursor::new(payload);

        let result = stream_verify_and_install_from_reader(
            &mut cursor,
            &dest,
            "0000000000000000000000000000000000000000000000000000000000000000",
            None,
            &cancel,
            |_| {},
        );
        assert!(result.is_err());
        assert!(!dest.exists());
    }

    #[test]
    fn cancels_streaming_download_cleanly() {
        let dir = tempdir().unwrap();
        let dest = model_file_path(dir.path());
        let payload = b"will-be-cancelled";
        let expected = hex_sha256(payload);
        let cancel = AtomicBool::new(true);
        let mut cursor = Cursor::new(payload);

        let result = stream_verify_and_install_from_reader(
            &mut cursor,
            &dest,
            &expected,
            None,
            &cancel,
            |_| {},
        );
        assert_eq!(result.unwrap_err(), "AI_JOB_CANCELLED");
        assert!(!dest.exists());
    }

    #[test]
    fn extracts_runtime_member_from_verified_zip() {
        let dir = tempdir().unwrap();
        let mut zip_bytes = Vec::new();
        {
            let mut writer = zip::ZipWriter::new(Cursor::new(&mut zip_bytes));
            let options = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            writer.start_file("onnxruntime-win-x64-1.21.0/lib/onnxruntime.dll", options).unwrap();
            writer.write_all(b"fake-dll-binary").unwrap();
            writer.finish().unwrap();
        }

        let expected = hex_sha256(&zip_bytes);
        let dest = runtime_file_path(dir.path());
        let cancel = AtomicBool::new(false);
        let mut cursor = Cursor::new(zip_bytes);

        stream_verify_and_install_from_reader(
            &mut cursor,
            &dest,
            &expected,
            Some("/lib/onnxruntime.dll"),
            &cancel,
            |_| {},
        )
        .expect("zip extraction should succeed");

        assert_eq!(fs::read(&dest).unwrap(), b"fake-dll-binary");
        let status = get_ai_status(dir.path());
        assert!(status.runtime_installed);
        assert!(!status.model_installed);
        assert!(!status.ready);
    }

    #[test]
    fn is_ai_ready_requires_non_empty_model_and_runtime_files() {
        let dir = tempdir().unwrap();
        assert!(!is_ai_ready(dir.path()));

        fs::create_dir_all(ai_models_dir(dir.path())).unwrap();
        fs::write(model_file_path(dir.path()), b"").unwrap();
        fs::write(runtime_file_path(dir.path()), b"dll-bytes").unwrap();
        assert!(!is_ai_ready(dir.path()));

        fs::write(model_file_path(dir.path()), b"onnx-bytes").unwrap();
        assert!(is_ai_ready(dir.path()));
        assert!(!is_semantic_search_ready(dir.path()));

        fs::write(text_model_file_path(dir.path()), b"text-onnx-bytes").unwrap();
        assert!(!is_semantic_search_ready(dir.path()));

        fs::write(tokenizer_file_path(dir.path()), b"{}").unwrap();
        assert!(is_semantic_search_ready(dir.path()));
        assert!(!is_face_detection_ready(dir.path()));

        fs::write(face_model_file_path(dir.path()), b"yunet-onnx-bytes").unwrap();
        assert!(is_face_detection_ready(dir.path()));
        assert!(!is_cutout_ready(dir.path()));

        fs::write(cutout_model_file_path(dir.path()), b"u2netp-onnx-bytes").unwrap();
        assert!(is_cutout_ready(dir.path()));

        let status = get_ai_status(dir.path());
        assert!(status.ready);
        assert!(status.semantic_search_ready);
        assert!(status.face_detection_ready);
        assert!(status.cutout_ready);
        assert!(status.text_model_installed);
        assert!(status.tokenizer_installed);
        assert!(status.face_model_installed);
        assert!(status.cutout_model_installed);

        let after_delete = delete_ai_models(dir.path()).unwrap();
        assert!(!after_delete.ready);
        assert!(!after_delete.semantic_search_ready);
        assert!(!after_delete.face_detection_ready);
        assert!(!after_delete.cutout_ready);
        assert!(!after_delete.text_model_installed);
        assert!(!after_delete.tokenizer_installed);
        assert!(!after_delete.face_model_installed);
        assert!(!after_delete.cutout_model_installed);
    }
}
