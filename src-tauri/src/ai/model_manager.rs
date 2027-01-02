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
pub const PENDING_RUNTIME_DELETE_MARKER: &str = ".onnxruntime.pending-delete";

#[cfg(all(target_os = "windows", target_arch = "x86_64"))]
pub const EXPECTED_WIN_X64_ORT_DLL_SHA256: &str =
    "2a24789bb06768fe41e5287ca3f35851861bc7902d2f5bf68c6bb9a4dc3c7332";

static ORT_LOADED: AtomicBool = AtomicBool::new(false);

pub fn mark_runtime_loaded() {
    ORT_LOADED.store(true, Ordering::SeqCst);
}

pub fn is_runtime_loaded() -> bool {
    ORT_LOADED.load(Ordering::SeqCst)
}

#[cfg(target_os = "windows")]
pub const RUNTIME_LIB_FILE_NAME: &str = "onnxruntime.dll";
#[cfg(target_os = "macos")]
pub const RUNTIME_LIB_FILE_NAME: &str = "libonnxruntime.dylib";
#[cfg(not(any(target_os = "windows", target_os = "macos")))]
pub const RUNTIME_LIB_FILE_NAME: &str = "libonnxruntime.so";

const DOWNLOAD_CHUNK_BYTES: usize = 64 * 1024;
const MAX_ARTIFACT_BYTES: u64 = 512 * 1024 * 1024;
const MAX_DOWNLOAD_REDIRECTS: usize = 10;
const DOWNLOAD_CONNECT_TIMEOUT: Duration = Duration::from_secs(30);
const DOWNLOAD_SEND_REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
const DOWNLOAD_RECV_RESPONSE_TIMEOUT: Duration = Duration::from_secs(30);
const DOWNLOAD_STALL_PER_READ_TIMEOUT: Duration = Duration::from_secs(30);
const DOWNLOAD_RECV_BODY_TIMEOUT: Duration = Duration::from_secs(540);
const DOWNLOAD_GLOBAL_TIMEOUT: Duration = Duration::from_secs(600);

fn digest_to_hex(digest: impl AsRef<[u8]>) -> String {
    let bytes = digest.as_ref();
    let mut hex = String::with_capacity(bytes.len() * 2);
    for &byte in bytes {
        let _ = write!(&mut hex, "{byte:02x}");
    }
    hex
}

/// Validates that a model download URL uses HTTPS and has a host.
pub fn validate_https_download_url(raw_url: &str) -> Result<url::Url, String> {
    let parsed = url::Url::parse(raw_url.trim())
        .map_err(|e| format!("Invalid AI download URL '{}': {e}", raw_url.trim()))?;
    if !parsed.scheme().eq_ignore_ascii_case("https") {
        return Err(format!(
            "Refusing non-HTTPS AI download URL with scheme '{}': HTTPS is required.",
            parsed.scheme()
        ));
    }
    if !parsed.has_host() {
        return Err("AI download URL is missing a host.".to_string());
    }
    Ok(parsed)
}

/// Resolves an HTTP redirect `Location` header against `current` and strictly rejects any
/// downgrade to `http://` or any non-HTTPS scheme.
pub fn resolve_https_redirect_url(current: &url::Url, location: &str) -> Result<url::Url, String> {
    let trimmed = location.trim();
    if trimmed.is_empty() {
        return Err("AI download redirect was missing a Location URL.".to_string());
    }
    let next = current
        .join(trimmed)
        .map_err(|e| format!("Invalid AI download redirect target '{trimmed}': {e}"))?;
    if !next.scheme().eq_ignore_ascii_case("https") {
        return Err(format!(
            "Refusing insecure redirect from HTTPS to '{}' scheme during AI model download.",
            next.scheme()
        ));
    }
    if !next.has_host() {
        return Err("AI download redirect target is missing a host.".to_string());
    }
    Ok(next)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AiArtifactSpec {
    pub id: &'static str,
    pub display_name: &'static str,
    pub url: &'static str,
    pub target_filename: &'static str,
    pub expected_sha256: &'static str,
    pub expected_extracted_sha256: Option<&'static str>,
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
        expected_extracted_sha256: None,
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
        expected_extracted_sha256: None,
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
        expected_extracted_sha256: None,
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
        expected_extracted_sha256: None,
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
        expected_extracted_sha256: None,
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
            expected_extracted_sha256: Some(EXPECTED_WIN_X64_ORT_DLL_SHA256),
            expected_bytes: 28_500_000,
            archive_member_suffix: Some("/lib/onnxruntime.dll"),
        })
    }
    #[cfg(not(all(target_os = "windows", target_arch = "x86_64")))]
    {
        None
    }
}

pub fn expected_runtime_lib_sha256() -> Option<&'static str> {
    runtime_library_spec().and_then(|spec| spec.expected_extracted_sha256)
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

pub fn pending_runtime_delete_marker_path(app_cache_dir: &Path) -> PathBuf {
    ai_models_dir(app_cache_dir).join(PENDING_RUNTIME_DELETE_MARKER)
}

fn is_non_empty_file(path: &Path) -> bool {
    fs::metadata(path).ok().is_some_and(|meta| meta.is_file() && meta.len() > 0)
}

fn is_runtime_active_on_disk(app_cache_dir: &Path) -> bool {
    !pending_runtime_delete_marker_path(app_cache_dir).exists()
        && is_non_empty_file(&runtime_file_path(app_cache_dir))
}

/// Cleans up a previously locked ONNX Runtime DLL that was marked pending-delete on an earlier run.
/// Must only unlink when ONNX Runtime has not yet been loaded into the current process.
pub fn cleanup_pending_runtime_deletion(app_cache_dir: &Path) {
    cleanup_pending_runtime_deletion_if_unloaded(app_cache_dir, is_runtime_loaded());
}

fn cleanup_pending_runtime_deletion_if_unloaded(app_cache_dir: &Path, runtime_loaded: bool) {
    if runtime_loaded {
        return;
    }
    let marker = pending_runtime_delete_marker_path(app_cache_dir);
    if !marker.exists() {
        return;
    }
    let runtime_path = runtime_file_path(app_cache_dir);
    match fs::remove_file(&runtime_path) {
        Ok(()) => {
            let _ = fs::remove_file(&marker);
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => {
            let _ = fs::remove_file(&marker);
        }
        Err(err) => {
            crate::logging::warn!(
                "ai",
                "Deferred ONNX Runtime cleanup still blocked for '{}': {}",
                crate::logging::redact_path(&runtime_path),
                err
            );
        }
    }
}

/// Fast readiness check inspecting only the vision model and runtime files without walking caches.
pub fn is_ai_ready(app_cache_dir: &Path) -> bool {
    is_non_empty_file(&model_file_path(app_cache_dir)) && is_runtime_active_on_disk(app_cache_dir)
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
        && is_runtime_active_on_disk(app_cache_dir)
}

/// Fast readiness check for CPU subject cutout (U2-Net-p model + ONNX Runtime).
pub fn is_cutout_ready(app_cache_dir: &Path) -> bool {
    is_non_empty_file(&cutout_model_file_path(app_cache_dir))
        && is_runtime_active_on_disk(app_cache_dir)
}

pub fn get_ai_status(app_cache_dir: &Path) -> AiStatus {
    get_ai_status_with_runtime_loaded(app_cache_dir, is_runtime_loaded())
}

fn get_ai_status_with_runtime_loaded(app_cache_dir: &Path, runtime_loaded: bool) -> AiStatus {
    cleanup_pending_runtime_deletion_if_unloaded(app_cache_dir, runtime_loaded);
    let model_path = model_file_path(app_cache_dir);
    let text_model_path = text_model_file_path(app_cache_dir);
    let tokenizer_path = tokenizer_file_path(app_cache_dir);
    let face_model_path = face_model_file_path(app_cache_dir);
    let cutout_model_path = cutout_model_file_path(app_cache_dir);
    let runtime_path = runtime_file_path(app_cache_dir);
    let runtime_pending_delete = pending_runtime_delete_marker_path(app_cache_dir).exists();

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
    let runtime_size_bytes = if runtime_pending_delete {
        0
    } else {
        fs::metadata(&runtime_path).ok().filter(|m| m.is_file()).map_or(0, |m| m.len())
    };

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

fn compute_reader_sha256<R: Read>(reader: &mut R, path: &Path) -> Result<String, String> {
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 64 * 1024];
    loop {
        let read = reader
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

#[cfg_attr(not(test), allow(dead_code))]
pub fn compute_file_sha256(path: &Path) -> Result<String, String> {
    let mut file = File::open(path)
        .map_err(|e| format!("Failed to open '{}' for hashing: {e}", path.display()))?;
    compute_reader_sha256(&mut file, path)
}

#[cfg_attr(not(test), allow(dead_code))]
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

fn is_reparse_or_symlink(meta: &fs::Metadata) -> bool {
    let is_symlink = meta.file_type().is_symlink();
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        is_symlink || (meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0)
    }
    #[cfg(not(windows))]
    {
        is_symlink
    }
}

/// Opens `runtime_path` read-only with non-writing share locks on Windows, verifies that neither
/// its parent directory nor the file itself is a symlink/reparse point, and verifies its SHA-256
/// directly from the opened file handle. Keeping the returned `File` alive across `ort::init_from`
/// prevents TOCTOU replacement on Windows between hash verification and `LoadLibrary`.
pub fn open_verified_runtime_library_with_expected(
    runtime_path: &Path,
    expected_sha256: Option<&str>,
) -> Result<File, String> {
    if let Some(parent) = runtime_path.parent() {
        let parent_meta = fs::symlink_metadata(parent).map_err(|_| {
            format!(
                "ONNX Runtime directory '{}' is missing. Download AI models in Settings.",
                parent.display()
            )
        })?;
        if is_reparse_or_symlink(&parent_meta) || !parent_meta.is_dir() {
            return Err(format!(
                "Refusing to load ONNX Runtime library '{}': parent directory symlinks and reparse points are not permitted.",
                runtime_path.display()
            ));
        }
    }

    let link_meta = fs::symlink_metadata(runtime_path).map_err(|_| {
        format!(
            "ONNX Runtime library '{}' is missing. Download AI models in Settings.",
            runtime_path.display()
        )
    })?;
    if is_reparse_or_symlink(&link_meta) {
        return Err(format!(
            "Refusing to load ONNX Runtime library '{}': symlinks and reparse points are not permitted.",
            runtime_path.display()
        ));
    }

    let mut options = OpenOptions::new();
    options.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        const FILE_SHARE_READ: u32 = 0x0000_0001;
        const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x0020_0000;
        options.share_mode(FILE_SHARE_READ);
        options.custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
    }

    let mut file = options.open(runtime_path).map_err(|err| {
        format!("Failed to open ONNX Runtime library '{}': {err}", runtime_path.display())
    })?;
    let meta = file.metadata().map_err(|err| {
        format!("Failed to inspect ONNX Runtime library '{}': {err}", runtime_path.display())
    })?;

    if is_reparse_or_symlink(&meta) {
        return Err(format!(
            "Refusing to load ONNX Runtime library '{}': symlinks and reparse points are not permitted.",
            runtime_path.display()
        ));
    }

    if !meta.is_file() || meta.len() == 0 {
        return Err(format!(
            "ONNX Runtime library '{}' is missing or empty. Delete and re-download AI models in Settings.",
            runtime_path.display()
        ));
    }

    if let Some(expected) = expected_sha256 {
        let actual = compute_reader_sha256(&mut file, runtime_path)?;
        if !actual.eq_ignore_ascii_case(expected.trim()) {
            return Err(format!(
                "ONNX Runtime library integrity check failed (SHA-256 verification failed for '{}': expected {}, got {}). Delete and re-download AI models in Settings.",
                runtime_path.display(),
                expected.trim(),
                actual
            ));
        }
    }

    Ok(file)
}

/// Opens and verifies the ONNX Runtime shared library against the pinned release SHA-256,
/// returning the open read-locked `File` guard to hold across `LoadLibrary`.
pub fn open_verified_runtime_library(runtime_path: &Path) -> Result<File, String> {
    open_verified_runtime_library_with_expected(runtime_path, expected_runtime_lib_sha256())
}

/// Verifies that `runtime_path` is a regular non-symlink file and, when `expected_sha256`
/// is pinned for the current platform, that its SHA-256 digest matches.
#[cfg_attr(not(test), allow(dead_code))]
pub fn verify_runtime_library_integrity_with_expected(
    runtime_path: &Path,
    expected_sha256: Option<&str>,
) -> Result<(), String> {
    open_verified_runtime_library_with_expected(runtime_path, expected_sha256).map(|_| ())
}

/// Verifies the ONNX Runtime shared library against the pinned release SHA-256.
pub fn verify_runtime_library_integrity(runtime_path: &Path) -> Result<(), String> {
    open_verified_runtime_library(runtime_path).map(|_| ())
}

fn validate_safe_models_dir_if_present(models_dir: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(models_dir) {
        Ok(meta) => {
            if is_reparse_or_symlink(&meta) || !meta.is_dir() {
                return Err(format!(
                    "Refusing to access AI models directory '{}': symlinks, reparse points, and non-directory roots are not permitted.",
                    models_dir.display()
                ));
            }
            Ok(true)
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(err) => {
            Err(format!("Failed to inspect AI models directory '{}': {err}", models_dir.display()))
        }
    }
}

fn create_temp_sibling(destination: &Path, label: &str) -> Result<(PathBuf, File), String> {
    let parent = destination
        .parent()
        .ok_or_else(|| "Artifact destination must have a parent directory".to_string())?;
    validate_safe_models_dir_if_present(parent)?;
    fs::create_dir_all(parent)
        .map_err(|e| format!("Failed to create AI models directory '{}': {e}", parent.display()))?;
    validate_safe_models_dir_if_present(parent)?;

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
    if let Some(parent) = destination.parent() {
        if let Err(err) = validate_safe_models_dir_if_present(parent) {
            let _ = fs::remove_file(temp_path);
            return Err(err);
        }
    }
    match fs::symlink_metadata(destination) {
        Ok(meta) => {
            if is_reparse_or_symlink(&meta) {
                let _ = fs::remove_file(temp_path);
                return Err(format!(
                    "Refusing to overwrite AI artifact '{}': symlinks and reparse points are not permitted.",
                    destination.display()
                ));
            }
            replace_file_safely(temp_path, destination)
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => fs::rename(temp_path, destination)
            .map_err(|err| {
                let _ = fs::remove_file(temp_path);
                format!("Failed to finalize AI artifact '{}': {err}", destination.display())
            }),
        Err(err) => {
            let _ = fs::remove_file(temp_path);
            Err(format!("Failed to inspect AI artifact '{}': {err}", destination.display()))
        }
    }
}

/// Streams bytes from `reader` into a temp file while incrementally computing SHA-256
/// (avoiding a full second disk read of 189+ MB after download), checking `cancel_flag`
/// between chunks, verifying the SHA-256 digest, and placing the artifact (or extracted
/// zip member) atomically.
pub fn stream_verify_and_install_from_reader<R: Read>(
    reader: &mut R,
    destination: &Path,
    expected_sha256: &str,
    expected_extracted_sha256: Option<&str>,
    archive_member_suffix: Option<&str>,
    cancel_flag: &AtomicBool,
    mut on_progress: impl FnMut(u64),
) -> Result<u64, String> {
    let (download_temp, mut temp_file) = create_temp_sibling(destination, "lightframe-ai-dl")?;
    let mut buf = vec![0u8; DOWNLOAD_CHUNK_BYTES];
    let mut downloaded: u64 = 0;
    let mut hasher = Sha256::new();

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
            hasher.update(&buf[..n]);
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

    let actual_sha256 = digest_to_hex(hasher.finalize());
    if !actual_sha256.eq_ignore_ascii_case(expected_sha256.trim()) {
        let _ = fs::remove_file(&download_temp);
        return Err(format!(
            "SHA-256 verification failed for '{}': expected {}, got {}",
            destination.display(),
            expected_sha256.trim(),
            actual_sha256
        ));
    }

    if let Some(member_suffix) = archive_member_suffix {
        let extract_res = extract_zip_member_atomically(
            &download_temp,
            member_suffix,
            expected_extracted_sha256,
            destination,
            cancel_flag,
        );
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
    expected_extracted_sha256: Option<&str>,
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
    let mut hasher = expected_extracted_sha256.map(|_| Sha256::new());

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
            if let Some(h) = hasher.as_mut() {
                h.update(&buf[..n]);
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

    if let (Some(expected_member_sha256), Some(h)) = (expected_extracted_sha256, hasher) {
        let actual_sha256 = digest_to_hex(h.finalize());
        if !actual_sha256.eq_ignore_ascii_case(expected_member_sha256.trim()) {
            let _ = fs::remove_file(&extract_temp);
            return Err(format!(
                "SHA-256 verification failed for '{}': expected {}, got {}",
                destination.display(),
                expected_member_sha256.trim(),
                actual_sha256
            ));
        }
    }

    finalize_atomic(&extract_temp, destination)?;
    Ok(written)
}

fn build_download_agent() -> ureq::Agent {
    let config = ureq::Agent::config_builder()
        .https_only(true)
        .timeout_global(Some(DOWNLOAD_GLOBAL_TIMEOUT))
        .timeout_connect(Some(DOWNLOAD_CONNECT_TIMEOUT))
        .timeout_send_request(Some(DOWNLOAD_SEND_REQUEST_TIMEOUT))
        .timeout_recv_response(Some(DOWNLOAD_RECV_RESPONSE_TIMEOUT))
        .timeout_recv_body(Some(DOWNLOAD_RECV_BODY_TIMEOUT))
        .timeout_per_read(Some(DOWNLOAD_STALL_PER_READ_TIMEOUT))
        .max_redirects(0)
        .http_status_as_error(false)
        .build();
    config.into()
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
    let mut current_url = validate_https_download_url(spec.url)?;
    let agent = build_download_agent();

    let response = {
        let mut hops = 0usize;
        loop {
            if handle.is_cancelled() {
                return Err("AI_JOB_CANCELLED".to_string());
            }
            let resp = agent
                .get(current_url.as_str())
                .header("User-Agent", "LightFrame-CPU-AI")
                .call()
                .map_err(|e| {
                    if handle.is_cancelled() {
                        "AI_JOB_CANCELLED".to_string()
                    } else {
                        format!("Failed to download {}: {e}", spec.display_name)
                    }
                })?;

            let status = resp.status().as_u16();
            if matches!(status, 301 | 302 | 303 | 307 | 308) {
                hops += 1;
                if hops > MAX_DOWNLOAD_REDIRECTS {
                    return Err(format!(
                        "Failed to download {}: exceeded maximum redirect hops ({MAX_DOWNLOAD_REDIRECTS})",
                        spec.display_name
                    ));
                }
                let location =
                    resp.headers().get("location").and_then(|val| val.to_str().ok()).ok_or_else(
                        || {
                            format!(
                                "Failed to download {}: redirect response missing Location header",
                                spec.display_name
                            )
                        },
                    )?;
                current_url = resolve_https_redirect_url(&current_url, location)?;
                continue;
            }

            if !(200..300).contains(&status) {
                return Err(format!(
                    "Failed to download {}: server returned HTTP {status}",
                    spec.display_name
                ));
            }
            break resp;
        }
    };

    let cancel_flag = handle.cancel_flag();
    let mut reader = response.into_body().into_reader();
    let mut last_reported_mb = 0u64;
    let phase_label = format!("Downloading {}", spec.display_name);

    stream_verify_and_install_from_reader(
        &mut reader,
        destination,
        spec.expected_sha256,
        spec.expected_extracted_sha256,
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
    // If a previous delete deferred unlinking a locked runtime DLL in this process,
    // and that DLL is still intact and verified on disk, clear the pending-delete marker
    // so we reuse it instead of attempting to overwrite a loaded DLL.
    let pending_marker = pending_runtime_delete_marker_path(app_cache_dir);
    if pending_marker.exists()
        && verify_runtime_library_integrity(&runtime_file_path(app_cache_dir)).is_ok()
    {
        let _ = fs::remove_file(&pending_marker);
    }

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
                if destination == runtime_file_path(app_cache_dir) {
                    let _ = fs::remove_file(pending_runtime_delete_marker_path(app_cache_dir));
                }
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

fn is_locked_file_error(err: &io::Error) -> bool {
    if err.kind() == io::ErrorKind::PermissionDenied {
        return true;
    }
    #[cfg(windows)]
    {
        // ERROR_ACCESS_DENIED (5), ERROR_SHARING_VIOLATION (32), ERROR_LOCK_VIOLATION (33)
        if matches!(err.raw_os_error(), Some(5 | 32 | 33)) {
            return true;
        }
    }
    false
}

fn remove_non_symlink_file_if_present(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(meta) => {
            if is_reparse_or_symlink(&meta) {
                return Err(format!(
                    "Refusing to remove '{}': symlinks and reparse points are not permitted.",
                    path.display()
                ));
            }
            fs::remove_file(path).map_err(|e| format!("Failed to remove '{}': {e}", path.display()))
        }
        Err(err) if err.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(err) => Err(format!("Failed to inspect '{}': {err}", path.display())),
    }
}

fn delete_ai_models_with_runtime_remover(
    app_cache_dir: &Path,
    remove_runtime: impl FnOnce(&Path) -> io::Result<()>,
) -> Result<AiStatus, String> {
    let dir = ai_models_dir(app_cache_dir);
    if validate_safe_models_dir_if_present(&dir)? {
        // Delete all model & tokenizer files first so they are always reclaimed even if
        // onnxruntime.dll is currently loaded in this process.
        for path in [
            model_file_path(app_cache_dir),
            text_model_file_path(app_cache_dir),
            tokenizer_file_path(app_cache_dir),
            face_model_file_path(app_cache_dir),
            cutout_model_file_path(app_cache_dir),
        ] {
            remove_non_symlink_file_if_present(&path)?;
        }

        let runtime_path = runtime_file_path(app_cache_dir);
        let marker_path = pending_runtime_delete_marker_path(app_cache_dir);
        match fs::symlink_metadata(&runtime_path) {
            Ok(meta) => {
                if is_reparse_or_symlink(&meta) {
                    return Err(format!(
                        "Refusing to remove '{}': symlinks and reparse points are not permitted.",
                        runtime_path.display()
                    ));
                }
                match remove_runtime(&runtime_path) {
                    Ok(()) => {
                        let _ = remove_non_symlink_file_if_present(&marker_path);
                    }
                    Err(err) if err.kind() == io::ErrorKind::NotFound => {
                        let _ = remove_non_symlink_file_if_present(&marker_path);
                    }
                    Err(err) if is_locked_file_error(&err) => {
                        match fs::symlink_metadata(&marker_path) {
                            Ok(marker_meta) => {
                                if is_reparse_or_symlink(&marker_meta) || !marker_meta.is_file() {
                                    return Err(format!(
                                        "Refusing to write pending-delete marker '{}': symlinks, reparse points, and non-regular files are not permitted.",
                                        marker_path.display()
                                    ));
                                }
                            }
                            Err(marker_err) if marker_err.kind() == io::ErrorKind::NotFound => {}
                            Err(marker_err) => {
                                return Err(format!(
                                    "Failed to inspect pending-delete marker '{}': {marker_err}",
                                    marker_path.display()
                                ));
                            }
                        }
                        fs::write(&marker_path, b"pending-delete\n").map_err(|marker_err| {
                            format!(
                                "ONNX Runtime library '{}' is locked and failed to record pending-delete marker '{}': {marker_err}",
                                runtime_path.display(),
                                marker_path.display()
                            )
                        })?;
                        crate::logging::warn!(
                            "ai",
                            "ONNX Runtime library '{}' is locked by the running process; marked for deletion on next launch ({})",
                            crate::logging::redact_path(&runtime_path),
                            err
                        );
                    }
                    Err(err) => {
                        return Err(format!(
                            "Failed to remove '{}': {err}",
                            runtime_path.display()
                        ));
                    }
                }
            }
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                let _ = remove_non_symlink_file_if_present(&marker_path);
            }
            Err(err) => {
                return Err(format!("Failed to inspect '{}': {err}", runtime_path.display()));
            }
        }
    }
    Ok(get_ai_status(app_cache_dir))
}

pub fn delete_ai_models(app_cache_dir: &Path) -> Result<AiStatus, String> {
    // Release any cached in-memory ONNX sessions, tokenizer, and prompt embeddings
    // before unlinking model artifacts from disk.
    super::trim_idle_ai_caches();
    delete_ai_models_with_runtime_remover(app_cache_dir, |path| fs::remove_file(path))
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
        let expected_dll = hex_sha256(b"fake-dll-binary");
        let dest = runtime_file_path(dir.path());
        let cancel = AtomicBool::new(false);
        let mut cursor = Cursor::new(zip_bytes);

        stream_verify_and_install_from_reader(
            &mut cursor,
            &dest,
            &expected,
            Some(&expected_dll),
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
        let _lock = crate::ai::ai_cache_test_lock();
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

    #[test]
    fn extract_zip_member_rejects_extracted_sha256_mismatch() {
        let dir = tempdir().unwrap();
        let mut zip_bytes = Vec::new();
        {
            let mut writer = zip::ZipWriter::new(Cursor::new(&mut zip_bytes));
            let options = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            writer.start_file("onnxruntime-win-x64-1.21.0/lib/onnxruntime.dll", options).unwrap();
            writer.write_all(b"tampered-dll-binary").unwrap();
            writer.finish().unwrap();
        }

        let expected_zip = hex_sha256(&zip_bytes);
        let dest = runtime_file_path(dir.path());
        let cancel = AtomicBool::new(false);
        let mut cursor = Cursor::new(zip_bytes);

        let err = stream_verify_and_install_from_reader(
            &mut cursor,
            &dest,
            &expected_zip,
            Some("0000000000000000000000000000000000000000000000000000000000000000"),
            Some("/lib/onnxruntime.dll"),
            &cancel,
            |_| {},
        )
        .expect_err("extracted DLL hash mismatch must fail");
        assert!(err.contains("SHA-256 verification failed"));
        assert!(!dest.exists());
    }

    #[test]
    fn verify_runtime_library_integrity_accepts_valid_and_rejects_tampered_or_missing() {
        let dir = tempdir().unwrap();
        fs::create_dir_all(ai_models_dir(dir.path())).unwrap();
        let runtime_path = runtime_file_path(dir.path());

        // Missing file fails.
        assert!(verify_runtime_library_integrity_with_expected(&runtime_path, None).is_err());

        // Valid payload with matching hash passes.
        let payload = b"valid-onnx-runtime-library-bytes";
        fs::write(&runtime_path, payload).unwrap();
        let expected = hex_sha256(payload);
        verify_runtime_library_integrity_with_expected(&runtime_path, Some(&expected))
            .expect("matching SHA-256 should pass");

        // Tampered byte fails.
        let mut tampered = payload.to_vec();
        tampered[0] ^= 0xFF;
        fs::write(&runtime_path, &tampered).unwrap();
        let err = verify_runtime_library_integrity_with_expected(&runtime_path, Some(&expected))
            .expect_err("tampered DLL must fail");
        assert!(err.contains("integrity check failed"));
    }

    #[test]
    fn verify_runtime_library_integrity_rejects_symlink() {
        let dir = tempdir().unwrap();
        fs::create_dir_all(ai_models_dir(dir.path())).unwrap();
        let real_file = dir.path().join("other.dll");
        let payload = b"real-dll-bytes";
        fs::write(&real_file, payload).unwrap();
        let expected = hex_sha256(payload);
        let link_path = runtime_file_path(dir.path());

        #[cfg(unix)]
        let link_res = std::os::unix::fs::symlink(&real_file, &link_path);
        #[cfg(windows)]
        let link_res = std::os::windows::fs::symlink_file(&real_file, &link_path);

        match link_res {
            Ok(()) => {
                let err =
                    verify_runtime_library_integrity_with_expected(&link_path, Some(&expected))
                        .expect_err("symlinked runtime DLL must be rejected");
                assert!(err.contains("symlinks and reparse points are not permitted"));
            }
            Err(err)
                if err.kind() == io::ErrorKind::PermissionDenied
                    || err.raw_os_error() == Some(1314) =>
            {
                // Non-elevated Windows environments without Developer Mode cannot create file
                // symlinks (ERROR_PRIVILEGE_NOT_HELD = 1314). Exercise the reparse-point check
                // using a directory junction, which requires no elevated privileges on Windows.
                #[cfg(windows)]
                {
                    let target_dir = dir.path().join("target_dir");
                    fs::create_dir_all(&target_dir).unwrap();
                    let status = std::process::Command::new("cmd")
                        .args([
                            "/C",
                            "mklink",
                            "/J",
                            &link_path.to_string_lossy(),
                            &target_dir.to_string_lossy(),
                        ])
                        .status();
                    if status.is_ok_and(|s| s.success()) {
                        let err = verify_runtime_library_integrity_with_expected(
                            &link_path,
                            Some(&expected),
                        )
                        .expect_err("reparse point runtime path must be rejected");
                        assert!(err.contains("symlinks and reparse points are not permitted"));
                    }
                }
            }
            Err(err) => panic!("unexpected symlink creation error: {err}"),
        }
    }

    #[test]
    fn delete_ai_models_handles_locked_runtime_gracefully_and_cleans_up_later() {
        let dir = tempdir().unwrap();
        fs::create_dir_all(ai_models_dir(dir.path())).unwrap();
        fs::write(model_file_path(dir.path()), b"vision").unwrap();
        fs::write(text_model_file_path(dir.path()), b"text").unwrap();
        fs::write(tokenizer_file_path(dir.path()), b"{}").unwrap();
        fs::write(face_model_file_path(dir.path()), b"face").unwrap();
        fs::write(cutout_model_file_path(dir.path()), b"cutout").unwrap();
        fs::write(runtime_file_path(dir.path()), b"locked-dll").unwrap();

        // Simulate Windows ERROR_ACCESS_DENIED when onnxruntime.dll is loaded in-process.
        // Note: in this test ORT_LOADED is false, so `delete_ai_models_with_runtime_remover`
        // calls `get_ai_status`, which calls `cleanup_pending_runtime_deletion`. To verify both
        // the pending-delete state while loaded AND cleanup when unloaded, test the marker
        // directly when simulating a locked DLL first.
        let status = delete_ai_models_with_runtime_remover(dir.path(), |_| {
            Err(io::Error::new(io::ErrorKind::PermissionDenied, "sharing violation"))
        })
        .expect("locked runtime DLL should not abort model deletion");

        // All 5 model/tokenizer files must be removed regardless of runtime DLL lock.
        assert!(!model_file_path(dir.path()).exists());
        assert!(!text_model_file_path(dir.path()).exists());
        assert!(!tokenizer_file_path(dir.path()).exists());
        assert!(!face_model_file_path(dir.path()).exists());
        assert!(!cutout_model_file_path(dir.path()).exists());
        assert!(!status.ready);
        assert!(!status.model_installed);
        assert!(!status.runtime_installed);

        // Simulate a pending-delete marker left behind from a previous session where ORT was loaded.
        fs::write(runtime_file_path(dir.path()), b"leftover-dll").unwrap();
        fs::write(pending_runtime_delete_marker_path(dir.path()), b"pending-delete\n").unwrap();
        assert!(!is_runtime_active_on_disk(dir.path()));

        // Next launch (ORT_LOADED == false): cleanup removes both the leftover DLL and marker.
        cleanup_pending_runtime_deletion(dir.path());
        assert!(!runtime_file_path(dir.path()).exists());
        assert!(!pending_runtime_delete_marker_path(dir.path()).exists());
    }

    #[test]
    fn get_ai_status_excludes_pending_delete_runtime_while_loaded_and_reuses_on_redownload() {
        let dir = tempdir().unwrap();
        fs::create_dir_all(ai_models_dir(dir.path())).unwrap();
        let runtime_payload = b"verified-in-process-dll";
        let runtime_path = runtime_file_path(dir.path());
        fs::write(&runtime_path, runtime_payload).unwrap();
        fs::write(pending_runtime_delete_marker_path(dir.path()), b"pending-delete\n").unwrap();

        // Simulate ORT already loaded in this process: cleanup must NOT unlink the DLL,
        // and status must report runtime_installed=false, ready=false, runtime_size_bytes=0,
        // and total_disk_usage_bytes excluding the locked DLL.
        let status = get_ai_status_with_runtime_loaded(dir.path(), true);
        assert!(!status.runtime_installed);
        assert!(!status.ready);
        assert_eq!(status.runtime_size_bytes, 0);
        assert_eq!(status.total_disk_usage_bytes, 0);
        assert!(runtime_path.exists());
        assert!(pending_runtime_delete_marker_path(dir.path()).exists());

        // Simulating same-session re-download: verifying the intact DLL succeeds and removing the
        // marker makes the runtime immediately active again without overwriting the locked file.
        let expected = hex_sha256(runtime_payload);
        verify_runtime_library_integrity_with_expected(&runtime_path, Some(&expected))
            .expect("locked DLL should still pass integrity check");
        fs::remove_file(pending_runtime_delete_marker_path(dir.path())).unwrap();
        let restored = get_ai_status_with_runtime_loaded(dir.path(), true);
        assert!(restored.runtime_installed);
        assert_eq!(restored.runtime_size_bytes, runtime_payload.len() as u64);
    }

    #[test]
    fn verify_runtime_library_integrity_rejects_symlinked_parent_directory() {
        let dir = tempdir().unwrap();
        let real_models_dir = dir.path().join("real-models");
        fs::create_dir_all(&real_models_dir).unwrap();
        let payload = b"dll-in-real-dir";
        let expected = hex_sha256(payload);
        fs::write(real_models_dir.join(RUNTIME_LIB_FILE_NAME), payload).unwrap();

        let link_models_dir = ai_models_dir(dir.path());
        #[cfg(unix)]
        let link_ok = std::os::unix::fs::symlink(&real_models_dir, &link_models_dir).is_ok();
        #[cfg(windows)]
        let link_ok = std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &link_models_dir.to_string_lossy(),
                &real_models_dir.to_string_lossy(),
            ])
            .status()
            .is_ok_and(|s| s.success());

        assert!(link_ok, "expected symlink/junction creation to succeed for ai-models parent");
        let runtime_path = runtime_file_path(dir.path());
        let err = verify_runtime_library_integrity_with_expected(&runtime_path, Some(&expected))
            .expect_err("symlinked/junctioned ai-models parent directory must be rejected");
        assert!(err.contains("parent directory symlinks and reparse points are not permitted"));
    }

    #[test]
    fn enforces_https_only_download_and_redirect_urls() {
        let base =
            validate_https_download_url("https://huggingface.co/Xenova/clip/resolve/main/m.onnx")
                .expect("HTTPS URL should be accepted");
        assert_eq!(base.scheme(), "https");

        // Reject HTTP initial URLs and non-HTTPS schemes.
        assert!(validate_https_download_url("http://example.com/model.onnx").is_err());
        assert!(validate_https_download_url("file:///C:/model.onnx").is_err());
        assert!(validate_https_download_url("ftp://example.com/model.onnx").is_err());

        // Accept HTTPS absolute and relative redirects.
        let abs_ok = resolve_https_redirect_url(&base, "https://cdn-lfs.huggingface.co/blob/123")
            .expect("HTTPS absolute redirect should pass");
        assert_eq!(abs_ok.as_str(), "https://cdn-lfs.huggingface.co/blob/123");

        let rel_ok = resolve_https_redirect_url(&base, "/blobs/456")
            .expect("relative redirect on HTTPS host should pass");
        assert_eq!(rel_ok.as_str(), "https://huggingface.co/blobs/456");

        // Reject HTTP downgrade redirects and other schemes.
        let downgrade_err =
            resolve_https_redirect_url(&base, "http://cdn-lfs.huggingface.co/blob/123")
                .expect_err("HTTP downgrade redirect must be rejected");
        assert!(downgrade_err.contains("Refusing insecure redirect"));
        assert!(resolve_https_redirect_url(&base, "file:///etc/passwd").is_err());
        assert!(resolve_https_redirect_url(&base, "   ").is_err());
    }

    #[test]
    fn all_artifact_specs_use_https_and_valid_sha256_digests() {
        let mut specs = vec![
            vision_model_spec(),
            text_model_spec(),
            tokenizer_spec(),
            face_model_spec(),
            cutout_model_spec(),
        ];
        if let Some(rt) = runtime_library_spec() {
            specs.push(rt);
        }
        for spec in specs {
            validate_https_download_url(spec.url).expect("spec URL must be valid HTTPS");
            assert_eq!(spec.expected_sha256.len(), 64, "SHA-256 length for {}", spec.id);
            assert!(
                spec.expected_sha256.bytes().all(|b| b.is_ascii_hexdigit()),
                "SHA-256 must be hex for {}",
                spec.id
            );
            if let Some(extracted) = spec.expected_extracted_sha256 {
                assert_eq!(extracted.len(), 64);
                assert!(extracted.bytes().all(|b| b.is_ascii_hexdigit()));
            }
        }
    }

    #[test]
    fn install_and_delete_reject_symlinked_or_junctioned_ai_models_dir() {
        let dir = tempdir().unwrap();
        let outside_dir = tempdir().unwrap();
        let protected_file = outside_dir.path().join(MODEL_FILE_NAME);
        fs::write(&protected_file, b"outside-model").unwrap();

        let models_link = ai_models_dir(dir.path());
        #[cfg(unix)]
        let link_ok = std::os::unix::fs::symlink(outside_dir.path(), &models_link).is_ok();
        #[cfg(windows)]
        let link_ok = std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &models_link.to_string_lossy(),
                &outside_dir.path().to_string_lossy(),
            ])
            .status()
            .is_ok_and(|s| s.success());
        assert!(link_ok, "expected symlink/junction creation to succeed");

        let delete_err = delete_ai_models_with_runtime_remover(dir.path(), |p| fs::remove_file(p))
            .expect_err("junctioned ai-models dir must be rejected on delete");
        assert!(delete_err.contains("symlinks, reparse points"), "{delete_err}");
        assert!(protected_file.exists(), "outside target must remain untouched");

        let payload = b"model-payload";
        let expected = hex_sha256(payload);
        let cancel = AtomicBool::new(false);
        let mut cursor = Cursor::new(payload);
        let install_err = stream_verify_and_install_from_reader(
            &mut cursor,
            &model_file_path(dir.path()),
            &expected,
            None,
            None,
            &cancel,
            |_| {},
        )
        .expect_err("junctioned ai-models dir must be rejected on install");
        assert!(install_err.contains("symlinks, reparse points"), "{install_err}");
    }

    #[test]
    fn delete_ai_models_rejects_symlinked_or_non_regular_pending_delete_marker() {
        let dir = tempdir().unwrap();
        let models_dir = ai_models_dir(dir.path());
        fs::create_dir_all(&models_dir).unwrap();
        let runtime_path = runtime_file_path(dir.path());
        fs::write(&runtime_path, b"locked-dll").unwrap();

        let outside_file = dir.path().join("protected.txt");
        fs::write(&outside_file, b"keep-me").unwrap();
        let marker_path = pending_runtime_delete_marker_path(dir.path());

        #[cfg(unix)]
        let link_res = std::os::unix::fs::symlink(&outside_file, &marker_path);
        #[cfg(windows)]
        let link_res = std::os::windows::fs::symlink_file(&outside_file, &marker_path);

        let used_junction = match link_res {
            Ok(()) => false,
            Err(err)
                if err.kind() == io::ErrorKind::PermissionDenied
                    || err.raw_os_error() == Some(1314) =>
            {
                #[cfg(windows)]
                {
                    let outside_dir = dir.path().join("outside-dir");
                    fs::create_dir_all(&outside_dir).unwrap();
                    let status = std::process::Command::new("cmd")
                        .args([
                            "/C",
                            "mklink",
                            "/J",
                            &marker_path.to_string_lossy(),
                            &outside_dir.to_string_lossy(),
                        ])
                        .status();
                    assert!(status.is_ok_and(|s| s.success()), "junction creation failed");
                    true
                }
                #[cfg(not(windows))]
                {
                    panic!("unexpected symlink error: {err}");
                }
            }
            Err(err) => panic!("unexpected symlink error: {err}"),
        };

        let err = delete_ai_models_with_runtime_remover(dir.path(), |_| {
            Err(io::Error::new(io::ErrorKind::PermissionDenied, "sharing violation"))
        })
        .expect_err("symlink/reparse marker must be rejected before write");
        assert!(
            err.contains("symlinks, reparse points, and non-regular files are not permitted"),
            "{err}"
        );
        if !used_junction {
            assert_eq!(fs::read(&outside_file).unwrap(), b"keep-me");
        }
    }
}
