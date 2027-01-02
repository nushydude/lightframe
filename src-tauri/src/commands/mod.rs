pub mod curation_commands;
pub mod settings_commands;

pub use curation_commands::*;
pub use settings_commands::*;

use crate::atomic_file::{build_unique_sibling_path, replace_file_safely};
pub use crate::image_metadata::ExifData;
use crate::media_executor::{MediaExecutor, MediaRequest, Priority};
use crate::{image_resource_policy, native_codecs, thumbnails};
use image::{GenericImageView, ImageDecoder};
use libjpeg_turbo_rs::{MarkerCopyMode, TransformOp, TransformOptions};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Manager};

/// Supported image extensions for the viewer
pub(crate) const SUPPORTED_EXTENSIONS: &[&str] = &[
    "jpg", "jpeg", "png", "webp", "gif", "bmp", "tiff", "tif", "heic", "heif", "avif", "jxl",
    "svg", "dng", "cr2", "cr3", "nef", "nrw", "arw", "srf", "sr2", "raf", "orf", "rw2", "pef",
    "srw",
];

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct ImageFile {
    pub path: String,
    pub file_name: String,
    pub extension: String,
    pub size_bytes: u64,
    pub modified_at: Option<String>,
    pub created_at: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct ImageMetadata {
    pub width: Option<u32>,
    pub height: Option<u32>,
    pub file_size_bytes: u64,
    pub format: String,
    pub codec_backend: String,
    pub native_decode_supported: bool,
    pub detail_backend: String,
    pub detail_supported: bool,
    pub browser_renderable: bool,
    pub rust_decode_supported: bool,
    pub metadata_supported: bool,
    pub thumbnail_supported: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub support_note: Option<String>,
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
pub struct ImageCaption {
    pub text: String,
    pub sidecar_path: String,
    pub extension: String,
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
pub struct EmbeddedComfyMetadata {
    pub prompt_json: Option<String>,
    pub workflow_json: Option<String>,
    pub source: String,
}

const MAX_COMFY_METADATA_SCAN_BYTES: u64 = 8 * 1024 * 1024;
const MAX_COMFY_TEXT_CHUNK_BYTES: u32 = 2 * 1024 * 1024;
const COMFY_PNG_SOURCE: &str = "Embedded ComfyUI PNG metadata";
const COMFY_JPEG_SOURCE: &str = "Embedded ComfyUI JPEG EXIF metadata";
const NO_COMFY_METADATA_SOURCE: &str = "No supported embedded ComfyUI metadata found";

fn no_comfy_metadata() -> EmbeddedComfyMetadata {
    EmbeddedComfyMetadata {
        prompt_json: None,
        workflow_json: None,
        source: NO_COMFY_METADATA_SOURCE.to_string(),
    }
}

/// Reads only bounded, uncompressed PNG text chunks used by ComfyUI. Image pixels are never decoded.
fn read_comfy_png_metadata(path: &Path) -> EmbeddedComfyMetadata {
    use std::io::{Read, Seek, SeekFrom};

    let unsupported = no_comfy_metadata();
    if path
        .extension()
        .and_then(|extension| extension.to_str())
        .map(|value| value.to_ascii_lowercase())
        .as_deref()
        != Some("png")
    {
        return unsupported;
    }

    let Ok(mut file) = fs::File::open(path) else { return unsupported };
    let Ok(file_len) = file.metadata().map(|metadata| metadata.len()) else { return unsupported };
    if image_resource_policy::validate_file_size(
        path,
        image_resource_policy::OperationClass::MetadataOnly,
    )
    .is_err()
    {
        image_resource_policy::record_rejection(
            image_resource_policy::OperationClass::MetadataOnly,
        );
        return unsupported;
    }
    if !(8..=MAX_COMFY_METADATA_SCAN_BYTES).contains(&file_len) {
        // A file may be larger than the scan bound; the metadata chunks still have to appear early.
        if file_len < 8 {
            return unsupported;
        }
    }
    let mut signature = [0u8; 8];
    if file.read_exact(&mut signature).is_err() || signature != *b"\x89PNG\r\n\x1a\n" {
        return unsupported;
    }

    let mut prompt_json = None;
    let mut workflow_json = None;
    let scan_limit = file_len.min(MAX_COMFY_METADATA_SCAN_BYTES);
    while file.stream_position().unwrap_or(scan_limit) + 12 <= scan_limit {
        let mut chunk_header = [0u8; 8];
        if file.read_exact(&mut chunk_header).is_err() {
            break;
        }
        let length = u32::from_be_bytes(chunk_header[..4].try_into().unwrap());
        let kind = &chunk_header[4..8];
        let chunk_start = file.stream_position().unwrap_or(scan_limit);
        if u64::from(length) + 4 > scan_limit.saturating_sub(chunk_start) {
            break;
        }

        if length <= MAX_COMFY_TEXT_CHUNK_BYTES && (kind == b"tEXt" || kind == b"iTXt") {
            let mut payload = vec![0u8; length as usize];
            if file.read_exact(&mut payload).is_err() {
                break;
            }
            let text = if kind == b"tEXt" {
                payload.iter().position(|byte| *byte == 0).and_then(|split| {
                    let key = std::str::from_utf8(&payload[..split]).ok()?;
                    let value = std::str::from_utf8(&payload[split + 1..]).ok()?;
                    Some((key, value.to_string()))
                })
            } else {
                // iTXt layout: keyword NUL compression-flag method language NUL translated NUL text.
                // Compressed text is intentionally unsupported so we never inflate untrusted data.
                parse_uncompressed_itxt(&payload)
            };
            if let Some((key, value)) = text {
                if key.eq_ignore_ascii_case("Prompt") {
                    if prompt_json.is_none() {
                        prompt_json = Some(value);
                    }
                } else if key.eq_ignore_ascii_case("workflow") && workflow_json.is_none() {
                    workflow_json = Some(value);
                }
            }
            let _ = file.seek(SeekFrom::Current(4)); // CRC
        } else {
            let _ = file.seek(SeekFrom::Current(i64::from(length) + 4));
        }
        if kind == b"IEND" {
            break;
        }
    }

    let found = prompt_json.is_some() || workflow_json.is_some();
    EmbeddedComfyMetadata {
        prompt_json,
        workflow_json,
        source: if found { COMFY_PNG_SOURCE } else { NO_COMFY_METADATA_SOURCE }.to_string(),
    }
}

fn parse_uncompressed_itxt(payload: &[u8]) -> Option<(&str, String)> {
    let keyword_end = payload.iter().position(|byte| *byte == 0)?;
    let key = std::str::from_utf8(&payload[..keyword_end]).ok()?;
    let rest = &payload[keyword_end + 1..];
    if rest.len() < 2 || rest[0] != 0 {
        return None;
    }
    let language_end = rest[2..].iter().position(|byte| *byte == 0)? + 2;
    let translated_start = language_end + 1;
    let translated_end =
        rest[translated_start..].iter().position(|byte| *byte == 0)? + translated_start;
    let text = std::str::from_utf8(&rest[translated_end + 1..]).ok()?.to_string();
    Some((key, text))
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum JsonContainer {
    Object,
    Array,
}

fn skip_json_whitespace(bytes: &[u8], mut index: usize) -> usize {
    while index < bytes.len() && matches!(bytes[index], b' ' | b'\t' | b'\r' | b'\n') {
        index += 1;
    }
    index
}

fn next_utf8_char_len(input: &str, index: usize) -> usize {
    input.get(index..).and_then(|rest| rest.chars().next()).map_or(0, char::len_utf8)
}

fn is_next_token_object_key(input: &str, start: usize) -> bool {
    let bytes = input.as_bytes();
    if bytes.get(start) != Some(&b'"') {
        return false;
    }
    let mut i = start + 1;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' => {
                let escaped_len = next_utf8_char_len(input, i + 1);
                if escaped_len == 0 {
                    return false;
                }
                i += 1 + escaped_len;
            }
            b'"' => {
                let after_ws = skip_json_whitespace(bytes, i + 1);
                return bytes.get(after_ws) == Some(&b':');
            }
            b'\n' | b'\r' => return false,
            _ => i += 1,
        }
    }
    false
}

fn matches_json_keyword(bytes: &[u8], start: usize, keyword: &[u8]) -> bool {
    if !bytes.get(start..).is_some_and(|rest| rest.starts_with(keyword)) {
        return false;
    }
    matches!(
        bytes.get(start + keyword.len()),
        None | Some(b' ' | b'\t' | b'\r' | b'\n' | b',' | b']' | b'}')
    )
}

fn is_next_token_json_value(bytes: &[u8], start: usize) -> bool {
    match bytes.get(start) {
        Some(b'"' | b'{' | b'[' | b'0'..=b'9') => true,
        Some(b'-') => bytes.get(start + 1).is_some_and(u8::is_ascii_digit),
        Some(b't') => matches_json_keyword(bytes, start, b"true"),
        Some(b'f') => matches_json_keyword(bytes, start, b"false"),
        Some(b'n') => matches_json_keyword(bytes, start, b"null"),
        _ => false,
    }
}

fn is_closing_string_quote(
    input: &str,
    quote_index: usize,
    in_key: bool,
    stack: &[JsonContainer],
) -> bool {
    let bytes = input.as_bytes();
    let next = skip_json_whitespace(bytes, quote_index + 1);
    if in_key {
        return bytes.get(next) == Some(&b':');
    }

    match bytes.get(next) {
        None => stack.is_empty(),
        Some(b'}') => stack.last() == Some(&JsonContainer::Object),
        Some(b']') => stack.last() == Some(&JsonContainer::Array),
        Some(b',') => {
            let after_comma = skip_json_whitespace(bytes, next + 1);
            match stack.last() {
                Some(JsonContainer::Object) => is_next_token_object_key(input, after_comma),
                Some(JsonContainer::Array) => is_next_token_json_value(bytes, after_comma),
                None => false,
            }
        }
        _ => false,
    }
}

/// Escapes unescaped double quotes inside JSON string values using structural context.
fn repair_unescaped_json_quotes(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = String::with_capacity(input.len() + 32);
    let mut stack: Vec<JsonContainer> = Vec::new();
    let mut in_string = false;
    let mut in_key = false;
    let mut expecting_key = false;
    let mut chunk_start = 0usize;
    let mut i = 0usize;

    while i < bytes.len() {
        if in_string {
            match bytes[i] {
                b'\\' => {
                    let escaped_len = next_utf8_char_len(input, i + 1);
                    i += 1 + escaped_len;
                }
                b'"' => {
                    if is_closing_string_quote(input, i, in_key, &stack) {
                        in_string = false;
                        in_key = false;
                        expecting_key = false;
                    } else {
                        out.push_str(&input[chunk_start..i]);
                        out.push_str("\\\"");
                        chunk_start = i + 1;
                    }
                    i += 1;
                }
                _ => {
                    i += 1;
                }
            }
        } else {
            match bytes[i] {
                b'"' => {
                    in_string = true;
                    in_key = expecting_key;
                    i += 1;
                }
                b'{' => {
                    stack.push(JsonContainer::Object);
                    expecting_key = true;
                    i += 1;
                }
                b'[' => {
                    stack.push(JsonContainer::Array);
                    expecting_key = false;
                    i += 1;
                }
                b'}' | b']' => {
                    stack.pop();
                    expecting_key = false;
                    i += 1;
                }
                b':' => {
                    expecting_key = false;
                    i += 1;
                }
                b',' => {
                    expecting_key = stack.last() == Some(&JsonContainer::Object);
                    i += 1;
                }
                _ => {
                    i += 1;
                }
            }
        }
    }

    out.push_str(&input[chunk_start..]);
    out
}

fn extract_comfy_jpeg_metadata_from_value(
    value: serde_json::Value,
    raw_valid_json: &str,
) -> EmbeddedComfyMetadata {
    let serde_json::Value::Object(map) = value else {
        return no_comfy_metadata();
    };

    if let Some(prompt_value) = map.get("prompt") {
        let prompt_json = match prompt_value {
            serde_json::Value::Object(_) => serde_json::to_string(prompt_value).ok(),
            serde_json::Value::String(text) if text.trim_start().starts_with('{') => {
                Some(text.clone())
            }
            _ => None,
        };
        let workflow_json = map.get("workflow").and_then(|workflow_value| match workflow_value {
            serde_json::Value::Object(_) => serde_json::to_string(workflow_value).ok(),
            serde_json::Value::String(text) => Some(text.clone()),
            _ => None,
        });
        if prompt_json.is_some() {
            return EmbeddedComfyMetadata {
                prompt_json,
                workflow_json,
                source: COMFY_JPEG_SOURCE.to_string(),
            };
        }
    }

    let is_raw_prompt_graph = map.values().any(|value| {
        value.as_object().is_some_and(|node| {
            node.get("class_type").and_then(|v| v.as_str()).is_some()
                && node.get("inputs").is_some_and(|v| v.is_object())
        })
    });
    if is_raw_prompt_graph {
        return EmbeddedComfyMetadata {
            prompt_json: Some(raw_valid_json.to_string()),
            workflow_json: None,
            source: COMFY_JPEG_SOURCE.to_string(),
        };
    }

    no_comfy_metadata()
}

fn parse_comfy_jpeg_user_comment(raw: &str) -> EmbeddedComfyMetadata {
    let trimmed = raw.trim();
    if !trimmed.starts_with('{') || trimmed.len() > MAX_COMFY_TEXT_CHUNK_BYTES as usize {
        return no_comfy_metadata();
    }

    if let Ok(value) = serde_json::from_str::<serde_json::Value>(trimmed) {
        return extract_comfy_jpeg_metadata_from_value(value, trimmed);
    }

    let repaired = repair_unescaped_json_quotes(trimmed);
    if let Ok(value) = serde_json::from_str::<serde_json::Value>(&repaired) {
        return extract_comfy_jpeg_metadata_from_value(value, &repaired);
    }

    if trimmed.contains("\"prompt\"") || trimmed.contains("\"class_type\"") {
        EmbeddedComfyMetadata {
            prompt_json: Some(trimmed.to_string()),
            workflow_json: None,
            source: COMFY_JPEG_SOURCE.to_string(),
        }
    } else {
        no_comfy_metadata()
    }
}

/// Reads bounded ComfyUI JSON from JPEG EXIF UserComment without decoding image pixels.
fn read_comfy_jpeg_metadata(path: &Path) -> EmbeddedComfyMetadata {
    let Some(comment) = crate::image_metadata::read_jpeg_exif_user_comment(
        path,
        MAX_COMFY_TEXT_CHUNK_BYTES as usize,
    ) else {
        return no_comfy_metadata();
    };
    parse_comfy_jpeg_user_comment(&comment)
}

fn get_embedded_comfy_metadata_blocking(file_path: String) -> EmbeddedComfyMetadata {
    let path = Path::new(&file_path);
    match path
        .extension()
        .and_then(|extension| extension.to_str())
        .map(|value| value.to_ascii_lowercase())
        .as_deref()
    {
        Some("png") => read_comfy_png_metadata(path),
        Some("jpg" | "jpeg") => read_comfy_jpeg_metadata(path),
        _ => no_comfy_metadata(),
    }
}

const MAX_IMAGE_CAPTION_BYTES: u64 = 1024 * 1024;

fn read_bounded_file(path: &Path, max_bytes: u64) -> io::Result<Vec<u8>> {
    let file = fs::File::open(path)?;
    let mut bytes = Vec::new();
    file.take(max_bytes.saturating_add(1)).read_to_end(&mut bytes)?;
    if bytes.len() as u64 > max_bytes {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "file exceeds its safe read limit"));
    }
    Ok(bytes)
}

fn decode_image_caption(bytes: &[u8]) -> String {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        return String::from_utf8_lossy(&bytes[3..]).into_owned();
    }

    if bytes.starts_with(&[0xFF, 0xFE]) {
        let units = bytes[2..]
            .chunks(2)
            .filter(|pair| pair.len() == 2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect::<Vec<_>>();
        return String::from_utf16_lossy(&units);
    }

    if bytes.starts_with(&[0xFE, 0xFF]) {
        let units = bytes[2..]
            .chunks(2)
            .filter(|pair| pair.len() == 2)
            .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
            .collect::<Vec<_>>();
        return String::from_utf16_lossy(&units);
    }

    String::from_utf8_lossy(bytes).into_owned()
}

fn image_caption_candidates(image_path: &Path) -> Vec<(PathBuf, &'static str)> {
    ["txt", "caption", "TXT", "CAPTION"]
        .into_iter()
        .map(|extension| {
            let mut candidate = image_path.to_path_buf();
            candidate.set_extension(extension);
            (candidate, extension)
        })
        .collect()
}

fn get_image_caption_blocking(file_path: String) -> Result<Option<ImageCaption>, String> {
    let normalized_path = file_path.trim();
    if normalized_path.is_empty() {
        return Err("file_path must not be empty".to_string());
    }

    let image_path = Path::new(normalized_path);
    for (sidecar_path, extension) in image_caption_candidates(image_path) {
        let metadata = match fs::metadata(&sidecar_path) {
            Ok(metadata) if metadata.is_file() => metadata,
            Ok(_) => continue,
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => {
                return Err(format!(
                    "Failed to inspect image caption '{}': {}",
                    sidecar_path.display(),
                    error
                ));
            }
        };

        if metadata.len() > MAX_IMAGE_CAPTION_BYTES {
            return Err(format!(
                "Image caption '{}' is larger than the 1 MB limit",
                sidecar_path.display()
            ));
        }
        image_resource_policy::validate_metadata_bytes(
            metadata.len(),
            &image_resource_policy::PolicyLimits::for_operation(
                image_resource_policy::OperationClass::MetadataOnly,
            ),
        )
        .map_err(|error| {
            policy_error(image_resource_policy::OperationClass::MetadataOnly, error)
        })?;

        let bytes = read_bounded_file(&sidecar_path, MAX_IMAGE_CAPTION_BYTES).map_err(|error| {
            if error.kind() == io::ErrorKind::InvalidData {
                image_resource_policy::record_rejection(
                    image_resource_policy::OperationClass::MetadataOnly,
                );
            }
            format!("Failed to read image caption '{}': {}", sidecar_path.display(), error)
        })?;
        let text = decode_image_caption(&bytes).trim().to_string();
        if text.is_empty() {
            continue;
        }

        return Ok(Some(ImageCaption {
            text,
            sidecar_path: sidecar_path.to_string_lossy().to_string(),
            extension: extension.to_ascii_lowercase(),
        }));
    }

    Ok(None)
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CodecHealthEntry {
    pub label: String,
    pub extensions: Vec<String>,
    pub metadata_backend: String,
    pub thumbnail_backend: String,
    pub detail_backend: String,
    pub native_decoder_available: Option<bool>,
    pub native_decoder_names: Vec<String>,
    pub native_supported_extensions: Vec<String>,
    pub native_missing_extensions: Vec<String>,
    pub native_error: Option<String>,
    pub status: String,
    pub note: String,
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct CodecHealthReport {
    pub platform: String,
    pub entries: Vec<CodecHealthEntry>,
    pub generated_cache: thumbnails::GeneratedCacheSummary,
    pub runtime_stats: thumbnails::GeneratedAssetRuntimeStats,
}

#[derive(Debug, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum GeneratedCacheCommandScope {
    All,
    Thumbnails,
    Previews,
    Tiles,
    AnimationFrames,
}

impl From<GeneratedCacheCommandScope> for thumbnails::GeneratedCacheClearScope {
    fn from(value: GeneratedCacheCommandScope) -> Self {
        match value {
            GeneratedCacheCommandScope::All => Self::All,
            GeneratedCacheCommandScope::Thumbnails => Self::Thumbnails,
            GeneratedCacheCommandScope::Previews => Self::Previews,
            GeneratedCacheCommandScope::Tiles => Self::Tiles,
            GeneratedCacheCommandScope::AnimationFrames => Self::AnimationFrames,
        }
    }
}

#[derive(Debug, Serialize, Deserialize, Clone, Copy)]
pub struct CropRect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

const MAX_SCALE_DIMENSION: u32 = 65_535;
const MAX_SCALE_PIXELS: u64 = 50_000_000;
const SCALE_EXPORT_INPUT_EXTENSIONS: &[&str] =
    &["jpg", "jpeg", "png", "gif", "webp", "bmp", "tiff", "tif", "avif"];
const SCALE_EXPORT_OUTPUT_EXTENSIONS: &[&str] =
    &["jpg", "jpeg", "png", "gif", "webp", "bmp", "tiff", "tif"];

fn policy_error(
    operation: image_resource_policy::OperationClass,
    error: image_resource_policy::ResourcePolicyError,
) -> String {
    image_resource_policy::record_rejection(operation);
    error.to_string()
}

fn validate_source_for_operation(
    source: &image_resource_policy::ImageSource,
    operation: image_resource_policy::OperationClass,
) -> Result<(u32, u32), String> {
    let decoder = image_resource_policy::decoder_for_source(source, operation)
        .map_err(|error| format!("Failed to inspect image dimensions: {error}"))?;
    let (width, height) = decoder.dimensions();
    image_resource_policy::validate_decoder_memory_with_source(
        width,
        height,
        decoder.total_bytes(),
        source.encoded_len(),
        operation,
    )
    .map_err(|error| policy_error(operation, error))?;
    Ok((width, height))
}

fn open_image_with_resource_limits(
    source: &image_resource_policy::ImageSource,
    operation: image_resource_policy::OperationClass,
) -> Result<image::DynamicImage, String> {
    crate::media_executor::checkpoint()?;
    let mut decoder = image_resource_policy::decoder_for_source(source, operation)
        .map_err(|error| format!("Failed to inspect image: {error}"))?;
    let (width, height) = decoder.dimensions();
    image_resource_policy::validate_decoder_memory_with_source(
        width,
        height,
        decoder.total_bytes(),
        source.encoded_len(),
        operation,
    )
    .map_err(|error| policy_error(operation, error))?;
    let orientation = decoder.orientation().unwrap_or(image::metadata::Orientation::NoTransforms);
    let mut image = image::DynamicImage::from_decoder(decoder)
        .map_err(|error| format!("Failed to decode image: {error}"))?;
    image.apply_orientation(orientation);
    crate::media_executor::checkpoint()?;
    Ok(image)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum RotationSaveStrategy {
    Unsupported,
    Reencode,
    LosslessJpegThenFallback,
}

#[derive(Debug, Serialize, Deserialize, Clone)]
pub struct AppSettings {
    pub theme: String,
    pub slideshow_interval_seconds: u32,
    #[serde(default = "default_slideshow_direction")]
    pub slideshow_direction: String,
    pub loop_slideshow: bool,
    pub shuffle_slideshow: bool,
    pub auto_fullscreen_on_slideshow: bool,
    #[serde(default = "default_crop_save_mode")]
    pub crop_save_mode: String,
    pub mouse_wheel_behavior: String,
    pub default_fit_mode: String,
    pub remember_window_bounds: bool,
    #[serde(default)]
    pub window_x: Option<f64>,
    #[serde(default)]
    pub window_y: Option<f64>,
    #[serde(default)]
    pub window_width: Option<f64>,
    #[serde(default)]
    pub window_height: Option<f64>,
    #[serde(default)]
    pub last_window_display_key: Option<String>,
    #[serde(default)]
    pub window_bounds_by_display: HashMap<String, WindowBounds>,
    pub sort_order: String,
    #[serde(default)]
    pub sort_direction: Option<String>,
    #[serde(default = "default_show_thumbnails")]
    pub show_thumbnails: bool,
    #[serde(default = "default_show_image_captions")]
    pub show_image_captions: bool,
    #[serde(default = "default_prompt_projector_grid_on_open")]
    pub prompt_projector_grid_on_open: bool,
    #[serde(default)]
    pub open_projector_in_grid_view: bool,
    #[serde(default = "default_performance_mode")]
    pub performance_mode: String,
    #[serde(default = "default_auto_refresh_folder")]
    pub auto_refresh_folder: bool,
    #[serde(default = "default_update_channel")]
    pub update_channel: String,
    #[serde(default = "default_saved_view_presets")]
    pub saved_view_presets: Vec<String>,
    #[serde(default)]
    pub recent_folders: Vec<RecentFolder>,
    #[serde(default)]
    pub quick_destinations: Vec<QuickDestination>,
    #[serde(default)]
    pub pinned_toolbar_actions: Vec<String>,
    #[serde(default)]
    pub external_editor_path: Option<String>,
    #[serde(default)]
    pub external_editor_label: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub persisted_marked_folders: Vec<PersistedMarkedFolder>,
    #[serde(default)]
    pub skip_delete_confirmation: bool,
    #[serde(default)]
    pub sync_curation_to_xmp_sidecar: bool,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq)]
pub struct WindowBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct RecentFolder {
    pub path: String,
    pub label: String,
    pub opened_at: u64,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct PersistedMarkedFolder {
    pub folder_path: String,
    pub marked_paths: Vec<String>,
    pub updated_at: u64,
}

#[derive(Debug, Serialize, Deserialize, Clone, PartialEq, Eq)]
pub struct QuickDestination {
    pub id: String,
    pub label: String,
    pub path: String,
}

#[derive(Debug, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ImageTransferMode {
    Copy,
    Move,
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ImageTransferSuccess {
    pub source_path: String,
    pub target_path: String,
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ImageTransferFailure {
    pub source_path: String,
    pub error: String,
}

#[derive(Debug, Serialize, Clone, PartialEq, Eq)]
pub struct ImageTransferResult {
    pub successes: Vec<ImageTransferSuccess>,
    pub failures: Vec<ImageTransferFailure>,
}

fn default_show_thumbnails() -> bool {
    true
}

fn default_show_image_captions() -> bool {
    true
}

fn default_prompt_projector_grid_on_open() -> bool {
    true
}

fn default_performance_mode() -> String {
    "balanced".to_string()
}

fn default_crop_save_mode() -> String {
    "copy".to_string()
}

fn default_slideshow_direction() -> String {
    "forward".to_string()
}

fn default_auto_refresh_folder() -> bool {
    true
}

fn default_update_channel() -> String {
    "stable".to_string()
}

fn default_saved_view_presets() -> Vec<String> {
    vec!["favorites".to_string(), "rated4".to_string(), "unreviewed".to_string()]
}

impl Default for AppSettings {
    fn default() -> Self {
        AppSettings {
            theme: "dark".to_string(),
            slideshow_interval_seconds: 4,
            slideshow_direction: default_slideshow_direction(),
            loop_slideshow: false,
            shuffle_slideshow: false,
            auto_fullscreen_on_slideshow: true,
            crop_save_mode: default_crop_save_mode(),
            mouse_wheel_behavior: "zoom".to_string(),
            default_fit_mode: "fit".to_string(),
            remember_window_bounds: true,
            window_x: None,
            window_y: None,
            window_width: None,
            window_height: None,
            last_window_display_key: None,
            window_bounds_by_display: HashMap::new(),
            sort_order: "name".to_string(),
            sort_direction: Some("ascending".to_string()),
            show_thumbnails: default_show_thumbnails(),
            show_image_captions: default_show_image_captions(),
            prompt_projector_grid_on_open: default_prompt_projector_grid_on_open(),
            open_projector_in_grid_view: false,
            performance_mode: default_performance_mode(),
            auto_refresh_folder: default_auto_refresh_folder(),
            update_channel: default_update_channel(),
            saved_view_presets: default_saved_view_presets(),
            recent_folders: Vec::new(),
            quick_destinations: Vec::new(),
            pinned_toolbar_actions: Vec::new(),
            external_editor_path: None,
            external_editor_label: None,
            persisted_marked_folders: Vec::new(),
            skip_delete_confirmation: false,
            sync_curation_to_xmp_sidecar: false,
        }
    }
}

pub(crate) fn is_supported_image_path(file_path: &Path) -> bool {
    let extension = file_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_lowercase())
        .unwrap_or_default();

    SUPPORTED_EXTENSIONS.contains(&extension.as_str())
}

pub(crate) fn image_file_from_path(file_path: &Path) -> Option<ImageFile> {
    if !is_supported_image_path(file_path) {
        return None;
    }

    let metadata = fs::metadata(file_path).ok()?;
    image_file_from_metadata(file_path, &metadata)
}

pub(crate) fn image_file_from_metadata(
    file_path: &Path,
    metadata: &fs::Metadata,
) -> Option<ImageFile> {
    if !metadata.is_file() || !is_supported_image_path(file_path) {
        return None;
    }

    let file_name = file_path.file_name().and_then(|n| n.to_str()).unwrap_or("").to_string();
    let extension = file_path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_lowercase())
        .unwrap_or_default();
    let size_bytes = metadata.len();
    let modified_at = metadata.modified().ok().map(filesystem_timestamp_token);
    let created_at = metadata.created().ok().map(filesystem_timestamp_token);
    let path = file_path.to_string_lossy().to_string();

    Some(ImageFile { path, file_name, extension, size_bytes, modified_at, created_at })
}

fn filesystem_timestamp_token(timestamp: SystemTime) -> String {
    timestamp.duration_since(UNIX_EPOCH).unwrap_or_default().as_nanos().to_string()
}

/// Get image metadata (dimensions, format, file size)
fn get_image_metadata_blocking(file_path: String) -> Result<ImageMetadata, String> {
    let path = Path::new(&file_path);
    if !path.is_file() {
        return Err(format!("'{}' is not a valid file", file_path));
    }

    image_resource_policy::validate_file_size(
        path,
        image_resource_policy::OperationClass::MetadataOnly,
    )
    .map_err(|error| policy_error(image_resource_policy::OperationClass::MetadataOnly, error))?;

    let file_metadata =
        fs::metadata(path).map_err(|e| format!("Failed to read file metadata: {}", e))?;
    let file_size_bytes = file_metadata.len();

    let extension =
        path.extension().and_then(|e| e.to_str()).map(|e| e.to_lowercase()).unwrap_or_default();
    let format_support = thumbnails::format_support_for_path(path);
    let codec_capability = native_codecs::codec_capability_for_path(path);

    let mut native_decode_supported = false;
    let mut codec_backend = native_codecs::CodecBackend::Unsupported;
    let mut format = format_label_for_extension(&extension);
    let mut support_note = format_support.support_note.map(str::to_string);

    let (width, height) = if codec_capability.metadata == native_codecs::CodecBackend::WindowsNative
    {
        match native_codecs::metadata_from_path(path) {
            Ok(native_metadata) => {
                native_decode_supported = true;
                codec_backend = native_codecs::CodecBackend::WindowsNative;
                if let Some(native_format) = native_metadata.format {
                    format = native_format.to_string();
                }
                support_note =
                    Some("Metadata is decoded through Windows Imaging Component.".to_string());
                (Some(native_metadata.width), Some(native_metadata.height))
            }
            Err(_) => rust_or_fallback_dimensions(
                path,
                codec_capability.metadata_fallback.unwrap_or(codec_capability.metadata),
                &mut codec_backend,
            ),
        }
    } else {
        rust_or_fallback_dimensions(path, codec_capability.metadata, &mut codec_backend)
    };

    if let (Some(width), Some(height)) = (width, height) {
        let limits = image_resource_policy::PolicyLimits::for_operation(
            image_resource_policy::OperationClass::MetadataOnly,
        );
        image_resource_policy::validate_dimensions(width, height, &limits).map_err(|error| {
            policy_error(image_resource_policy::OperationClass::MetadataOnly, error)
        })?;
    }

    Ok(ImageMetadata {
        width,
        height,
        file_size_bytes,
        format,
        codec_backend: codec_backend.as_str().to_string(),
        native_decode_supported,
        detail_backend: codec_capability.detail.as_str().to_string(),
        detail_supported: detail_supported_for_capability(
            codec_capability.detail,
            native_decode_supported,
            width,
            height,
        ),
        browser_renderable: format_support.browser_renderable,
        rust_decode_supported: format_support.rust_decode_supported,
        metadata_supported: format_support.metadata_supported,
        thumbnail_supported: format_support.thumbnail_supported,
        support_note,
    })
}

fn detail_supported_for_capability(
    detail_backend: native_codecs::CodecBackend,
    native_decode_supported: bool,
    width: Option<u32>,
    height: Option<u32>,
) -> bool {
    if width.unwrap_or_default() == 0 || height.unwrap_or_default() == 0 {
        return false;
    }

    match detail_backend {
        native_codecs::CodecBackend::RustImage => true,
        native_codecs::CodecBackend::WindowsNative => native_decode_supported,
        native_codecs::CodecBackend::BrowserRenderable
        | native_codecs::CodecBackend::Unsupported => false,
    }
}

fn rust_or_fallback_dimensions(
    path: &Path,
    fallback_backend: native_codecs::CodecBackend,
    codec_backend: &mut native_codecs::CodecBackend,
) -> (Option<u32>, Option<u32>) {
    match thumbnails::oriented_image_dimensions(path) {
        Ok((width, height)) => {
            *codec_backend = native_codecs::CodecBackend::RustImage;
            (Some(width), Some(height))
        }
        Err(_) => {
            *codec_backend = if fallback_backend == native_codecs::CodecBackend::BrowserRenderable {
                native_codecs::CodecBackend::BrowserRenderable
            } else {
                native_codecs::CodecBackend::Unsupported
            };
            (None, None)
        }
    }
}

fn format_label_for_extension(extension: &str) -> String {
    match extension {
        "jpg" | "jpeg" => "JPEG".to_string(),
        "png" => "PNG".to_string(),
        "webp" => "WebP".to_string(),
        "gif" => "GIF".to_string(),
        "bmp" => "BMP".to_string(),
        "tiff" | "tif" => "TIFF".to_string(),
        "heic" | "heif" => "HEIC".to_string(),
        "avif" => "AVIF".to_string(),
        "jxl" => "JPEG XL".to_string(),
        "svg" => "SVG".to_string(),
        "dng" => "DNG".to_string(),
        "cr2" | "cr3" => "Canon RAW".to_string(),
        "nef" | "nrw" => "Nikon RAW".to_string(),
        "arw" | "srf" | "sr2" => "Sony RAW".to_string(),
        "raf" => "Fujifilm RAW".to_string(),
        "orf" => "Olympus RAW".to_string(),
        "rw2" => "Panasonic RAW".to_string(),
        "pef" => "Pentax RAW".to_string(),
        "srw" => "Samsung RAW".to_string(),
        other => other.to_uppercase(),
    }
}

fn codec_health_report_blocking(app_cache_dir: PathBuf) -> CodecHealthReport {
    CodecHealthReport {
        platform: std::env::consts::OS.to_string(),
        entries: codec_health_entries(),
        generated_cache: thumbnails::generated_cache_summary(&app_cache_dir),
        runtime_stats: thumbnails::generated_asset_runtime_stats(),
    }
}

fn codec_health_entries() -> Vec<CodecHealthEntry> {
    vec![
        codec_health_entry(
            "JPEG detail",
            &["jpg", "jpeg"],
            "Rust decoder with libjpeg-turbo regional tiles.",
        ),
        codec_health_entry(
            "Standard stills",
            &["png", "webp", "gif", "bmp", "tiff", "tif", "avif"],
            "Rust decoder path; very large non-JPEG files stay preview-first.",
        ),
        codec_health_entry(
            "HEIC / HEIF",
            &["heic", "heif"],
            "Windows native codec enables previews, thumbnails, metadata, and detail tiles.",
        ),
        codec_health_entry(
            "Camera RAW",
            &["dng", "cr2", "cr3", "nef", "nrw", "arw", "srf", "sr2", "raf", "orf", "rw2", "pef", "srw"],
            "Windows native codec is tried for thumbnails and previews; placeholders and XMP stay available.",
        ),
        codec_health_entry(
            "SVG",
            &["svg"],
            "Browser-renderable image with generated placeholder thumbnails.",
        ),
    ]
}

fn codec_health_entry(label: &str, extensions: &[&str], note: &str) -> CodecHealthEntry {
    let capability = native_codecs::codec_capability_for_extension(extensions[0]);
    let uses_native = [
        capability.metadata,
        capability.metadata_fallback.unwrap_or(native_codecs::CodecBackend::Unsupported),
        capability.thumbnail,
        capability.detail,
    ]
    .contains(&native_codecs::CodecBackend::WindowsNative);
    let native_health =
        uses_native.then(|| native_codecs::native_decoder_health_for_extensions(extensions));
    let status = codec_health_status(capability, native_health.as_ref());

    CodecHealthEntry {
        label: label.to_string(),
        extensions: extensions.iter().map(|extension| (*extension).to_string()).collect(),
        metadata_backend: capability.metadata.as_str().to_string(),
        thumbnail_backend: capability.thumbnail.as_str().to_string(),
        detail_backend: capability.detail.as_str().to_string(),
        native_decoder_available: native_health.as_ref().map(|health| health.available),
        native_decoder_names: native_health
            .as_ref()
            .map(|health| health.decoder_names.clone())
            .unwrap_or_default(),
        native_supported_extensions: native_health
            .as_ref()
            .map(|health| health.supported_extensions.clone())
            .unwrap_or_default(),
        native_missing_extensions: native_health
            .as_ref()
            .map(|health| health.missing_extensions.clone())
            .unwrap_or_default(),
        native_error: native_health.and_then(|health| health.error),
        status,
        note: note.to_string(),
    }
}

fn codec_health_status(
    capability: native_codecs::CodecCapability,
    native_health: Option<&native_codecs::NativeDecoderHealth>,
) -> String {
    if let Some(health) = native_health {
        if health.available {
            return "native-ready".to_string();
        }
        if !health.supported_extensions.is_empty() {
            return "partial".to_string();
        }
        return "fallback".to_string();
    }

    if capability.detail == native_codecs::CodecBackend::Unsupported {
        "preview-first".to_string()
    } else {
        "ready".to_string()
    }
}

#[tauri::command]
pub async fn get_codec_health(
    app: AppHandle,
    window: tauri::WebviewWindow,
    executor: tauri::State<'_, MediaExecutor>,
    request: Option<MediaRequest>,
) -> Result<CodecHealthReport, String> {
    crate::authority::main_only(window.label())?;
    let app_cache_dir =
        app.path().app_cache_dir().map_err(|e| format!("Failed to get app cache dir: {}", e))?;
    executor
        .execute(request, Priority::BackgroundPreload, None, move || {
            Ok(codec_health_report_blocking(app_cache_dir))
        })
        .await
}

#[tauri::command]
pub async fn clear_generated_image_cache(
    app: AppHandle,
    window: tauri::WebviewWindow,
    executor: tauri::State<'_, MediaExecutor>,
    request: Option<MediaRequest>,
    scope: GeneratedCacheCommandScope,
) -> Result<thumbnails::GeneratedCacheSummary, String> {
    crate::authority::main_only(window.label())?;
    let app_cache_dir =
        app.path().app_cache_dir().map_err(|e| format!("Failed to get app cache dir: {}", e))?;
    executor
        .execute(request, Priority::BackgroundPreload, None, move || {
            thumbnails::clear_generated_cache(&app_cache_dir, scope.into())
        })
        .await
}

#[tauri::command]
pub async fn retry_native_codecs(window: tauri::WebviewWindow) -> Result<usize, String> {
    crate::authority::main_only(window.label())?;
    Ok(thumbnails::clear_raw_native_decode_failure_cache())
}

#[tauri::command]
pub fn trim_idle_media_caches(window: tauri::WebviewWindow) -> Result<(), String> {
    crate::authority::main_only(window.label())?;
    thumbnails::trim_tile_source_cache();
    crate::animation::clear_animation_decoder_cache();
    crate::ai::trim_idle_ai_caches();
    Ok(())
}

#[derive(Debug, Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum WebviewMemoryTarget {
    Normal,
    Low,
}

#[tauri::command]
pub fn set_webview_memory_usage_target(
    window: tauri::WebviewWindow,
    target: WebviewMemoryTarget,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
            COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        };
        use windows_core::Interface;

        let level = match target {
            WebviewMemoryTarget::Low => COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW,
            WebviewMemoryTarget::Normal => COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        };
        window
            .with_webview(move |webview| unsafe {
                let Ok(core) = webview.controller().CoreWebView2() else {
                    return;
                };
                if let Ok(webview19) = core.cast::<ICoreWebView2_19>() {
                    let _ = webview19.SetMemoryUsageTargetLevel(level);
                }
            })
            .map_err(|error| error.to_string())?;
    }
    #[cfg(not(windows))]
    {
        let _ = (window, target);
    }
    Ok(())
}

fn rotation_save_strategy(extension: &str, rotation_degrees: i32) -> Option<RotationSaveStrategy> {
    let normalized = rotation_degrees.rem_euclid(360);
    if normalized == 0 {
        return None;
    }

    if !matches!(normalized, 90 | 180 | 270) {
        return None;
    }

    Some(match extension {
        "jpg" | "jpeg" => RotationSaveStrategy::LosslessJpegThenFallback,
        "bmp" | "png" | "webp" => RotationSaveStrategy::Reencode,
        _ => RotationSaveStrategy::Unsupported,
    })
}

fn rotation_transform_op(rotation_degrees: i32) -> Option<TransformOp> {
    match rotation_degrees.rem_euclid(360) {
        90 => Some(TransformOp::Rot90),
        180 => Some(TransformOp::Rot180),
        270 => Some(TransformOp::Rot270),
        _ => None,
    }
}

fn write_dynamic_image(
    image: &image::DynamicImage,
    output_path: &Path,
    error_prefix: &str,
) -> Result<(), String> {
    let extension = output_path
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_lowercase())
        .unwrap_or_default();

    let write_result = if matches!(extension.as_str(), "jpg" | "jpeg") {
        image::DynamicImage::ImageRgb8(image.to_rgb8()).save(output_path)
    } else {
        image.save(output_path)
    };

    write_result.map_err(|e| format!("{}: {}", error_prefix, e))
}

fn write_high_quality_image(
    image: &image::DynamicImage,
    output_path: &Path,
    error_prefix: &str,
) -> Result<(), String> {
    let extension = output_path
        .extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_lowercase())
        .unwrap_or_default();

    if !matches!(extension.as_str(), "jpg" | "jpeg") {
        return write_dynamic_image(image, output_path, error_prefix);
    }

    let mut output_file =
        fs::File::create(output_path).map_err(|e| format!("{}: {}", error_prefix, e))?;
    let rgb_image = image::DynamicImage::ImageRgb8(image.to_rgb8());
    let mut encoder = image::codecs::jpeg::JpegEncoder::new_with_quality(&mut output_file, 95);
    encoder.encode_image(&rgb_image).map_err(|e| format!("{}: {}", error_prefix, e))
}

struct TempFileGuard {
    path: Option<PathBuf>,
}

impl TempFileGuard {
    fn new(path: PathBuf) -> Self {
        Self { path: Some(path) }
    }

    fn path(&self) -> &Path {
        self.path.as_deref().expect("TempFileGuard path accessed after disarm")
    }

    fn disarm(&mut self) {
        self.path = None;
    }
}

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if let Some(path) = self.path.take() {
            let _ = fs::remove_file(path);
        }
    }
}

const OUTPUT_EXISTS_ERROR: &str = "Output path already exists; choose a new file name";

fn publish_temp_copy_no_overwrite(
    temp_path: &Path,
    output_path: &Path,
    error_prefix: &str,
) -> Result<(), String> {
    if fs::symlink_metadata(output_path).is_ok() {
        return Err(OUTPUT_EXISTS_ERROR.to_string());
    }

    #[cfg(windows)]
    {
        use windows::core::PCWSTR;
        use windows::Win32::Foundation::{ERROR_ALREADY_EXISTS, ERROR_FILE_EXISTS};
        use windows::Win32::Storage::FileSystem::{MoveFileExW, MOVE_FILE_FLAGS};

        let temp_wide = crate::atomic_file::encode_windows_api_path(temp_path)?;
        let output_wide = crate::atomic_file::encode_windows_api_path(output_path)?;
        // SAFETY: both buffers are null-terminated UTF-16 paths alive across the call.
        // Passing `MOVE_FILE_FLAGS(0)` (without `MOVEFILE_REPLACE_EXISTING`) guarantees an atomic
        // same-volume rename that refuses to overwrite an existing destination file or symlink.
        unsafe {
            MoveFileExW(
                PCWSTR(temp_wide.as_ptr()),
                PCWSTR(output_wide.as_ptr()),
                MOVE_FILE_FLAGS(0),
            )
        }
        .map_err(|err| {
            if err.code() == ERROR_ALREADY_EXISTS.to_hresult()
                || err.code() == ERROR_FILE_EXISTS.to_hresult()
            {
                OUTPUT_EXISTS_ERROR.to_string()
            } else {
                format!("{error_prefix}: {err}")
            }
        })
    }

    #[cfg(not(windows))]
    {
        match fs::hard_link(temp_path, output_path) {
            Ok(()) => {
                let _ = fs::remove_file(temp_path);
                Ok(())
            }
            Err(err) if err.kind() == io::ErrorKind::AlreadyExists => {
                Err(OUTPUT_EXISTS_ERROR.to_string())
            }
            Err(err)
                if matches!(
                    err.kind(),
                    io::ErrorKind::Unsupported
                        | io::ErrorKind::CrossesDevices
                        | io::ErrorKind::PermissionDenied
                ) =>
            {
                match copy_file_exclusive(temp_path, output_path) {
                    Ok(()) => {
                        let _ = fs::remove_file(temp_path);
                        Ok(())
                    }
                    Err(ExclusiveWriteError::AlreadyExists) => Err(OUTPUT_EXISTS_ERROR.to_string()),
                    Err(ExclusiveWriteError::Other(copy_err)) => {
                        Err(format!("{error_prefix}: {copy_err}"))
                    }
                }
            }
            Err(err) => Err(format!("{error_prefix}: {err}")),
        }
    }
}

fn persist_temp_copy(
    temp_guard: &mut TempFileGuard,
    output_path: &Path,
    allow_existing: bool,
    error_prefix: &str,
) -> Result<(), String> {
    let result = if !allow_existing {
        publish_temp_copy_no_overwrite(temp_guard.path(), output_path, error_prefix)
    } else if fs::symlink_metadata(output_path).is_ok() {
        replace_file_safely(temp_guard.path(), output_path)
    } else {
        fs::rename(temp_guard.path(), output_path).map_err(|err| format!("{error_prefix}: {err}"))
    };
    if result.is_ok() {
        temp_guard.disarm();
    }
    result
}

fn restore_normal_orientation(
    metadata: Option<&[u8]>,
    temp_guard: &mut TempFileGuard,
    context: &str,
) -> Result<(), String> {
    if let Some(metadata) = metadata {
        if let Err(error) = crate::image_metadata::write_edit_exif(temp_guard.path(), metadata) {
            if error.starts_with("Unable to finalize owned metadata output:")
                && !error.ends_with("; original recovery: restored")
            {
                // `write_edit_exif` moved our temp file to a backup and could not confirm clean
                // rollback; do not delete a concurrent file that may now occupy this path.
                temp_guard.disarm();
            }
            return Err(format!("Failed to preserve metadata after {context}: {error}"));
        }
    }

    Ok(())
}

fn is_jpeg_path(path: &Path) -> bool {
    path.extension()
        .and_then(|value| value.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("jpg") || ext.eq_ignore_ascii_case("jpeg"))
}

fn has_non_normal_exif_orientation(jpeg_bytes: &[u8]) -> bool {
    let mut cursor = io::Cursor::new(jpeg_bytes);
    let Ok(exif_data) = exif::Reader::new().read_from_container(&mut cursor) else {
        return false;
    };
    exif_data
        .get_field(exif::Tag::Orientation, exif::In::PRIMARY)
        .and_then(|field| field.value.get_uint(0))
        .is_some_and(|orientation| orientation != 1)
}

fn try_lossless_jpeg_crop_bytes(
    jpeg_bytes: &[u8],
    crop_rect: CropRect,
    rotation_degrees: i32,
) -> Option<Vec<u8>> {
    if rotation_degrees.rem_euclid(360) != 0 {
        return None;
    }
    if has_non_normal_exif_orientation(jpeg_bytes) {
        return None;
    }
    let decoder = libjpeg_turbo_rs::Decoder::new(jpeg_bytes).ok()?;
    let header = decoder.header();
    if header.is_lossless || header.components.is_empty() {
        return None;
    }
    let width = u32::from(header.width);
    let height = u32::from(header.height);
    if validate_crop_rect(crop_rect, width, height).is_err() {
        return None;
    }
    let max_h = header
        .components
        .iter()
        .map(|component| u32::from(component.horizontal_sampling))
        .max()
        .unwrap_or(0);
    let max_v = header
        .components
        .iter()
        .map(|component| u32::from(component.vertical_sampling))
        .max()
        .unwrap_or(0);
    if max_h == 0 || max_v == 0 || max_h > 4 || max_v > 4 {
        return None;
    }
    let mcu_w = max_h * 8;
    let mcu_h = max_v * 8;
    if !crop_rect.x.is_multiple_of(mcu_w) || !crop_rect.y.is_multiple_of(mcu_h) {
        return None;
    }

    libjpeg_turbo_rs::transform_jpeg_with_options(
        jpeg_bytes,
        &TransformOptions {
            op: TransformOp::None,
            crop: Some(libjpeg_turbo_rs::CropRegion {
                x: crop_rect.x as usize,
                y: crop_rect.y as usize,
                width: crop_rect.width as usize,
                height: crop_rect.height as usize,
            }),
            trim: false,
            perfect: true,
            copy_markers: MarkerCopyMode::All,
            ..Default::default()
        },
    )
    .ok()
}

fn try_lossless_jpeg_crop(
    source: &image_resource_policy::ImageSource,
    crop_rect: CropRect,
    rotation_degrees: i32,
    operation: image_resource_policy::OperationClass,
) -> Result<Option<Vec<u8>>, String> {
    if rotation_degrees.rem_euclid(360) != 0 {
        return Ok(None);
    }
    let (source_width, source_height) = validate_source_for_operation(source, operation)?;
    let limits = image_resource_policy::PolicyLimits::for_operation(operation);
    if image_resource_policy::validate_output_dimensions(crop_rect.width, crop_rect.height, &limits)
        .is_err()
        || image_resource_policy::validate_lossless_rotation_memory(
            source_width,
            source_height,
            source.encoded_len(),
        )
        .is_err()
    {
        return Ok(None);
    }
    let jpeg_bytes = source.read_bytes().map_err(|error| policy_error(operation, error))?;
    Ok(try_lossless_jpeg_crop_bytes(&jpeg_bytes, crop_rect, rotation_degrees))
}

fn write_bytes_atomically_to_copy(
    output_path: &Path,
    bytes: &[u8],
    error_prefix: &str,
) -> Result<(), String> {
    let mut temp_guard = TempFileGuard::new(build_crop_temp_path(output_path)?);
    fs::write(temp_guard.path(), bytes).map_err(|err| format!("{error_prefix}: {err}"))?;
    persist_temp_copy(&mut temp_guard, output_path, false, error_prefix)
}

fn try_lossless_jpeg_rotation_bytes(
    jpeg_bytes: &[u8],
    rotation_degrees: i32,
) -> Result<Vec<u8>, String> {
    let transform = rotation_transform_op(rotation_degrees)
        .ok_or_else(|| format!("Unsupported rotation degrees: {}", rotation_degrees))?;

    libjpeg_turbo_rs::transform_jpeg_with_options(
        jpeg_bytes,
        &TransformOptions {
            op: transform,
            perfect: true,
            copy_markers: MarkerCopyMode::All,
            ..Default::default()
        },
    )
    .map_err(|e| format!("Lossless JPEG transform failed: {}", e))
}

/// Get image metadata (dimensions, format, file size)
pub async fn get_image_metadata(
    executor: tauri::State<'_, MediaExecutor>,
    request: Option<MediaRequest>,
    file_path: String,
) -> Result<ImageMetadata, String> {
    executor
        .execute(request, Priority::CurrentMetadata, None, move || {
            get_image_metadata_blocking(file_path)
        })
        .await
}

/// Read a same-basename LoRA caption sidecar (`.txt`, then `.caption`) when present.
pub async fn get_image_caption(
    executor: tauri::State<'_, MediaExecutor>,
    request: Option<MediaRequest>,
    file_path: String,
) -> Result<Option<ImageCaption>, String> {
    executor
        .execute(request, Priority::CurrentMetadata, None, move || {
            get_image_caption_blocking(file_path)
        })
        .await
}

/// Read bounded ComfyUI Prompt/workflow text from PNG chunks without decoding image pixels.
pub async fn get_embedded_comfy_metadata(
    executor: tauri::State<'_, MediaExecutor>,
    request: Option<MediaRequest>,
    file_path: String,
) -> Result<EmbeddedComfyMetadata, String> {
    executor
        .execute(request, Priority::CurrentMetadata, None, move || {
            Ok(get_embedded_comfy_metadata_blocking(file_path))
        })
        .await
}

#[cfg(test)]
fn get_preview_image_blocking(
    file_path: String,
    max_dimension: u32,
    invalidation_bust: Option<u64>,
    app_cache_dir: PathBuf,
) -> Result<thumbnails::GeneratedImageAsset, String> {
    let generation = thumbnails::CacheGeneration::capture(&app_cache_dir.join("previews"))?;
    get_preview_image_blocking_admitted(
        file_path,
        max_dimension,
        invalidation_bust,
        app_cache_dir,
        generation,
    )
}

fn get_preview_image_blocking_admitted(
    file_path: String,
    max_dimension: u32,
    invalidation_bust: Option<u64>,
    app_cache_dir: PathBuf,
    generation: thumbnails::CacheGeneration,
) -> Result<thumbnails::GeneratedImageAsset, String> {
    let path = Path::new(&file_path);
    if !path.is_file() {
        return Err(format!("'{}' is not a valid file", file_path));
    }

    image_resource_policy::validate_requested_dimension(
        max_dimension,
        image_resource_policy::OperationClass::Preview,
    )
    .map_err(|error| policy_error(image_resource_policy::OperationClass::Preview, error))?;
    image_resource_policy::validate_file_size(path, image_resource_policy::OperationClass::Preview)
        .map_err(|error| policy_error(image_resource_policy::OperationClass::Preview, error))?;

    let metadata = thumbnails::resolve_source_metadata(path, None, None)?;
    let preview_cache_dir = app_cache_dir.join("previews");
    thumbnails::get_or_create_preview_with_generation(
        path,
        &metadata,
        &preview_cache_dir,
        max_dimension,
        invalidation_bust,
        generation,
    )
}

pub async fn get_preview_image(
    app: AppHandle,
    executor: tauri::State<'_, MediaExecutor>,
    request: Option<MediaRequest>,
    file_path: String,
    max_dimension: u32,
    invalidation_bust: Option<u64>,
) -> Result<thumbnails::GeneratedImageAsset, String> {
    let app_cache_dir =
        app.path().app_cache_dir().map_err(|e| format!("Failed to get app cache dir: {}", e))?;
    let generation = thumbnails::CacheGeneration::capture(&app_cache_dir.join("previews"))?;
    let key = Some(format!(
        "preview:{}:{file_path:?}:{max_dimension}:{invalidation_bust:?}",
        generation.epoch()
    ));
    executor
        .execute(request, Priority::CurrentPreview, key, move || {
            get_preview_image_blocking_admitted(
                file_path,
                max_dimension,
                invalidation_bust,
                app_cache_dir,
                generation,
            )
        })
        .await
}

#[cfg(test)]
#[allow(clippy::too_many_arguments)]
fn get_image_tile_blocking(
    file_path: String,
    source_width: u32,
    source_height: u32,
    tile_size: u32,
    tile_x: u32,
    tile_y: u32,
    app_cache_dir: PathBuf,
) -> Result<thumbnails::GeneratedImageAsset, String> {
    let generation = thumbnails::CacheGeneration::capture(&app_cache_dir.join("tiles"))?;
    get_image_tile_blocking_admitted(
        file_path,
        source_width,
        source_height,
        tile_size,
        tile_x,
        tile_y,
        app_cache_dir,
        generation,
    )
}

#[allow(clippy::too_many_arguments)]
fn get_image_tile_blocking_admitted(
    file_path: String,
    source_width: u32,
    source_height: u32,
    tile_size: u32,
    tile_x: u32,
    tile_y: u32,
    app_cache_dir: PathBuf,
    generation: thumbnails::CacheGeneration,
) -> Result<thumbnails::GeneratedImageAsset, String> {
    let path = Path::new(&file_path);
    if !path.is_file() {
        return Err(format!("'{}' is not a valid file", file_path));
    }

    let (actual_width, actual_height) = tile_source_dimensions(path)?;
    if actual_width != source_width || actual_height != source_height {
        return Err(format!(
            "Tile source dimensions are stale: expected {}x{}, found {}x{}",
            source_width, source_height, actual_width, actual_height
        ));
    }

    let metadata = thumbnails::resolve_source_metadata(path, None, None)?;
    let tile_cache_dir = app_cache_dir.join("tiles");
    thumbnails::get_or_create_tile_with_generation(
        path,
        &metadata,
        &tile_cache_dir,
        thumbnails::TileRequest { source_width, source_height, tile_size, tile_x, tile_y },
        generation,
    )
}

fn tile_source_dimensions(path: &Path) -> Result<(u32, u32), String> {
    if native_codecs::should_prefer_native_detail(path) {
        return native_codecs::metadata_from_path(path)
            .map(|metadata| (metadata.width, metadata.height))
            .map_err(|e| format!("Failed to read native tile source dimensions: {}", e));
    }

    thumbnails::oriented_image_dimensions_for_operation(
        path,
        image_resource_policy::OperationClass::Tile,
    )
}

#[allow(clippy::too_many_arguments)] // Preserve existing IPC fields plus executor/request metadata.
pub async fn get_image_tile(
    app: AppHandle,
    executor: tauri::State<'_, MediaExecutor>,
    request: Option<MediaRequest>,
    file_path: String,
    source_width: u32,
    source_height: u32,
    tile_size: u32,
    tile_x: u32,
    tile_y: u32,
) -> Result<thumbnails::GeneratedImageAsset, String> {
    let app_cache_dir =
        app.path().app_cache_dir().map_err(|e| format!("Failed to get app cache dir: {}", e))?;
    let generation = thumbnails::CacheGeneration::capture(&app_cache_dir.join("tiles"))?;
    let key = Some(format!(
        "tile:{}:{file_path:?}:{source_width}:{source_height}:{tile_size}:{tile_x}:{tile_y}",
        generation.epoch()
    ));
    executor
        .execute(request, Priority::CurrentFull, key, move || {
            get_image_tile_blocking_admitted(
                file_path,
                source_width,
                source_height,
                tile_size,
                tile_x,
                tile_y,
                app_cache_dir,
                generation,
            )
        })
        .await
}

fn build_copy_name(file_stem: &str, extension: &str, attempt: u32) -> String {
    let suffix = if attempt == 0 { " copy".to_string() } else { format!(" copy {}", attempt + 1) };

    if extension.is_empty() {
        format!("{}{}", file_stem, suffix)
    } else {
        format!("{}{}.{}", file_stem, suffix, extension)
    }
}

fn build_destination_candidate_path(
    source_path: &Path,
    destination_folder: &Path,
    attempt: Option<u32>,
) -> Result<PathBuf, String> {
    if attempt.is_none() {
        let file_name =
            source_path.file_name().ok_or_else(|| "Source file name is missing".to_string())?;
        return Ok(destination_folder.join(file_name));
    }

    let file_stem = source_path
        .file_stem()
        .and_then(|value| value.to_str())
        .ok_or_else(|| "Source file stem is invalid".to_string())?;
    let extension = source_path.extension().and_then(|value| value.to_str()).unwrap_or_default();
    Ok(destination_folder.join(build_copy_name(file_stem, extension, attempt.unwrap_or(0))))
}

fn destination_entry_exists(path: &Path) -> Result<bool, String> {
    match fs::symlink_metadata(path) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(error) => {
            Err(format!("Failed to inspect destination path '{}': {}", path.display(), error))
        }
    }
}

fn paths_match(left: &Path, right: &Path) -> bool {
    let left_key = match dunce::canonicalize(left) {
        Ok(canonical) => crate::authority::path_key(&canonical),
        Err(_) => crate::authority::path_key(left),
    };
    let right_key = match dunce::canonicalize(right) {
        Ok(canonical) => crate::authority::path_key(&canonical),
        Err(_) => crate::authority::path_key(right),
    };
    left_key == right_key
}

fn read_full_chunk<R: Read>(reader: &mut R, buffer: &mut [u8]) -> io::Result<usize> {
    let mut total = 0;
    while total < buffer.len() {
        match reader.read(&mut buffer[total..]) {
            Ok(0) => break,
            Ok(count) => total += count,
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error),
        }
    }
    Ok(total)
}

fn readers_match_by_content<L: Read, R: Read>(
    left: &mut L,
    right: &mut R,
) -> Result<bool, (bool, io::Error)> {
    let mut left_buffer = [0_u8; 8192];
    let mut right_buffer = [0_u8; 8192];
    loop {
        let left_read = read_full_chunk(left, &mut left_buffer).map_err(|error| (true, error))?;
        let right_read =
            read_full_chunk(right, &mut right_buffer).map_err(|error| (false, error))?;

        if left_read != right_read {
            return Ok(false);
        }

        if left_read == 0 {
            return Ok(true);
        }

        if left_buffer[..left_read] != right_buffer[..right_read] {
            return Ok(false);
        }
    }
}

fn files_match_by_content(left: &Path, right: &Path) -> Result<bool, String> {
    let left_metadata = fs::metadata(left).map_err(|error| {
        format!("Failed to inspect source file '{}': {}", left.display(), error)
    })?;
    let right_metadata = fs::metadata(right).map_err(|error| {
        format!("Failed to inspect destination file '{}': {}", right.display(), error)
    })?;

    if left_metadata.len() != right_metadata.len() {
        return Ok(false);
    }

    let mut left_file = fs::File::open(left)
        .map_err(|error| format!("Failed to open source file '{}': {}", left.display(), error))?;
    let mut right_file = fs::File::open(right).map_err(|error| {
        format!("Failed to open destination file '{}': {}", right.display(), error)
    })?;

    readers_match_by_content(&mut left_file, &mut right_file).map_err(|(is_left, error)| {
        if is_left {
            format!("Failed to read source file '{}': {}", left.display(), error)
        } else {
            format!("Failed to read destination file '{}': {}", right.display(), error)
        }
    })
}

fn next_destination_candidate(
    source_path: &Path,
    destination_folder: &Path,
) -> Result<PathBuf, String> {
    let preferred_path = build_destination_candidate_path(source_path, destination_folder, None)?;
    if !destination_entry_exists(&preferred_path)? {
        return Ok(preferred_path);
    }

    for attempt in 0..10_000 {
        let candidate =
            build_destination_candidate_path(source_path, destination_folder, Some(attempt))?;
        if !destination_entry_exists(&candidate)? {
            return Ok(candidate);
        }
    }

    Err("Unable to resolve a unique destination file name".to_string())
}

fn existing_matching_destination(
    source_path: &Path,
    destination_folder: &Path,
) -> Result<Option<PathBuf>, String> {
    let preferred_path = build_destination_candidate_path(source_path, destination_folder, None)?;
    if !destination_entry_exists(&preferred_path)? {
        return Ok(None);
    }

    // Content deduplication must never read through a destination alias outside
    // the native-selected directory (including an existing reparse-point file).
    let resolved = dunce::canonicalize(&preferred_path).map_err(|error| error.to_string())?;
    let parent = dunce::canonicalize(destination_folder).map_err(|error| error.to_string())?;
    let expected_direct_child = preferred_path
        .file_name()
        .map(|file_name| parent.join(file_name))
        .ok_or_else(|| "AUTHORITY_OUTPUT_ALIAS".to_string())?;
    if !crate::authority::contained(&parent, &resolved)
        || crate::authority::path_key(&resolved)
            != crate::authority::path_key(&expected_direct_child)
    {
        return Err("AUTHORITY_OUTPUT_ALIAS".into());
    }

    if paths_match(source_path, &preferred_path)
        || files_match_by_content(source_path, &preferred_path)?
    {
        return Ok(Some(preferred_path));
    }

    Ok(None)
}

enum ExclusiveWriteError {
    AlreadyExists,
    Other(String),
}

fn copy_file_exclusive(
    source_path: &Path,
    destination_path: &Path,
) -> Result<(), ExclusiveWriteError> {
    let mut source_file = fs::File::open(source_path).map_err(|error| {
        ExclusiveWriteError::Other(format!("Failed to open source file for copy: {}", error))
    })?;
    let mut destination_file =
        fs::OpenOptions::new().write(true).create_new(true).open(destination_path).map_err(
            |error| {
                if error.kind() == io::ErrorKind::AlreadyExists {
                    ExclusiveWriteError::AlreadyExists
                } else {
                    ExclusiveWriteError::Other(format!(
                        "Failed to create destination file '{}': {}",
                        destination_path.display(),
                        error
                    ))
                }
            },
        )?;

    io::copy(&mut source_file, &mut destination_file).map_err(|error| {
        let _ = fs::remove_file(destination_path);
        ExclusiveWriteError::Other(format!("Failed to copy image to destination: {}", error))
    })?;

    destination_file.sync_all().map_err(|error| {
        let _ = fs::remove_file(destination_path);
        ExclusiveWriteError::Other(format!(
            "Failed to flush destination file '{}': {}",
            destination_path.display(),
            error
        ))
    })?;

    Ok(())
}

fn copy_image_to_folder_blocking(
    file_path: String,
    destination_folder: String,
) -> Result<String, String> {
    let source_path = Path::new(&file_path);
    if !source_path.is_file() {
        return Err(format!("'{}' is not a valid file", file_path));
    }

    let destination_path = Path::new(&destination_folder);
    if !destination_path.is_dir() {
        return Err(format!("'{}' is not a valid destination folder", destination_folder));
    }

    if let Some(existing_path) = existing_matching_destination(source_path, destination_path)? {
        return Ok(existing_path.to_string_lossy().to_string());
    }

    for _ in 0..10_000 {
        let target_path = next_destination_candidate(source_path, destination_path)?;
        match copy_file_exclusive(source_path, &target_path) {
            Ok(()) => return Ok(target_path.to_string_lossy().to_string()),
            Err(ExclusiveWriteError::AlreadyExists) => continue,
            Err(ExclusiveWriteError::Other(error)) => return Err(error),
        }
    }

    Err("Unable to resolve a unique destination file name".to_string())
}

fn is_cross_device_rename_error(error: &std::io::Error) -> bool {
    matches!(error.raw_os_error(), Some(17 | 18))
}

fn move_file_no_overwrite(
    source_path: &Path,
    target_path: &Path,
) -> Result<(), ExclusiveWriteError> {
    match fs::hard_link(source_path, target_path) {
        Ok(()) => {
            if let Err(remove_error) = fs::remove_file(source_path) {
                let _ = fs::remove_file(target_path);
                return Err(ExclusiveWriteError::Other(format!(
                    "Failed to remove source file after move: {}",
                    remove_error
                )));
            }
            Ok(())
        }
        Err(link_error) if link_error.kind() == io::ErrorKind::AlreadyExists => {
            Err(ExclusiveWriteError::AlreadyExists)
        }
        Err(link_error) if is_cross_device_rename_error(&link_error) => {
            copy_file_exclusive(source_path, target_path)?;
            if let Err(remove_error) = fs::remove_file(source_path) {
                let _ = fs::remove_file(target_path);
                return Err(ExclusiveWriteError::Other(format!(
                    "Move fallback copied the file but could not remove the source: {}",
                    remove_error
                )));
            }
            Ok(())
        }
        Err(link_error) => {
            copy_file_exclusive(source_path, target_path).map_err(
                |copy_error| match copy_error {
                    ExclusiveWriteError::AlreadyExists => ExclusiveWriteError::AlreadyExists,
                    ExclusiveWriteError::Other(copy_message) => {
                        ExclusiveWriteError::Other(format!(
                            "Failed to move image to destination: {}. Fallback copy error: {}",
                            link_error, copy_message
                        ))
                    }
                },
            )?;

            if let Err(remove_error) = fs::remove_file(source_path) {
                let _ = fs::remove_file(target_path);
                return Err(ExclusiveWriteError::Other(format!(
                    "Move fallback copied the file but could not remove the source: {}",
                    remove_error
                )));
            }

            Ok(())
        }
    }
}

fn move_image_to_folder_blocking(
    file_path: String,
    destination_folder: String,
) -> Result<String, String> {
    let source_path = Path::new(&file_path);
    if !source_path.is_file() {
        return Err(format!("'{}' is not a valid file", file_path));
    }

    let destination_path = Path::new(&destination_folder);
    if !destination_path.is_dir() {
        return Err(format!("'{}' is not a valid destination folder", destination_folder));
    }

    if let Some(existing_path) = existing_matching_destination(source_path, destination_path)? {
        if !paths_match(source_path, &existing_path) {
            fs::remove_file(source_path).map_err(|error| {
                format!("Failed to remove source file after matched move: {}", error)
            })?;
        }
        return Ok(existing_path.to_string_lossy().to_string());
    }

    for _ in 0..10_000 {
        let target_path = next_destination_candidate(source_path, destination_path)?;
        match move_file_no_overwrite(source_path, &target_path) {
            Ok(()) => return Ok(target_path.to_string_lossy().to_string()),
            Err(ExclusiveWriteError::AlreadyExists) => continue,
            Err(ExclusiveWriteError::Other(error)) => return Err(error),
        }
    }

    Err("Unable to resolve a unique destination file name".to_string())
}

pub(crate) fn transfer_images_to_folder_blocking(
    file_paths: Vec<String>,
    destination_folder: String,
    mode: ImageTransferMode,
) -> ImageTransferResult {
    let mut successes = Vec::new();
    let mut failures = Vec::new();

    for source_path in file_paths {
        let result = match mode {
            ImageTransferMode::Copy => {
                copy_image_to_folder_blocking(source_path.clone(), destination_folder.clone())
            }
            ImageTransferMode::Move => {
                move_image_to_folder_blocking(source_path.clone(), destination_folder.clone())
            }
        };

        match result {
            Ok(target_path) => successes.push(ImageTransferSuccess { source_path, target_path }),
            Err(error) => failures.push(ImageTransferFailure { source_path, error }),
        }
    }

    ImageTransferResult { successes, failures }
}

fn decode_image_for_clipboard(path: &Path) -> Result<image::RgbaImage, String> {
    if !path.is_file() {
        return Err(format!("'{}' is not a valid file", path.display()));
    }
    let source = image_resource_policy::ImageSource::open(
        path,
        image_resource_policy::OperationClass::Clipboard,
    )
    .map_err(|error| policy_error(image_resource_policy::OperationClass::Clipboard, error))?;
    let img =
        open_image_with_resource_limits(&source, image_resource_policy::OperationClass::Clipboard)?;
    Ok(img.into_rgba8())
}

/// Copy an image file to the OS clipboard
fn copy_image_to_clipboard_blocking(file_path: String) -> Result<(), String> {
    let path = Path::new(&file_path);
    let rgba = decode_image_for_clipboard(path)?;
    let (width, height) = rgba.dimensions();
    let image_data = arboard::ImageData {
        width: width as usize,
        height: height as usize,
        bytes: std::borrow::Cow::Owned(rgba.into_raw()),
    };
    let mut clipboard =
        arboard::Clipboard::new().map_err(|e| format!("Failed to initialize clipboard: {}", e))?;
    crate::media_executor::checkpoint()?;
    clipboard
        .set_image(image_data)
        .map_err(|e| format!("Failed to copy image to clipboard: {}", e))?;
    Ok(())
}

/// Copy an image file to the OS clipboard
pub async fn copy_image_to_clipboard(
    executor: tauri::State<'_, MediaExecutor>,
    request: Option<MediaRequest>,
    file_path: String,
) -> Result<(), String> {
    executor
        .execute(request, Priority::ExplicitEdit, None, move || {
            copy_image_to_clipboard_blocking(file_path)
        })
        .await
}

pub(crate) fn open_in_external_application_blocking(
    file_path: String,
    application_path: String,
) -> Result<(), String> {
    let image_path = Path::new(&file_path);
    if !image_path.is_file() {
        return Err(format!("'{}' is not a valid file", file_path));
    }

    let editor_path = Path::new(&application_path);
    if !editor_path.is_file() {
        return Err(format!("'{}' is not a valid application", application_path));
    }

    #[cfg(windows)]
    {
        let extension = editor_path
            .extension()
            .and_then(|ext| ext.to_str())
            .map(|ext| ext.to_ascii_lowercase())
            .unwrap_or_default();
        const ALLOWED_EXECUTABLE_EXTENSIONS: &[&str] = &["exe", "cmd", "bat", "com", "ps1"];
        if !ALLOWED_EXECUTABLE_EXTENSIONS.contains(&extension.as_str()) {
            return Err(format!(
                "'{}' does not have a recognized executable extension ({})",
                application_path,
                ALLOWED_EXECUTABLE_EXTENSIONS.join(", ")
            ));
        }
    }

    Command::new(editor_path)
        .arg(image_path)
        .spawn()
        .map_err(|err| format!("Failed to launch external application: {}", err))?;

    Ok(())
}

/// Rotate an image file on disk and save it
fn save_rotated_image_blocking(file_path: String, rotation_degrees: i32) -> Result<(), String> {
    let path = Path::new(&file_path);
    if !path.is_file() {
        return Err(format!("'{}' is not a valid file", file_path));
    }

    let source = image_resource_policy::ImageSource::open(
        path,
        image_resource_policy::OperationClass::Rotate,
    )
    .map_err(|error| policy_error(image_resource_policy::OperationClass::Rotate, error))?;
    let extension =
        path.extension().and_then(|e| e.to_str()).map(|e| e.to_lowercase()).unwrap_or_default();

    // Extract from the admitted descriptor before any pixel/encoder allocation.
    // Metadata policy errors are terminal, never a lossless-to-lossy fallback.
    let metadata = if matches!(
        rotation_save_strategy(&extension, rotation_degrees),
        Some(RotationSaveStrategy::Reencode | RotationSaveStrategy::LosslessJpegThenFallback)
    ) {
        crate::image_metadata::read_edit_exif(&source)?
    } else {
        None
    };
    let (source_width, source_height) =
        validate_source_for_operation(&source, image_resource_policy::OperationClass::Rotate)?;

    match rotation_save_strategy(&extension, rotation_degrees) {
        None => Ok(()),
        Some(RotationSaveStrategy::Unsupported) => {
            Err(format!("Saving rotation is not supported for {} files", extension.to_uppercase()))
        }
        Some(RotationSaveStrategy::Reencode) => save_rotated_image_by_reencoding(
            source,
            path,
            rotation_degrees,
            "rotation",
            metadata.as_deref(),
        ),
        Some(RotationSaveStrategy::LosslessJpegThenFallback) => {
            image_resource_policy::validate_lossless_rotation_memory(
                source_width,
                source_height,
                source.encoded_len(),
            )
            .map_err(|error| policy_error(image_resource_policy::OperationClass::Rotate, error))?;
            match try_lossless_jpeg_rotation(&source, path, rotation_degrees) {
                Err(lossless_error) => {
                    crate::media_executor::checkpoint()?;
                    crate::logging::warn!(
                        "commands",
                        "Lossless JPEG rotation failed for '{}': {}. Falling back to pixel re-encode.",
                        crate::logging::redact_path(path),
                        lossless_error
                    );
                    save_rotated_image_by_reencoding(
                        source,
                        path,
                        rotation_degrees,
                        "rotation",
                        metadata.as_deref(),
                    )
                }
                Ok(None) => {
                    crate::media_executor::checkpoint()?;
                    save_rotated_image_by_reencoding(
                        source,
                        path,
                        rotation_degrees,
                        "rotation",
                        metadata.as_deref(),
                    )
                }
                Ok(Some(mut temp_guard)) => {
                    restore_normal_orientation(
                        metadata.as_deref(),
                        &mut temp_guard,
                        "lossless rotation",
                    )?;
                    crate::media_executor::checkpoint()?;
                    source.replace(temp_guard.path(), path)?;
                    temp_guard.disarm();
                    Ok(())
                }
            }
        }
    }
}

/// Rotate an image file on disk and save it
pub async fn save_rotated_image(
    executor: tauri::State<'_, MediaExecutor>,
    request: Option<MediaRequest>,
    file_path: String,
    rotation_degrees: i32,
) -> Result<(), String> {
    executor
        .execute(request, Priority::ExplicitEdit, None, move || {
            save_rotated_image_blocking(file_path, rotation_degrees)
        })
        .await
}

fn try_lossless_jpeg_rotation(
    source: &image_resource_policy::ImageSource,
    path: &Path,
    rotation_degrees: i32,
) -> Result<Option<TempFileGuard>, String> {
    let operation = image_resource_policy::OperationClass::Rotate;
    let jpeg_bytes = source.read_bytes().map_err(|error| policy_error(operation, error))?;
    if has_non_normal_exif_orientation(&jpeg_bytes) {
        return Ok(None);
    }
    let rotated_bytes = try_lossless_jpeg_rotation_bytes(&jpeg_bytes, rotation_degrees)?;
    crate::media_executor::checkpoint()?;
    let temp_guard = TempFileGuard::new(build_unique_sibling_path(path, "lightframe-rotate")?);

    fs::write(temp_guard.path(), rotated_bytes)
        .map_err(|e| format!("Failed to write temporary rotated JPEG: {}", e))?;
    drop(jpeg_bytes);

    Ok(Some(temp_guard))
}

fn save_rotated_image_by_reencoding(
    source: image_resource_policy::ImageSource,
    path: &Path,
    rotation_degrees: i32,
    context_label: &str,
    metadata: Option<&[u8]>,
) -> Result<(), String> {
    let img =
        open_image_with_resource_limits(&source, image_resource_policy::OperationClass::Rotate)
            .map_err(|error| format!("Failed to open image for saving: {error}"))?;
    let rotated = apply_rotation(img, rotation_degrees)?;
    crate::media_executor::checkpoint()?;
    let mut temp_guard = TempFileGuard::new(build_unique_sibling_path(path, "lightframe-rotate")?);

    write_dynamic_image(&rotated, temp_guard.path(), "Failed to save rotated image")?;
    drop(rotated);

    restore_normal_orientation(metadata, &mut temp_guard, context_label)?;
    crate::media_executor::checkpoint()?;
    source.replace(temp_guard.path(), path)?;
    temp_guard.disarm();

    Ok(())
}

fn validate_crop_rect(
    crop_rect: CropRect,
    image_width: u32,
    image_height: u32,
) -> Result<(), String> {
    if crop_rect.width == 0 || crop_rect.height == 0 {
        return Err("Crop rectangle must have non-zero width and height".to_string());
    }

    let right = crop_rect
        .x
        .checked_add(crop_rect.width)
        .ok_or_else(|| "Crop rectangle exceeds image bounds".to_string())?;
    let bottom = crop_rect
        .y
        .checked_add(crop_rect.height)
        .ok_or_else(|| "Crop rectangle exceeds image bounds".to_string())?;

    if right > image_width || bottom > image_height {
        return Err("Crop rectangle is outside the image bounds".to_string());
    }

    Ok(())
}

fn apply_rotation(
    img: image::DynamicImage,
    rotation_degrees: i32,
) -> Result<image::DynamicImage, String> {
    let normalized = rotation_degrees.rem_euclid(360);
    let rotated = match normalized {
        0 => img,
        90 => img.rotate90(),
        180 => img.rotate180(),
        270 => img.rotate270(),
        _ => return Err(format!("Unsupported rotation degrees: {}", rotation_degrees)),
    };

    Ok(rotated)
}

// Inverse-map the user rectangle into the already EXIF-oriented source.
// Rotate only the small RGBA8 crop, preserving the existing pixel conversion.
fn crop_before_rotation(
    img: image::DynamicImage,
    rect: CropRect,
    rotation_degrees: i32,
    operation: image_resource_policy::OperationClass,
) -> Result<image::RgbaImage, String> {
    let rotation = rotation_degrees.rem_euclid(360);
    let (w, h) = img.dimensions();
    let (output_w, output_h) = match rotation {
        0 | 180 => (w, h),
        90 | 270 => (h, w),
        _ => return Err(format!("Unsupported rotation degrees: {}", rotation_degrees)),
    };
    validate_crop_rect(rect, output_w, output_h)?;
    let limits = image_resource_policy::PolicyLimits::for_operation(operation);
    image_resource_policy::validate_output_dimensions(rect.width, rect.height, &limits)
        .map_err(|error| policy_error(operation, error))?;
    image_resource_policy::validate_working_memory(rect.width, rect.height, 8, 2, &limits)
        .map_err(|error| policy_error(operation, error))?;
    let (x, y, width, height) = match rotation {
        0 => (rect.x, rect.y, rect.width, rect.height),
        90 => (rect.y, h - rect.x - rect.width, rect.height, rect.width),
        180 => (w - rect.x - rect.width, h - rect.y - rect.height, rect.width, rect.height),
        270 => (w - rect.y - rect.height, rect.x, rect.height, rect.width),
        _ => unreachable!(),
    };
    let cropped = image::imageops::crop_imm(&img, x, y, width, height).to_image();
    drop(img);
    Ok(match rotation {
        0 => cropped,
        90 => image::imageops::rotate90(&cropped),
        180 => image::imageops::rotate180(&cropped),
        270 => image::imageops::rotate270(&cropped),
        _ => unreachable!(),
    })
}

fn write_cropped_image(
    cropped: image::RgbaImage,
    output_path: &Path,
    error_prefix: &str,
) -> Result<(), String> {
    write_dynamic_image(&image::DynamicImage::ImageRgba8(cropped), output_path, error_prefix)
}

fn validate_scale_dimensions(width: u32, height: u32) -> Result<(), String> {
    if width == 0 || height == 0 {
        return Err("Scaled image dimensions must be greater than zero".to_string());
    }

    if width > MAX_SCALE_DIMENSION || height > MAX_SCALE_DIMENSION {
        return Err(format!(
            "Scaled image dimensions must be {} pixels or smaller",
            MAX_SCALE_DIMENSION
        ));
    }

    let pixel_count = u64::from(width) * u64::from(height);
    if pixel_count > MAX_SCALE_PIXELS {
        return Err(format!(
            "Scaled export is limited to {} megapixels",
            MAX_SCALE_PIXELS / 1_000_000
        ));
    }

    let limits = image_resource_policy::PolicyLimits::for_operation(
        image_resource_policy::OperationClass::ScaledExport,
    );
    image_resource_policy::validate_output_dimensions(width, height, &limits).map_err(|error| {
        policy_error(image_resource_policy::OperationClass::ScaledExport, error)
    })?;

    Ok(())
}

fn path_extension_lowercase(path: &Path) -> String {
    path.extension()
        .and_then(|value| value.to_str())
        .map(|value| value.to_lowercase())
        .unwrap_or_default()
}

fn validate_scaled_export_input_path(input_path: &Path) -> Result<(), String> {
    let extension = path_extension_lowercase(input_path);
    if SCALE_EXPORT_INPUT_EXTENSIONS.contains(&extension.as_str()) {
        return Ok(());
    }

    Err("Scaled export supports JPEG, PNG, GIF, WebP, BMP, TIFF, and AVIF source images"
        .to_string())
}

fn validate_scaled_export_output_path(output_path: &Path) -> Result<(), String> {
    let extension = path_extension_lowercase(output_path);
    if SCALE_EXPORT_OUTPUT_EXTENSIONS.contains(&extension.as_str()) {
        return Ok(());
    }

    Err("Scaled export can save JPEG, PNG, GIF, WebP, BMP, or TIFF files".to_string())
}

fn validate_copy_output_path(
    input_path: &Path,
    output_path: &Path,
    allow_existing_output: bool,
) -> Result<(), String> {
    let parent_dir = output_path
        .parent()
        .ok_or_else(|| "Output path must include a parent directory".to_string())?;
    if !parent_dir.exists() {
        return Err("Output directory does not exist".to_string());
    }
    if output_path.exists() && !output_path.is_file() {
        return Err("Output path must be a file".to_string());
    }

    let input_canonical = fs::canonicalize(input_path)
        .map_err(|e| format!("Failed to resolve source path: {}", e))?;
    let output_candidate = if output_path.exists() {
        fs::canonicalize(output_path)
            .map_err(|e| format!("Failed to resolve output path: {}", e))?
    } else if output_path.is_absolute() {
        output_path.to_path_buf()
    } else {
        fs::canonicalize(parent_dir)
            .map_err(|e| format!("Failed to resolve output directory: {}", e))?
            .join(output_path.file_name().ok_or_else(|| "Output file name is missing".to_string())?)
    };

    if input_canonical == output_candidate {
        return Err("Output path must not match the original image".to_string());
    }
    if output_path.exists() && !allow_existing_output {
        return Err("Output path already exists; choose a new file name".to_string());
    }

    Ok(())
}

fn normalized_adjustment(value: f32) -> f32 {
    if value.is_finite() {
        value.clamp(0.0, 100.0) / 100.0
    } else {
        0.0
    }
}

fn apply_resize_adjustments(
    img: image::DynamicImage,
    width: u32,
    height: u32,
    smoothing: f32,
    sharpening: f32,
) -> image::DynamicImage {
    let smooth_amount = normalized_adjustment(smoothing);
    let sharpen_amount = normalized_adjustment(sharpening);
    let smoothed = if smooth_amount > 0.0 { img.blur(smooth_amount * 2.0) } else { img };
    let resized = smoothed.resize_exact(width, height, image::imageops::FilterType::Lanczos3);

    if sharpen_amount > 0.0 {
        resized.unsharpen(0.65 + sharpen_amount * 1.85, 1)
    } else {
        resized
    }
}

fn save_scaled_copy_blocking(
    file_path: String,
    output_path: String,
    width: u32,
    height: u32,
    smoothing: f32,
    sharpening: f32,
) -> Result<(), String> {
    let input_path = Path::new(&file_path);
    if !input_path.is_file() {
        return Err(format!("'{}' is not a valid file", file_path));
    }

    validate_scaled_export_input_path(input_path)?;
    validate_scale_dimensions(width, height)?;

    let output_path_ref = Path::new(&output_path);
    validate_copy_output_path(input_path, output_path_ref, true)?;
    validate_scaled_export_output_path(output_path_ref)?;
    let operation = image_resource_policy::OperationClass::ScaledExport;
    let source = image_resource_policy::ImageSource::open(input_path, operation)
        .map_err(|error| policy_error(operation, error))?;
    let mut decoder = image_resource_policy::decoder_for_source(&source, operation)
        .map_err(|error| format!("Failed to inspect source image: {error}"))?;
    let (source_width, source_height) = decoder.dimensions();
    let orientation = decoder.orientation().unwrap_or(image::metadata::Orientation::NoTransforms);
    let (oriented_width, oriented_height) = match orientation {
        image::metadata::Orientation::Rotate90
        | image::metadata::Orientation::Rotate270
        | image::metadata::Orientation::Rotate90FlipH
        | image::metadata::Orientation::Rotate270FlipH => (source_height, source_width),
        _ => (source_width, source_height),
    };
    image_resource_policy::validate_export_memory_with_source(
        (oriented_width, oriented_height),
        decoder.total_bytes(),
        source.encoded_len(),
        u64::from(decoder.color_type().bytes_per_pixel()),
        (width, height),
        (normalized_adjustment(smoothing) > 0.0, normalized_adjustment(sharpening) > 0.0),
    )
    .map_err(|error| policy_error(operation, error))?;
    let mut img = image::DynamicImage::from_decoder(decoder)
        .map_err(|error| format!("Failed to decode source image: {error}"))?;
    img.apply_orientation(orientation);
    crate::media_executor::checkpoint()?;
    let scaled = apply_resize_adjustments(img, width, height, smoothing, sharpening);
    crate::media_executor::checkpoint()?;
    let mut temp_guard =
        TempFileGuard::new(build_unique_sibling_path(output_path_ref, "lightframe-scale")?);

    write_high_quality_image(&scaled, temp_guard.path(), "Failed to save scaled copy")?;
    crate::media_executor::checkpoint()?;
    persist_temp_copy(&mut temp_guard, output_path_ref, true, "Failed to write scaled copy")?;

    Ok(())
}

fn save_cropped_copy_blocking(
    file_path: String,
    crop_rect: CropRect,
    output_path: String,
    rotation_degrees: Option<i32>,
) -> Result<(), String> {
    let input_path = Path::new(&file_path);
    if !input_path.is_file() {
        return Err(format!("'{}' is not a valid file", file_path));
    }

    let output_path_ref = Path::new(&output_path);
    validate_copy_output_path(input_path, output_path_ref, false)?;

    let source = image_resource_policy::ImageSource::open(
        input_path,
        image_resource_policy::OperationClass::Crop,
    )
    .map_err(|error| policy_error(image_resource_policy::OperationClass::Crop, error))?;
    if is_jpeg_path(input_path) && is_jpeg_path(output_path_ref) {
        if let Some(lossless_bytes) = try_lossless_jpeg_crop(
            &source,
            crop_rect,
            rotation_degrees.unwrap_or(0),
            image_resource_policy::OperationClass::Crop,
        )? {
            crate::media_executor::checkpoint()?;
            write_bytes_atomically_to_copy(
                output_path_ref,
                &lossless_bytes,
                "Failed to save cropped copy",
            )?;
            return Ok(());
        }
    }
    let img = open_image_with_resource_limits(&source, image_resource_policy::OperationClass::Crop)
        .map_err(|error| format!("Failed to open image for crop: {error}"))?;
    let cropped = crop_before_rotation(
        img,
        crop_rect,
        rotation_degrees.unwrap_or(0),
        image_resource_policy::OperationClass::Crop,
    )?;

    crate::media_executor::checkpoint()?;
    let mut temp_guard = TempFileGuard::new(build_crop_temp_path(output_path_ref)?);
    write_cropped_image(cropped, temp_guard.path(), "Failed to save cropped copy")?;
    crate::media_executor::checkpoint()?;
    persist_temp_copy(&mut temp_guard, output_path_ref, false, "Failed to save cropped copy")?;

    Ok(())
}

fn build_crop_temp_path(source_path: &Path) -> Result<PathBuf, String> {
    build_unique_sibling_path(source_path, "lightframe-crop")
}

fn overwrite_with_crop_blocking(
    file_path: String,
    crop_rect: CropRect,
    rotation_degrees: Option<i32>,
) -> Result<(), String> {
    let input_path = Path::new(&file_path);
    if !input_path.is_file() {
        return Err(format!("'{}' is not a valid file", file_path));
    }

    let source = image_resource_policy::ImageSource::open(
        input_path,
        image_resource_policy::OperationClass::Overwrite,
    )
    .map_err(|error| policy_error(image_resource_policy::OperationClass::Overwrite, error))?;
    if is_jpeg_path(input_path) {
        if let Some(lossless_bytes) = try_lossless_jpeg_crop(
            &source,
            crop_rect,
            rotation_degrees.unwrap_or(0),
            image_resource_policy::OperationClass::Overwrite,
        )? {
            let mut temp_guard = TempFileGuard::new(build_crop_temp_path(input_path)?);
            fs::write(temp_guard.path(), &lossless_bytes)
                .map_err(|err| format!("Failed to write temporary cropped image: {err}"))?;
            crate::media_executor::checkpoint()?;
            source.replace(temp_guard.path(), input_path)?;
            temp_guard.disarm();
            return Ok(());
        }
    }
    let metadata = crate::image_metadata::read_edit_exif(&source)?;
    let img =
        open_image_with_resource_limits(&source, image_resource_policy::OperationClass::Overwrite)
            .map_err(|error| format!("Failed to open image for crop: {error}"))?;
    let cropped = crop_before_rotation(
        img,
        crop_rect,
        rotation_degrees.unwrap_or(0),
        image_resource_policy::OperationClass::Overwrite,
    )?;

    let mut temp_guard = TempFileGuard::new(build_crop_temp_path(input_path)?);

    write_cropped_image(cropped, temp_guard.path(), "Failed to write temporary cropped image")?;
    restore_normal_orientation(metadata.as_deref(), &mut temp_guard, "crop")?;
    crate::media_executor::checkpoint()?;
    source.replace(temp_guard.path(), input_path)?;
    temp_guard.disarm();

    Ok(())
}

pub async fn save_cropped_copy(
    executor: tauri::State<'_, MediaExecutor>,
    request: Option<MediaRequest>,
    file_path: String,
    crop_rect: CropRect,
    output_path: String,
    rotation_degrees: Option<i32>,
) -> Result<(), String> {
    executor
        .execute(request, Priority::ExplicitEdit, None, move || {
            save_cropped_copy_blocking(file_path, crop_rect, output_path, rotation_degrees)
        })
        .await
}

#[allow(clippy::too_many_arguments)] // Preserve existing IPC fields plus executor/request metadata.
pub async fn save_scaled_copy(
    executor: tauri::State<'_, MediaExecutor>,
    request: Option<MediaRequest>,
    file_path: String,
    output_path: String,
    width: u32,
    height: u32,
    smoothing: f32,
    sharpening: f32,
) -> Result<(), String> {
    executor
        .execute(request, Priority::ExplicitEdit, None, move || {
            save_scaled_copy_blocking(file_path, output_path, width, height, smoothing, sharpening)
        })
        .await
}

pub async fn overwrite_with_crop(
    executor: tauri::State<'_, MediaExecutor>,
    request: Option<MediaRequest>,
    file_path: String,
    crop_rect: CropRect,
    rotation_degrees: Option<i32>,
) -> Result<(), String> {
    executor
        .execute(request, Priority::ExplicitEdit, None, move || {
            overwrite_with_crop_blocking(file_path, crop_rect, rotation_degrees)
        })
        .await
}

/// Generate a small cached thumbnail asset for high-performance navigation
fn get_thumbnail_blocking(
    file_path: String,
    size_bytes: Option<u64>,
    modified_at: Option<String>,
    app_cache_dir: PathBuf,
    generation: thumbnails::CacheGeneration,
) -> Result<thumbnails::GeneratedImageAsset, String> {
    let path = Path::new(&file_path);
    let metadata = thumbnails::resolve_source_metadata(path, size_bytes, modified_at.as_deref())?;
    let thumbnail_cache_dir = app_cache_dir.join("thumbnails");
    thumbnails::get_or_create_thumbnail_with_generation(
        path,
        &metadata,
        &thumbnail_cache_dir,
        generation,
    )
}

/// Generate a small cached thumbnail asset for high-performance navigation
pub async fn get_thumbnail(
    app: AppHandle,
    executor: tauri::State<'_, MediaExecutor>,
    request: Option<MediaRequest>,
    file_path: String,
    size_bytes: Option<u64>,
    modified_at: Option<String>,
) -> Result<thumbnails::GeneratedImageAsset, String> {
    let app_cache_dir =
        app.path().app_cache_dir().map_err(|e| format!("Failed to get app cache dir: {}", e))?;
    let generation = thumbnails::CacheGeneration::capture(&app_cache_dir.join("thumbnails"))?;
    let key = Some(format!(
        "thumbnail:{}:{file_path:?}:{size_bytes:?}:{modified_at:?}",
        generation.epoch()
    ));
    executor
        .execute(request, Priority::VisibleThumbnail, key, move || {
            // The queue may outlive a watcher event. Cache identity always uses a
            // fresh filesystem stat at execution, never renderer metadata hints.
            get_thumbnail_blocking(file_path, None, None, app_cache_dir, generation)
        })
        .await
}

/// Extract EXIF metadata from an image.
pub use crate::image_metadata::get_exif_metadata_blocking;

pub async fn get_exif_metadata(
    executor: tauri::State<'_, MediaExecutor>,
    request: Option<MediaRequest>,
    file_path: String,
) -> Result<ExifData, String> {
    executor
        .execute(request, Priority::CurrentMetadata, None, move || {
            get_exif_metadata_blocking(file_path)
        })
        .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::GenericImageView;
    use libjpeg_turbo_rs::{compress, PixelFormat, Subsampling};
    use std::fs::File;
    use tempfile::tempdir;

    #[test]
    fn edit_metadata_policy_rejection_preserves_original_without_temporary_output() {
        use crate::image_metadata::{
            tests::{compressed_png_text, insert_png_text},
            with_edit_metadata_test_limit,
        };
        for rotate in [false, true] {
            let dir = tempdir().unwrap();
            let path = dir.path().join("original.png");
            image::RgbImage::new(16, 12).save(&path).unwrap();
            insert_png_text(
                &path,
                b"zTXt",
                &compressed_png_text(&[b'a'; 4_096], b"Raw profile type exif"),
            );
            let original = fs::read(&path).unwrap();
            let result = with_edit_metadata_test_limit(256, || {
                if rotate {
                    save_rotated_image_blocking(path.to_string_lossy().into_owned(), 90)
                } else {
                    overwrite_with_crop_blocking(
                        path.to_string_lossy().into_owned(),
                        CropRect { x: 0, y: 0, width: 4, height: 4 },
                        None,
                    )
                }
            });
            assert!(result.unwrap_err().contains("safe read budget"));
            assert_eq!(fs::read(&path).unwrap(), original);
            assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        }
    }

    #[test]
    fn edits_preserve_normal_exif_in_jpeg_png_and_webp() {
        for extension in ["jpg", "png", "webp"] {
            for rotate in [false, true] {
                let dir = tempdir().unwrap();
                let path = dir.path().join(format!("original.{extension}"));
                image::RgbImage::new(16, 16).save(&path).unwrap();
                crate::image_metadata::write_edit_exif(
                    &path,
                    &crate::image_metadata::tests::edit_exif_fixture(),
                )
                .unwrap();
                assert!(
                    path.is_file(),
                    "fixture missing after metadata write: {extension} rotate={rotate}: {:?}",
                    fs::read_dir(dir.path())
                        .unwrap()
                        .map(|entry| entry.unwrap().file_name())
                        .collect::<Vec<_>>()
                );
                if rotate {
                    save_rotated_image_blocking(path.to_string_lossy().into_owned(), 90).unwrap();
                } else {
                    overwrite_with_crop_blocking(
                        path.to_string_lossy().into_owned(),
                        CropRect { x: 0, y: 0, width: 4, height: 4 },
                        None,
                    )
                    .unwrap();
                }
                let mut file = std::io::BufReader::new(fs::File::open(&path).unwrap());
                let metadata = exif::Reader::new().read_from_container(&mut file).unwrap();
                assert_eq!(
                    metadata
                        .get_field(exif::Tag::Orientation, exif::In::PRIMARY)
                        .unwrap()
                        .value
                        .get_uint(0),
                    Some(1)
                );
                assert_eq!(
                    metadata
                        .get_field(exif::Tag::Make, exif::In::PRIMARY)
                        .unwrap()
                        .display_value()
                        .to_string(),
                    "\"CAM\""
                );
                assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
            }
        }
    }

    #[test]
    fn malformed_edit_metadata_returns_error_without_publishing() {
        for rotate in [false, true] {
            let dir = tempdir().unwrap();
            let path = dir.path().join("malformed.png");
            image::RgbImage::new(8, 8).save(&path).unwrap();
            crate::image_metadata::tests::insert_png_text(
                &path,
                b"zTXt",
                b"Raw profile type exif\0\0invalid zlib",
            );
            let original = fs::read(&path).unwrap();
            let result = if rotate {
                save_rotated_image_blocking(path.to_string_lossy().into_owned(), 90)
            } else {
                overwrite_with_crop_blocking(
                    path.to_string_lossy().into_owned(),
                    CropRect { x: 0, y: 0, width: 4, height: 4 },
                    None,
                )
            };
            assert!(result.unwrap_err().contains("preserve image metadata safely"));
            assert_eq!(fs::read(&path).unwrap(), original);
            assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
        }
    }

    #[cfg(windows)]
    #[test]
    fn metadata_temp_collision_does_not_delete_concurrent_file_or_publish_original() {
        use image_resource_policy::PublicationStage;
        let dir = tempdir().unwrap();
        let path = dir.path().join("original.png");
        image::RgbImage::new(8, 8).save(&path).unwrap();
        crate::image_metadata::write_edit_exif(
            &path,
            &crate::image_metadata::tests::edit_exif_fixture(),
        )
        .unwrap();
        let original = fs::read(&path).unwrap();
        let paths = std::rc::Rc::new(std::cell::RefCell::new(None));
        let recorded = paths.clone();
        image_resource_policy::set_publication_hook(move |stage, destination, backup| {
            if stage == PublicationStage::OriginalMoved {
                fs::write(destination, b"concurrent temporary name").unwrap();
                *recorded.borrow_mut() = Some((destination.to_path_buf(), backup.to_path_buf()));
            }
            false
        });
        let result = overwrite_with_crop_blocking(
            path.to_string_lossy().into_owned(),
            CropRect { x: 0, y: 0, width: 4, height: 4 },
            None,
        );
        image_resource_policy::clear_publication_hook();
        assert!(result.is_err());
        assert_eq!(fs::read(&path).unwrap(), original);
        let paths = paths.borrow();
        let (destination, backup) = paths.as_ref().unwrap();
        assert_eq!(fs::read(destination).unwrap(), b"concurrent temporary name");
        assert_eq!(image::open(backup).unwrap().dimensions(), (4, 4));
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 3);
    }

    fn make_test_jpeg(width: usize, height: usize, subsampling: Subsampling) -> Vec<u8> {
        let mut pixels = vec![0_u8; width * height * 3];
        for y in 0..height {
            for x in 0..width {
                let offset = (y * width + x) * 3;
                pixels[offset] = (x % 256) as u8;
                pixels[offset + 1] = (y % 256) as u8;
                pixels[offset + 2] = ((x + y) % 256) as u8;
            }
        }

        compress(&pixels, width, height, PixelFormat::Rgb, 90, subsampling).unwrap()
    }

    fn make_jpeg_header_with_dimensions(width: u16, height: u16) -> Vec<u8> {
        // Keep a valid compressed payload, changing only the SOF dimensions. The image crate
        // can inspect this header without allocating the dimensions advertised by the payload.
        let mut jpeg = make_test_jpeg(16, 16, Subsampling::S420);
        let sof = jpeg
            .windows(2)
            .position(|marker| marker == [0xff, 0xc0])
            .expect("test JPEG must contain a baseline SOF marker");
        jpeg[sof + 5..sof + 7].copy_from_slice(&height.to_be_bytes());
        jpeg[sof + 7..sof + 9].copy_from_slice(&width.to_be_bytes());
        jpeg
    }

    fn make_large_constant_jpeg() -> Vec<u8> {
        // Compact valid 4:2:0 baseline JPEG matching the large-image tile regression. The
        // entropy payload is constant-color data, so the fixture exercises 80 MP headers
        // without allocating an 80 MP RGB source in the test process.
        fn segment(bytes: &mut Vec<u8>, marker: u8, payload: &[u8]) {
            bytes.extend_from_slice(&[0xff, marker]);
            bytes.extend_from_slice(&((payload.len() + 2) as u16).to_be_bytes());
            bytes.extend_from_slice(payload);
        }
        let mut jpeg = vec![0xff, 0xd8];
        let mut quant = vec![0];
        quant.extend([1; 64]);
        segment(&mut jpeg, 0xdb, &quant);
        let mut frame = vec![8];
        frame.extend_from_slice(&8000u16.to_be_bytes());
        frame.extend_from_slice(&10000u16.to_be_bytes());
        frame.extend_from_slice(&[3, 1, 0x22, 0, 2, 0x11, 0, 3, 0x11, 0]);
        segment(&mut jpeg, 0xc0, &frame);
        for class in [0, 0x10] {
            let mut table = vec![class, 1];
            table.extend([0; 15]);
            table.push(0);
            segment(&mut jpeg, 0xc4, &table);
        }
        segment(&mut jpeg, 0xda, &[3, 1, 0, 2, 0, 3, 0, 0, 63, 0]);
        jpeg.resize(jpeg.len() + 468_750, 0);
        jpeg.extend_from_slice(&[0xff, 0xd9]);
        jpeg
    }

    fn write_float_tiff_header(path: &Path, width: u32, height: u32) {
        image::DynamicImage::ImageRgba32F(image::ImageBuffer::from_pixel(
            2,
            2,
            image::Rgba([0.5, 0.25, 0.75, 1.0]),
        ))
        .save(path)
        .unwrap();
        let mut bytes = fs::read(path).unwrap();
        assert_eq!(&bytes[..2], b"II");
        let ifd = u32::from_le_bytes(bytes[4..8].try_into().unwrap()) as usize;
        let count = u16::from_le_bytes(bytes[ifd..ifd + 2].try_into().unwrap()) as usize;
        for index in 0..count {
            let offset = ifd + 2 + index * 12;
            let tag = u16::from_le_bytes(bytes[offset..offset + 2].try_into().unwrap());
            if tag == 256 || tag == 257 {
                bytes[offset + 2..offset + 4].copy_from_slice(&4u16.to_le_bytes());
                bytes[offset + 8..offset + 12]
                    .copy_from_slice(&(if tag == 256 { width } else { height }).to_le_bytes());
            }
        }
        fs::write(path, bytes).unwrap();
    }

    #[test]
    fn float_tiff_edit_and_export_admission_uses_actual_decoder_before_pixels() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("float.tiff");
        let output = dir.path().join("output.png");
        write_float_tiff_header(&path, 6000, 6000);
        let original = fs::read(&path).unwrap();
        let input = path.to_string_lossy().to_string();
        let crop = CropRect { x: 0, y: 0, width: 2, height: 2 };
        for result in [
            copy_image_to_clipboard_blocking(input.clone()),
            save_rotated_image_blocking(input.clone(), 90),
            save_cropped_copy_blocking(
                input.clone(),
                crop,
                output.to_string_lossy().to_string(),
                None,
            ),
            overwrite_with_crop_blocking(input.clone(), crop, None),
            save_scaled_copy_blocking(
                input,
                output.to_string_lossy().to_string(),
                100,
                100,
                0.0,
                0.0,
            ),
        ] {
            let error = result.unwrap_err();
            assert!(error.contains("working memory"), "{error}");
            assert!(!error.contains(&path.to_string_lossy().to_string()));
        }
        assert_eq!(fs::read(&path).unwrap(), original);
        assert!(!output.exists());
        // The same sample format at ordinary dimensions remains usable.
        image::DynamicImage::ImageRgba32F(image::ImageBuffer::from_pixel(
            16,
            12,
            image::Rgba([0.5, 0.25, 0.75, 1.0]),
        ))
        .save(&path)
        .unwrap();
        save_cropped_copy_blocking(
            path.to_string_lossy().to_string(),
            crop,
            output.to_string_lossy().to_string(),
            None,
        )
        .unwrap();
        assert_eq!(image::open(output).unwrap().dimensions(), (2, 2));
    }

    #[test]
    fn crop_source_growth_is_terminal_before_decoder_and_keeps_output_absent() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("growing.png");
        image::RgbImage::new(2, 2).save(&path).unwrap();
        image_resource_policy::before_next_source_open(|path| {
            fs::OpenOptions::new()
                .write(true)
                .open(path)
                .unwrap()
                .set_len(512 * 1024 * 1024 + 1)
                .unwrap();
        });
        let before = image_resource_policy::rejection_count();
        let decoders = image_resource_policy::DECODER_STARTS.with(|count| count.get());
        let output = dir.path().join("output.png");
        let error = save_cropped_copy_blocking(
            path.to_string_lossy().to_string(),
            CropRect { x: 0, y: 0, width: 1, height: 1 },
            output.to_string_lossy().to_string(),
            None,
        )
        .unwrap_err();
        assert!(error.contains("Encoded image size"));
        assert!(!error.contains(&path.to_string_lossy().to_string()));
        assert!(image_resource_policy::rejection_count() > before);
        assert_eq!(image_resource_policy::DECODER_STARTS.with(|count| count.get()), decoders);
        assert!(!output.exists());
    }

    #[test]
    fn preview_source_growth_is_terminal_before_native_or_rust_decode() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("growing.dng");
        fs::write(&path, b"small source").unwrap();
        image_resource_policy::before_next_source_open(|path| {
            fs::OpenOptions::new()
                .write(true)
                .open(path)
                .unwrap()
                .set_len(512 * 1024 * 1024 + 1)
                .unwrap();
        });
        let before = image_resource_policy::rejection_count();
        let decoders = image_resource_policy::DECODER_STARTS.with(|count| count.get());
        let error = get_preview_image_blocking(
            path.to_string_lossy().to_string(),
            512,
            None,
            dir.path().join("cache"),
        )
        .unwrap_err();
        assert!(error.contains("Encoded image size"));
        assert!(!error.contains(&path.to_string_lossy().to_string()));
        assert!(image_resource_policy::rejection_count() > before);
        assert_eq!(image_resource_policy::DECODER_STARTS.with(|count| count.get()), decoders);
    }

    #[cfg(windows)]
    #[test]
    fn edit_publication_preserves_collisions_rolls_back_and_reports_committed_cleanup_failure() {
        use image_resource_policy::PublicationStage;
        use std::{cell::RefCell, rc::Rc};
        #[derive(Clone, Copy, PartialEq)]
        enum Scenario {
            Success,
            PublishCollision,
            Rollback,
            RollbackCollision,
            CleanupFailure,
        }
        for rotate in [false, true] {
            for scenario in [
                Scenario::Success,
                Scenario::PublishCollision,
                Scenario::Rollback,
                Scenario::RollbackCollision,
                Scenario::CleanupFailure,
            ] {
                let dir = tempdir().unwrap();
                let path = dir.path().join("original.png");
                image::RgbImage::new(12, 8).save(&path).unwrap();
                let original = fs::read(&path).unwrap();
                let recovery = Rc::new(RefCell::new(None::<PathBuf>));
                let captured = Rc::clone(&recovery);
                image_resource_policy::set_publication_hook(move |stage, destination, backup| {
                    *captured.borrow_mut() = Some(backup.to_path_buf());
                    if stage == PublicationStage::OriginalMoved
                        && scenario == Scenario::PublishCollision
                        || stage == PublicationStage::BeforeRollback
                            && scenario == Scenario::RollbackCollision
                    {
                        fs::write(destination, b"concurrent destination").unwrap();
                    }
                    stage == PublicationStage::OriginalMoved
                        && matches!(scenario, Scenario::Rollback | Scenario::RollbackCollision)
                        || stage == PublicationStage::BeforeCleanup
                            && scenario == Scenario::CleanupFailure
                });
                let publications =
                    image_resource_policy::PUBLICATION_ATTEMPTS.with(|count| count.get());
                let rollbacks = image_resource_policy::ROLLBACK_ATTEMPTS.with(|count| count.get());
                let result = if rotate {
                    save_rotated_image_blocking(path.to_string_lossy().to_string(), 90)
                } else {
                    overwrite_with_crop_blocking(
                        path.to_string_lossy().to_string(),
                        CropRect { x: 0, y: 0, width: 4, height: 3 },
                        None,
                    )
                };
                image_resource_policy::clear_publication_hook();
                let backup = recovery.borrow().clone().expect("publication hook must run");
                assert_eq!(
                    image_resource_policy::PUBLICATION_ATTEMPTS.with(|count| count.get()),
                    publications + 1
                );
                match scenario {
                    Scenario::Success | Scenario::CleanupFailure => {
                        assert!(result.is_ok(), "{result:?}");
                        assert_eq!(
                            image::open(&path).unwrap().dimensions(),
                            if rotate { (8, 12) } else { (4, 3) }
                        );
                        assert_eq!(
                            image_resource_policy::ROLLBACK_ATTEMPTS.with(|count| count.get()),
                            rollbacks
                        );
                        if scenario == Scenario::CleanupFailure {
                            assert_eq!(fs::read(backup).unwrap(), original);
                        } else {
                            assert!(!backup.exists());
                        }
                    }
                    Scenario::Rollback => {
                        assert!(result.is_err());
                        assert_eq!(fs::read(&path).unwrap(), original);
                        assert!(!backup.exists());
                        assert_eq!(
                            image_resource_policy::ROLLBACK_ATTEMPTS.with(|count| count.get()),
                            rollbacks + 1
                        );
                    }
                    Scenario::PublishCollision | Scenario::RollbackCollision => {
                        assert!(result.is_err());
                        assert_eq!(fs::read(&path).unwrap(), b"concurrent destination");
                        assert_eq!(fs::read(backup).unwrap(), original);
                        assert_eq!(
                            image_resource_policy::ROLLBACK_ATTEMPTS.with(|count| count.get()),
                            rollbacks + 1
                        );
                    }
                }
            }
        }
    }

    fn add_exif_orientation(path: &Path, orientation: u16) {
        let mut image = fs::read(path).unwrap();
        let mut exif = b"Exif\0\0II*\0\x08\0\0\0\x01\0".to_vec();
        exif.extend_from_slice(&0x0112_u16.to_le_bytes());
        exif.extend_from_slice(&3_u16.to_le_bytes());
        exif.extend_from_slice(&1_u32.to_le_bytes());
        exif.extend_from_slice(&orientation.to_le_bytes());
        exif.extend_from_slice(&0_u16.to_le_bytes());

        let segment_length = u16::try_from(exif.len() + 2).unwrap();
        let mut segment = vec![0xff, 0xe1];
        segment.extend_from_slice(&segment_length.to_be_bytes());
        segment.extend_from_slice(&exif);
        image.splice(2..2, segment);
        fs::write(path, image).unwrap();
    }

    fn png_text_chunk(kind: &[u8; 4], payload: &[u8]) -> Vec<u8> {
        let mut chunk = Vec::new();
        chunk.extend_from_slice(&(payload.len() as u32).to_be_bytes());
        chunk.extend_from_slice(kind);
        chunk.extend_from_slice(payload);
        chunk.extend_from_slice(&[0, 0, 0, 0]); // CRC is not needed by the bounded metadata reader.
        chunk
    }

    #[test]
    fn test_reads_uncompressed_comfy_png_prompt_and_workflow_chunks() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("sample.png");
        let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
        png.extend(png_text_chunk(b"tEXt", b"Prompt\0{\"nodes\":{}}"));
        png.extend(png_text_chunk(b"iTXt", b"workflow\0\0\0en\0\0{\"version\":1}"));
        png.extend(png_text_chunk(b"IEND", b""));
        fs::write(&image_path, png).unwrap();

        let metadata = read_comfy_png_metadata(&image_path);
        assert_eq!(metadata.prompt_json.as_deref(), Some("{\"nodes\":{}}"));
        assert_eq!(metadata.workflow_json.as_deref(), Some("{\"version\":1}"));
        assert_eq!(metadata.source, "Embedded ComfyUI PNG metadata");
    }

    #[test]
    fn test_reads_comfy_png_prompt_and_workflow_chunks_case_insensitively() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("sample.png");
        let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
        png.extend(png_text_chunk(b"tEXt", b"prompt\0{\"1\":{\"class_type\":\"KSampler\"}}"));
        png.extend(png_text_chunk(b"iTXt", b"WORKFLOW\0\0\0en\0\0{\"nodes\":[]}"));
        png.extend(png_text_chunk(b"IEND", b""));
        fs::write(&image_path, png).unwrap();

        let metadata = read_comfy_png_metadata(&image_path);
        assert_eq!(metadata.prompt_json.as_deref(), Some("{\"1\":{\"class_type\":\"KSampler\"}}"));
        assert_eq!(metadata.workflow_json.as_deref(), Some("{\"nodes\":[]}"));
        assert_eq!(metadata.source, "Embedded ComfyUI PNG metadata");
    }

    #[test]
    fn test_ignores_compressed_or_malformed_png_metadata_without_failing() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("sample.png");
        let mut png = b"\x89PNG\r\n\x1a\n".to_vec();
        png.extend(png_text_chunk(b"iTXt", b"Prompt\0\x01\0en\0\0compressed payload"));
        png.extend_from_slice(&100_u32.to_be_bytes());
        png.extend_from_slice(b"tEXt");
        fs::write(&image_path, png).unwrap();

        let metadata = read_comfy_png_metadata(&image_path);
        assert_eq!(metadata.prompt_json, None);
        assert_eq!(metadata.workflow_json, None);
        assert_eq!(metadata.source, NO_COMFY_METADATA_SOURCE);
    }

    #[test]
    fn test_reads_comfy_jpeg_exif_wrapped_prompt_and_workflow() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("wrapped.jpg");
        let json = r#"{"prompt":{"1":{"class_type":"KSampler","inputs":{"seed":42}}},"workflow":{"nodes":[]}}"#;
        let mut comment = b"ASCII\0\0\0".to_vec();
        comment.extend_from_slice(json.as_bytes());
        let tiff = crate::image_metadata::tests::build_tiff_with_user_comment(&comment, false);
        crate::image_metadata::tests::write_jpeg_with_exif(&image_path, &tiff);

        let metadata =
            get_embedded_comfy_metadata_blocking(image_path.to_string_lossy().to_string());
        let parsed_prompt: serde_json::Value =
            serde_json::from_str(metadata.prompt_json.as_deref().unwrap()).unwrap();
        assert_eq!(parsed_prompt["1"]["class_type"], "KSampler");
        assert_eq!(parsed_prompt["1"]["inputs"]["seed"], 42);
        let parsed_workflow: serde_json::Value =
            serde_json::from_str(metadata.workflow_json.as_deref().unwrap()).unwrap();
        assert_eq!(parsed_workflow["nodes"], serde_json::json!([]));
        assert_eq!(metadata.source, COMFY_JPEG_SOURCE);
    }

    #[test]
    fn test_reads_comfy_jpeg_exif_raw_prompt_graph() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("raw-graph.jpeg");
        let json = r#"{"4":{"class_type":"CLIPTextEncode","inputs":{"text":"hello"}},"7":{"class_type":"KSampler","inputs":{"seed":7}}}"#;
        let mut comment = b"UNICODE\0".to_vec();
        for unit in json.encode_utf16() {
            comment.extend_from_slice(&unit.to_le_bytes());
        }
        let tiff = crate::image_metadata::tests::build_tiff_with_user_comment(&comment, false);
        crate::image_metadata::tests::write_jpeg_with_exif(&image_path, &tiff);

        let metadata =
            get_embedded_comfy_metadata_blocking(image_path.to_string_lossy().to_string());
        assert_eq!(metadata.prompt_json.as_deref(), Some(json));
        assert_eq!(metadata.workflow_json, None);
        assert_eq!(metadata.source, COMFY_JPEG_SOURCE);
    }

    #[test]
    fn test_passes_through_malformed_comfy_jpeg_json_for_frontend_error() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("malformed.jpg");
        let malformed = r#"{"prompt":{"1":{"class_type":"KSampler","inputs":{"seed":42"#;
        let mut comment = b"ASCII\0\0\0".to_vec();
        comment.extend_from_slice(malformed.as_bytes());
        let tiff = crate::image_metadata::tests::build_tiff_with_user_comment(&comment, false);
        crate::image_metadata::tests::write_jpeg_with_exif(&image_path, &tiff);

        let metadata =
            get_embedded_comfy_metadata_blocking(image_path.to_string_lossy().to_string());
        assert_eq!(metadata.prompt_json.as_deref(), Some(malformed));
        assert_eq!(metadata.workflow_json, None);
        assert_eq!(metadata.source, COMFY_JPEG_SOURCE);
    }

    #[test]
    fn test_repairs_comfy_jpeg_exif_wrapped_prompt_with_unescaped_quotes() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("wrapped-unescaped.jpg");
        let expected_text = r#"A station sign reads "Way Out to Collins Street" above a billboard showing "SEV...," followed by commuters passing "CHICAGO," with smaller "INTERNATIONAL" lettering."#;
        let raw_json = format!(
            r#"{{"prompt":{{"4":{{"class_type":"CLIPTextEncode","inputs":{{"text":"{expected_text}"}}}},"7":{{"class_type":"KSampler","inputs":{{"seed":42,"steps":20}}}}}}}}"#
        );
        let mut comment = b"ASCII\0\0\0".to_vec();
        comment.extend_from_slice(raw_json.as_bytes());
        let tiff = crate::image_metadata::tests::build_tiff_with_user_comment(&comment, false);
        crate::image_metadata::tests::write_jpeg_with_exif(&image_path, &tiff);

        let metadata =
            get_embedded_comfy_metadata_blocking(image_path.to_string_lossy().to_string());
        let parsed_prompt: serde_json::Value =
            serde_json::from_str(metadata.prompt_json.as_deref().unwrap()).unwrap();
        assert_eq!(parsed_prompt["4"]["class_type"], "CLIPTextEncode");
        assert_eq!(parsed_prompt["4"]["inputs"]["text"], expected_text);
        assert_eq!(parsed_prompt["7"]["inputs"]["seed"], 42);
        assert_eq!(metadata.workflow_json, None);
        assert_eq!(metadata.source, COMFY_JPEG_SOURCE);
    }

    #[test]
    fn test_repairs_comfy_jpeg_exif_raw_prompt_graph_with_unescaped_quotes() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("raw-graph-unescaped.jpg");
        let expected_text = r#"A neon sign reading "OPEN", beside a poster "NIGHT" in the window"#;
        let raw_json = format!(
            r#"{{"4":{{"class_type":"CLIPTextEncode","inputs":{{"text":"{expected_text}"}}}},"7":{{"class_type":"KSampler","inputs":{{"seed":7}}}}}}"#
        );
        let mut comment = b"ASCII\0\0\0".to_vec();
        comment.extend_from_slice(raw_json.as_bytes());
        let tiff = crate::image_metadata::tests::build_tiff_with_user_comment(&comment, false);
        crate::image_metadata::tests::write_jpeg_with_exif(&image_path, &tiff);

        let metadata =
            get_embedded_comfy_metadata_blocking(image_path.to_string_lossy().to_string());
        let prompt_json = metadata.prompt_json.as_deref().unwrap();
        assert_ne!(prompt_json, raw_json);
        let parsed_prompt: serde_json::Value = serde_json::from_str(prompt_json).unwrap();
        assert_eq!(parsed_prompt["4"]["inputs"]["text"], expected_text);
        assert_eq!(parsed_prompt["7"]["inputs"]["seed"], 7);
        assert_eq!(metadata.workflow_json, None);
        assert_eq!(metadata.source, COMFY_JPEG_SOURCE);
    }

    #[test]
    fn test_repairs_comfy_jpeg_unescaped_quotes_with_multibyte_utf8() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("utf8-unescaped.jpeg");
        let expected_text = r#"café "Special" — photo of "東京""#;
        let raw_json = format!(
            r#"{{"prompt":{{"4":{{"class_type":"CLIPTextEncode","inputs":{{"text":"{expected_text}"}}}}}}}}"#
        );
        let mut comment = b"UNICODE\0".to_vec();
        for unit in raw_json.encode_utf16() {
            comment.extend_from_slice(&unit.to_le_bytes());
        }
        let tiff = crate::image_metadata::tests::build_tiff_with_user_comment(&comment, false);
        crate::image_metadata::tests::write_jpeg_with_exif(&image_path, &tiff);

        let metadata =
            get_embedded_comfy_metadata_blocking(image_path.to_string_lossy().to_string());
        let parsed_prompt: serde_json::Value =
            serde_json::from_str(metadata.prompt_json.as_deref().unwrap()).unwrap();
        assert_eq!(parsed_prompt["4"]["inputs"]["text"], expected_text);
        assert_eq!(metadata.source, COMFY_JPEG_SOURCE);
    }

    #[test]
    fn test_ignores_jpeg_without_comfy_metadata() {
        let dir = tempdir().unwrap();

        // Plain non-JSON UserComment
        let plain_path = dir.path().join("plain.jpg");
        let mut comment = b"ASCII\0\0\0".to_vec();
        comment.extend_from_slice(b"Vacation photo");
        let tiff = crate::image_metadata::tests::build_tiff_with_user_comment(&comment, false);
        crate::image_metadata::tests::write_jpeg_with_exif(&plain_path, &tiff);
        let plain = get_embedded_comfy_metadata_blocking(plain_path.to_string_lossy().to_string());
        assert_eq!(plain.prompt_json, None);
        assert_eq!(plain.workflow_json, None);
        assert_eq!(plain.source, NO_COMFY_METADATA_SOURCE);

        // Unrelated JSON object in UserComment
        let unrelated_path = dir.path().join("unrelated.jpg");
        let mut unrelated_comment = b"ASCII\0\0\0".to_vec();
        unrelated_comment.extend_from_slice(br#"{"camera":"test","rating":5}"#);
        let unrelated_tiff =
            crate::image_metadata::tests::build_tiff_with_user_comment(&unrelated_comment, false);
        crate::image_metadata::tests::write_jpeg_with_exif(&unrelated_path, &unrelated_tiff);
        let unrelated =
            get_embedded_comfy_metadata_blocking(unrelated_path.to_string_lossy().to_string());
        assert_eq!(unrelated.prompt_json, None);
        assert_eq!(unrelated.workflow_json, None);
        assert_eq!(unrelated.source, NO_COMFY_METADATA_SOURCE);

        // Minimal JPEG without EXIF
        let no_exif_path = dir.path().join("no-exif.jpg");
        fs::write(&no_exif_path, b"\xff\xd8\xff\xd9").unwrap();
        let no_exif =
            get_embedded_comfy_metadata_blocking(no_exif_path.to_string_lossy().to_string());
        assert_eq!(no_exif.prompt_json, None);
        assert_eq!(no_exif.workflow_json, None);
        assert_eq!(no_exif.source, NO_COMFY_METADATA_SOURCE);
    }

    #[test]
    fn test_get_image_caption_reads_same_basename_txt() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("training.image.png");
        let caption_path = dir.path().join("training.image.txt");
        fs::write(&image_path, b"not needed for sidecar lookup").unwrap();
        fs::write(&caption_path, b"  subject token, portrait, soft light\n").unwrap();

        let caption =
            get_image_caption_blocking(image_path.to_string_lossy().to_string()).unwrap().unwrap();

        assert_eq!(caption.text, "subject token, portrait, soft light");
        assert_eq!(caption.sidecar_path, caption_path.to_string_lossy());
        assert_eq!(caption.extension, "txt");
    }

    #[test]
    fn test_get_image_caption_falls_back_to_caption_extension() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("sample.jpg");
        let caption_path = dir.path().join("sample.caption");
        fs::write(&caption_path, b"A natural language caption").unwrap();

        let caption =
            get_image_caption_blocking(image_path.to_string_lossy().to_string()).unwrap().unwrap();

        assert_eq!(caption.text, "A natural language caption");
        assert_eq!(caption.extension, "caption");
    }

    #[test]
    fn test_get_image_caption_prefers_non_empty_txt() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("sample.webp");
        fs::write(dir.path().join("sample.txt"), b"tag list").unwrap();
        fs::write(dir.path().join("sample.caption"), b"sentence").unwrap();

        let caption =
            get_image_caption_blocking(image_path.to_string_lossy().to_string()).unwrap().unwrap();

        assert_eq!(caption.text, "tag list");
        assert_eq!(caption.extension, "txt");
    }

    #[test]
    fn test_get_image_caption_decodes_utf16_little_endian() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("sample.png");
        let mut bytes = vec![0xFF, 0xFE];
        for unit in "portrait, café".encode_utf16() {
            bytes.extend_from_slice(&unit.to_le_bytes());
        }
        fs::write(dir.path().join("sample.txt"), bytes).unwrap();

        let caption =
            get_image_caption_blocking(image_path.to_string_lossy().to_string()).unwrap().unwrap();

        assert_eq!(caption.text, "portrait, café");
    }

    #[test]
    fn test_get_image_caption_returns_none_without_non_empty_sidecar() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("sample.png");
        fs::write(dir.path().join("sample.txt"), b" \n\t").unwrap();

        let caption = get_image_caption_blocking(image_path.to_string_lossy().to_string()).unwrap();

        assert_eq!(caption, None);
    }

    #[test]
    fn test_supported_extension_manifest_matches_scanner_and_file_associations() {
        let manifest: Vec<String> =
            serde_json::from_str(include_str!("../../../supported-image-extensions.json")).unwrap();
        let scanner: Vec<String> =
            SUPPORTED_EXTENSIONS.iter().map(|extension| (*extension).to_string()).collect();
        let tauri_config: serde_json::Value =
            serde_json::from_str(include_str!("../../tauri.conf.json")).unwrap();
        let associations: Vec<String> = tauri_config["bundle"]["fileAssociations"][0]["ext"]
            .as_array()
            .unwrap()
            .iter()
            .map(|extension| extension.as_str().unwrap().to_string())
            .collect();

        assert_eq!(manifest, scanner, "Rust scanner drifted from the canonical manifest");
        assert_eq!(manifest, associations, "desktop file associations drifted from the manifest");
    }

    #[test]
    fn test_filesystem_timestamp_token_preserves_subsecond_precision() {
        let first = UNIX_EPOCH + std::time::Duration::new(1_700_000_000, 123_456_700);
        let second = UNIX_EPOCH + std::time::Duration::new(1_700_000_000, 123_456_800);

        assert_eq!(filesystem_timestamp_token(first), "1700000000123456700");
        assert_eq!(filesystem_timestamp_token(second), "1700000000123456800");
        assert_ne!(filesystem_timestamp_token(first), filesystem_timestamp_token(second));
    }

    #[test]
    fn test_next_destination_candidate_avoids_multiple_existing_names() {
        let dir = tempdir().unwrap();
        let source_path = dir.path().join("photo.jpg");
        let destination_dir = dir.path().join("destination");
        fs::create_dir(&destination_dir).unwrap();
        fs::write(&source_path, b"source").unwrap();
        fs::write(destination_dir.join("photo.jpg"), b"existing").unwrap();
        fs::write(destination_dir.join("photo copy.jpg"), b"existing copy").unwrap();

        let target_path = next_destination_candidate(&source_path, &destination_dir).unwrap();

        assert_eq!(
            target_path.file_name().and_then(|value| value.to_str()),
            Some("photo copy 2.jpg")
        );
    }

    #[test]
    fn test_copy_image_to_folder_blocking_copies_with_conflict_name() {
        let dir = tempdir().unwrap();
        let source_path = dir.path().join("photo.jpg");
        let destination_dir = dir.path().join("destination");
        fs::create_dir(&destination_dir).unwrap();
        fs::write(&source_path, b"source").unwrap();
        fs::write(destination_dir.join("photo.jpg"), b"existing").unwrap();

        let copied_path = copy_image_to_folder_blocking(
            source_path.to_string_lossy().to_string(),
            destination_dir.to_string_lossy().to_string(),
        )
        .unwrap();

        assert!(Path::new(&copied_path).exists());
        assert_eq!(fs::read(Path::new(&copied_path)).unwrap(), b"source");
        assert_eq!(fs::read(destination_dir.join("photo.jpg")).unwrap(), b"existing");
    }

    #[test]
    fn test_copy_image_to_folder_blocking_reuses_matching_existing_destination() {
        let dir = tempdir().unwrap();
        let source_path = dir.path().join("photo.jpg");
        let destination_dir = dir.path().join("destination");
        fs::create_dir(&destination_dir).unwrap();
        fs::write(&source_path, b"same-bytes").unwrap();
        fs::write(destination_dir.join("photo.jpg"), b"same-bytes").unwrap();

        let copied_path = copy_image_to_folder_blocking(
            source_path.to_string_lossy().to_string(),
            destination_dir.to_string_lossy().to_string(),
        )
        .unwrap();

        assert_eq!(Path::new(&copied_path), destination_dir.join("photo.jpg").as_path());
        assert!(!destination_dir.join("photo copy.jpg").exists());
    }

    #[test]
    fn test_move_image_to_folder_blocking_moves_file() {
        let dir = tempdir().unwrap();
        let source_path = dir.path().join("photo.jpg");
        let destination_dir = dir.path().join("destination");
        fs::create_dir(&destination_dir).unwrap();
        fs::write(&source_path, b"source").unwrap();

        let moved_path = move_image_to_folder_blocking(
            source_path.to_string_lossy().to_string(),
            destination_dir.to_string_lossy().to_string(),
        )
        .unwrap();

        assert!(!source_path.exists());
        assert_eq!(fs::read(Path::new(&moved_path)).unwrap(), b"source");
    }

    #[test]
    fn test_move_image_to_folder_blocking_reuses_matching_existing_destination() {
        let dir = tempdir().unwrap();
        let source_path = dir.path().join("photo.jpg");
        let destination_dir = dir.path().join("destination");
        fs::create_dir(&destination_dir).unwrap();
        fs::write(&source_path, b"same-bytes").unwrap();
        fs::write(destination_dir.join("photo.jpg"), b"same-bytes").unwrap();

        let moved_path = move_image_to_folder_blocking(
            source_path.to_string_lossy().to_string(),
            destination_dir.to_string_lossy().to_string(),
        )
        .unwrap();

        assert_eq!(Path::new(&moved_path), destination_dir.join("photo.jpg").as_path());
        assert!(!source_path.exists());
        assert!(!destination_dir.join("photo copy.jpg").exists());
    }

    #[test]
    fn test_paths_match_handles_case_and_separator_differences() {
        let dir = tempdir().unwrap();
        let folder = dir.path().join("Photos");
        fs::create_dir(&folder).unwrap();
        let file = folder.join("Sample.JPG");
        fs::write(&file, b"same-file").unwrap();

        let with_forward_slashes = PathBuf::from(file.to_string_lossy().replace('\\', "/"));
        assert!(paths_match(&file, &with_forward_slashes));

        #[cfg(windows)]
        {
            let lower_path = PathBuf::from(file.to_string_lossy().to_ascii_lowercase());
            let upper_forward =
                PathBuf::from(file.to_string_lossy().to_ascii_uppercase().replace('\\', "/"));
            assert!(paths_match(&file, &lower_path));
            assert!(paths_match(&file, &upper_forward));

            // Non-existent paths fall back to lexical path_key comparison.
            assert!(paths_match(
                Path::new(r"C:\NonExistent\Folder\Image.JPG"),
                Path::new("c:/nonexistent/folder/image.jpg"),
            ));
            assert!(!paths_match(
                Path::new(r"C:\NonExistent\Folder\Image.JPG"),
                Path::new(r"C:\NonExistent\Folder\Other.JPG"),
            ));

            // Moving a file into its own folder with differing case/separators must not delete it.
            let destination_variant =
                folder.to_string_lossy().to_ascii_lowercase().replace('\\', "/");
            let moved_path = move_image_to_folder_blocking(
                file.to_string_lossy().to_string(),
                destination_variant,
            )
            .unwrap();
            assert!(file.is_file(), "sole copy must remain on disk");
            assert_eq!(fs::read(&file).unwrap(), b"same-file");
            assert!(paths_match(&file, Path::new(&moved_path)));
        }
    }

    #[test]
    fn test_transfer_images_to_folder_blocking_reports_successes_and_failures() {
        let dir = tempdir().unwrap();
        let source_path = dir.path().join("photo.jpg");
        let missing_path = dir.path().join("missing.jpg");
        let destination_dir = dir.path().join("destination");
        fs::create_dir(&destination_dir).unwrap();
        fs::write(&source_path, b"source").unwrap();

        let result = transfer_images_to_folder_blocking(
            vec![
                source_path.to_string_lossy().to_string(),
                missing_path.to_string_lossy().to_string(),
            ],
            destination_dir.to_string_lossy().to_string(),
            ImageTransferMode::Copy,
        );

        assert_eq!(result.successes.len(), 1);
        assert_eq!(result.successes[0].source_path, source_path.to_string_lossy());
        assert!(Path::new(&result.successes[0].target_path).exists());
        assert_eq!(result.failures.len(), 1);
        assert_eq!(result.failures[0].source_path, missing_path.to_string_lossy());
        assert!(result.failures[0].error.contains("valid file"));
    }

    #[test]
    fn test_copy_image_to_folder_blocking_rejects_missing_destination() {
        let dir = tempdir().unwrap();
        let source_path = dir.path().join("photo.jpg");
        fs::write(&source_path, b"source").unwrap();

        let error = copy_image_to_folder_blocking(
            source_path.to_string_lossy().to_string(),
            dir.path().join("missing").to_string_lossy().to_string(),
        )
        .unwrap_err();

        assert!(error.contains("valid destination folder"));
    }

    #[test]
    fn test_get_image_metadata_blocking_png_dimensions_and_size() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("tiny.png");

        image::RgbaImage::new(2, 3).save(&image_path).unwrap();
        let expected_size = fs::metadata(&image_path).unwrap().len();

        let metadata =
            get_image_metadata_blocking(image_path.to_string_lossy().to_string()).unwrap();

        assert_eq!(metadata.width, Some(2));
        assert_eq!(metadata.height, Some(3));
        assert_eq!(metadata.format, "PNG");
        assert_eq!(metadata.codec_backend, "rust_image");
        assert!(!metadata.native_decode_supported);
        assert_eq!(metadata.detail_backend, "unsupported");
        assert!(!metadata.detail_supported);
        assert_eq!(metadata.file_size_bytes, expected_size);
        assert!(metadata.browser_renderable);
        assert!(metadata.rust_decode_supported);
        assert!(metadata.metadata_supported);
        assert!(metadata.thumbnail_supported);
        assert_eq!(metadata.support_note, None);
    }

    #[test]
    fn test_get_image_metadata_blocking_uses_exif_oriented_dimensions() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("oriented.jpg");

        image::RgbImage::new(320, 160).save(&image_path).unwrap();
        add_exif_orientation(&image_path, 6);

        let metadata =
            get_image_metadata_blocking(image_path.to_string_lossy().to_string()).unwrap();

        assert_eq!(metadata.width, Some(160));
        assert_eq!(metadata.height, Some(320));
    }

    #[test]
    fn test_get_image_metadata_blocking_reports_raw_placeholder_support() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("sample.pef");
        fs::write(&image_path, b"not-a-decodable-raw").unwrap();
        let expected_size = fs::metadata(&image_path).unwrap().len();

        let metadata =
            get_image_metadata_blocking(image_path.to_string_lossy().to_string()).unwrap();

        assert_eq!(metadata.width, None);
        assert_eq!(metadata.height, None);
        assert_eq!(metadata.format, "Pentax RAW");
        assert_eq!(metadata.codec_backend, "unsupported");
        assert!(!metadata.native_decode_supported);
        assert_eq!(metadata.detail_backend, "unsupported");
        assert!(!metadata.detail_supported);
        assert_eq!(metadata.file_size_bytes, expected_size);
        assert!(!metadata.browser_renderable);
        assert!(!metadata.rust_decode_supported);
        assert!(metadata.metadata_supported);
        assert!(metadata.thumbnail_supported);
        assert!(metadata.support_note.as_deref().unwrap_or_default().contains("RAW"));
    }

    #[test]
    fn raf_bounded_metadata_reports_embedded_resolution_and_rust_backend() {
        let path = crate::raw_preview::tests::pinned_raf();
        let metadata = get_image_metadata_blocking(path.to_string_lossy().into_owned()).unwrap();
        assert_eq!((metadata.width, metadata.height), (Some(1280), Some(960)));
        assert_eq!(metadata.codec_backend, "rust_image");
        assert!(!metadata.native_decode_supported);
        assert!(!metadata.detail_supported);
        assert!(metadata.rust_decode_supported);
        assert!(metadata.support_note.unwrap().contains("embedded preview"));
    }

    #[test]
    fn tiff_family_bounded_metadata_reports_embedded_resolution_and_rust_backend() {
        let path = crate::raw_preview::tests::pinned_nef();
        let metadata = get_image_metadata_blocking(path.to_string_lossy().into_owned()).unwrap();
        assert_eq!((metadata.width, metadata.height), (Some(3008), Some(2000)));
        assert_eq!(metadata.codec_backend, "rust_image");
        assert!(!metadata.native_decode_supported);
        assert!(!metadata.detail_supported);
        assert!(metadata.rust_decode_supported);
        assert!(metadata.support_note.unwrap().contains("embedded preview"));
    }

    #[test]
    fn test_get_image_metadata_blocking_falls_back_for_heic_files() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("sample.heic");
        fs::write(&image_path, b"not-a-real-heic").unwrap();
        let expected_size = fs::metadata(&image_path).unwrap().len();

        let metadata =
            get_image_metadata_blocking(image_path.to_string_lossy().to_string()).unwrap();

        assert_eq!(metadata.width, None);
        assert_eq!(metadata.height, None);
        assert_eq!(metadata.format, "HEIC");
        assert_eq!(metadata.codec_backend, "browser_renderable");
        assert!(!metadata.native_decode_supported);
        #[cfg(windows)]
        assert_eq!(metadata.detail_backend, "windows_native");
        #[cfg(not(windows))]
        assert_eq!(metadata.detail_backend, "unsupported");
        assert!(!metadata.detail_supported);
        assert_eq!(metadata.file_size_bytes, expected_size);
        assert!(metadata.browser_renderable);
        assert!(!metadata.rust_decode_supported);
        assert!(metadata.metadata_supported);
        assert!(metadata.thumbnail_supported);
        assert!(metadata.support_note.as_deref().unwrap_or_default().contains("previews"));
    }

    #[test]
    fn test_get_image_metadata_blocking_falls_back_for_decode_limited_formats() {
        let dir = tempdir().unwrap();

        for (file_name, expected_format) in [
            ("sample.heic", "HEIC"),
            ("sample.heif", "HEIC"),
            ("sample.avif", "AVIF"),
            ("sample.svg", "SVG"),
        ] {
            let file_path = dir.path().join(file_name);
            fs::write(&file_path, b"not-a-decodable-image").unwrap();
            let expected_size = fs::metadata(&file_path).unwrap().len();

            let metadata =
                get_image_metadata_blocking(file_path.to_string_lossy().to_string()).unwrap();

            assert_eq!(metadata.width, None, "unexpected width for {}", file_name);
            assert_eq!(metadata.height, None, "unexpected height for {}", file_name);
            assert_eq!(
                metadata.file_size_bytes, expected_size,
                "unexpected size for {}",
                file_name
            );
            assert_eq!(metadata.format, expected_format, "unexpected format for {}", file_name);
            assert!(!metadata.detail_supported, "unexpected detail support for {}", file_name);
        }
    }

    #[test]
    fn test_codec_health_report_includes_cache_and_core_formats() {
        let dir = tempdir().unwrap();
        let report = codec_health_report_blocking(dir.path().to_path_buf());

        assert_eq!(report.platform, std::env::consts::OS);
        assert!(report.entries.iter().any(|entry| entry.label == "JPEG detail"));
        assert!(report.entries.iter().any(|entry| entry.label == "HEIC / HEIF"));
        assert!(report.entries.iter().any(|entry| entry.label == "Camera RAW"));
        assert_eq!(report.generated_cache.total_file_count, 0);
    }

    #[test]
    fn test_codec_health_entry_reports_native_status_for_heif() {
        let entry = codec_health_entry(
            "HEIC / HEIF",
            &["heic", "heif"],
            "Windows native codec enables previews.",
        );

        #[cfg(windows)]
        {
            assert!(entry.native_decoder_available.is_some());
            assert!(matches!(entry.status.as_str(), "native-ready" | "fallback"));
        }

        #[cfg(not(windows))]
        {
            assert_eq!(entry.native_decoder_available, None);
            assert_eq!(entry.status, "preview-first");
        }
    }

    #[test]
    fn test_codec_health_status_distinguishes_partial_native_coverage() {
        let capability = native_codecs::codec_capability_for_extension("cr2");
        let health = native_codecs::NativeDecoderHealth {
            available: false,
            decoder_names: vec!["Sample RAW decoder".to_string()],
            supported_extensions: vec!["cr2".to_string()],
            missing_extensions: vec!["nef".to_string()],
            error: None,
        };

        assert_eq!(codec_health_status(capability, Some(&health)), "partial");
    }

    #[test]
    fn test_get_exif_metadata_blocking_reads_xmp_sidecar_for_raw() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("sample.cr2");
        let sidecar_path = dir.path().join("sample.xmp");
        fs::write(&image_path, b"not-a-decodable-raw").unwrap();
        fs::write(
            &sidecar_path,
            r#"
            <x:xmpmeta xmlns:x="adobe:ns:meta/">
              <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
                <rdf:Description
                  xmlns:tiff="http://ns.adobe.com/tiff/1.0/"
                  xmlns:xmp="http://ns.adobe.com/xap/1.0/"
                  xmlns:exif="http://ns.adobe.com/exif/1.0/"
                  tiff:Make="Canon"
                  tiff:Model="EOS R5"
                  xmp:CreatorTool="Lightroom"
                  xmp:CreateDate="2026-05-20T10:20:30+10:00"
                  exif:FNumber="28/10"
                  exif:ExposureTime="1/250"
                  exif:FocalLength="85/1">
                  <exif:ISOSpeedRatings>
                    <rdf:Seq><rdf:li>400</rdf:li></rdf:Seq>
                  </exif:ISOSpeedRatings>
                </rdf:Description>
              </rdf:RDF>
            </x:xmpmeta>
            "#,
        )
        .unwrap();

        let metadata =
            get_exif_metadata_blocking(image_path.to_string_lossy().to_string()).unwrap();

        assert_eq!(metadata.make.as_deref(), Some("Canon"));
        assert_eq!(metadata.model.as_deref(), Some("EOS R5"));
        assert_eq!(metadata.software.as_deref(), Some("Lightroom"));
        assert_eq!(metadata.date_time.as_deref(), Some("2026-05-20T10:20:30+10:00"));
        assert_eq!(metadata.f_number, Some(2.8));
        assert_eq!(metadata.exposure_time.as_deref(), Some("1/250"));
        assert_eq!(metadata.iso, Some(400));
        assert_eq!(metadata.focal_length.as_deref(), Some("85/1"));
        assert_eq!(metadata.raw.get("XMP Sidecar").map(String::as_str), Some("sample.xmp"));
    }

    #[test]
    fn test_rotation_save_strategy_uses_lossless_attempt_for_jpeg_right_angles() {
        assert_eq!(
            rotation_save_strategy("jpg", 90),
            Some(RotationSaveStrategy::LosslessJpegThenFallback)
        );
        assert_eq!(
            rotation_save_strategy("jpeg", 180),
            Some(RotationSaveStrategy::LosslessJpegThenFallback)
        );
        assert_eq!(
            rotation_save_strategy("jpeg", 270),
            Some(RotationSaveStrategy::LosslessJpegThenFallback)
        );
    }

    #[test]
    fn test_rotation_save_strategy_uses_reencode_for_png() {
        assert_eq!(rotation_save_strategy("png", 90), Some(RotationSaveStrategy::Reencode));
    }

    #[test]
    fn test_rotation_save_strategy_rejects_unsupported_extensions() {
        assert_eq!(rotation_save_strategy("gif", 90), Some(RotationSaveStrategy::Unsupported));
    }

    #[test]
    fn test_try_lossless_jpeg_rotation_bytes_succeeds_for_aligned_jpeg() {
        let jpeg_bytes = make_test_jpeg(64, 48, Subsampling::S420);
        let rotated = try_lossless_jpeg_rotation_bytes(&jpeg_bytes, 90).unwrap();
        let rotated_image = image::load_from_memory(&rotated).unwrap();

        assert_eq!(rotated_image.dimensions(), (48, 64));
    }

    #[test]
    fn test_try_lossless_jpeg_rotation_bytes_fails_for_partial_mcu_jpeg() {
        let jpeg_bytes = make_test_jpeg(30, 30, Subsampling::S420);
        let error = try_lossless_jpeg_rotation_bytes(&jpeg_bytes, 90).unwrap_err();

        assert!(error.contains("not iMCU-aligned"));
    }

    #[test]
    fn test_save_rotated_image_blocking_falls_back_for_partial_mcu_jpeg() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("partial.jpg");
        fs::write(&image_path, make_test_jpeg(30, 46, Subsampling::S420)).unwrap();

        save_rotated_image_blocking(image_path.to_string_lossy().to_string(), 90).unwrap();

        let rotated = image::open(&image_path).unwrap();
        assert_eq!(rotated.dimensions(), (46, 30));
    }

    #[test]
    fn test_get_preview_image_blocking_respects_max_dimension() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("large.jpg");
        let cache_dir = dir.path().join("cache");
        image::RgbImage::from_pixel(5000, 3000, image::Rgb([200, 50, 50]))
            .save(&image_path)
            .unwrap();

        let preview_asset = get_preview_image_blocking(
            image_path.to_string_lossy().to_string(),
            2048,
            None,
            cache_dir,
        )
        .unwrap();
        let bytes = fs::read(&preview_asset.file_path).unwrap();
        let preview = image::load_from_memory(&bytes).unwrap();
        let (width, height) = preview.dimensions();

        assert!(
            preview_asset.file_path.ends_with(".jpg") || preview_asset.file_path.ends_with(".png")
        );
        assert!(width <= 2048);
        assert!(height <= 2048);
        assert_eq!(preview_asset.width, Some(width));
        assert_eq!(preview_asset.height, Some(height));
    }

    #[test]
    fn test_preview_policy_rejects_frontend_dimension_before_decode() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("malformed.jpg");
        let cache_dir = dir.path().join("cache");
        fs::write(&image_path, b"not a JPEG").unwrap();

        let error = get_preview_image_blocking(
            image_path.to_string_lossy().to_string(),
            8_193,
            None,
            cache_dir.clone(),
        )
        .unwrap_err();

        assert!(error.contains("safe limit of 8192"));
        assert!(!cache_dir.exists());
    }

    #[test]
    fn test_preview_policy_rejects_encoded_bytes_before_decode() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("oversized.jpg");
        let cache_dir = dir.path().join("cache");
        let file = File::create(&image_path).unwrap();
        file.set_len(512 * 1024 * 1024 + 1).unwrap();

        let error = get_preview_image_blocking(
            image_path.to_string_lossy().to_string(),
            2_048,
            None,
            cache_dir,
        )
        .unwrap_err();

        assert!(error.contains("Encoded image size"));
    }

    #[test]
    fn test_edit_policy_rejects_oversized_header_before_decode_and_preserves_files() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("oversized.jpg");
        let output_path = dir.path().join("cropped.jpg");
        let original = make_jpeg_header_with_dimensions(20_000, 20_000);
        fs::write(&image_path, &original).unwrap();

        let rotate_error =
            save_rotated_image_blocking(image_path.to_string_lossy().to_string(), 90).unwrap_err();
        assert!(rotate_error.contains("pixel count") || rotate_error.contains("working memory"));

        let clipboard_error =
            copy_image_to_clipboard_blocking(image_path.to_string_lossy().to_string()).unwrap_err();
        assert!(
            clipboard_error.contains("pixel count") || clipboard_error.contains("working memory")
        );

        let crop_error = save_cropped_copy_blocking(
            image_path.to_string_lossy().to_string(),
            CropRect { x: 0, y: 0, width: 10, height: 10 },
            output_path.to_string_lossy().to_string(),
            None,
        )
        .unwrap_err();
        assert!(crop_error.contains("pixel count") || crop_error.contains("working memory"));
        assert_eq!(fs::read(&image_path).unwrap(), original);
        assert!(!output_path.exists());
    }

    #[test]
    fn test_get_preview_image_blocking_does_not_upscale_small_images() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("small.png");
        let cache_dir = dir.path().join("cache");
        image::RgbaImage::from_pixel(640, 360, image::Rgba([0, 120, 220, 255]))
            .save(&image_path)
            .unwrap();

        let preview_asset = get_preview_image_blocking(
            image_path.to_string_lossy().to_string(),
            2048,
            None,
            cache_dir,
        )
        .unwrap();
        let bytes = fs::read(&preview_asset.file_path).unwrap();
        let preview = image::load_from_memory(&bytes).unwrap();
        let (width, height) = preview.dimensions();

        assert!(preview_asset.file_path.ends_with(".png"));
        assert_eq!(width, 640);
        assert_eq!(height, 360);
        assert_eq!(preview_asset.width, Some(640));
        assert_eq!(preview_asset.height, Some(360));
    }

    #[test]
    fn test_get_image_tile_blocking_writes_expected_jpeg_tile() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("large.jpg");
        let cache_dir = dir.path().join("cache");
        fs::write(&image_path, make_test_jpeg(640, 480, Subsampling::S444)).unwrap();

        let tile_asset = get_image_tile_blocking(
            image_path.to_string_lossy().to_string(),
            640,
            480,
            256,
            2,
            1,
            cache_dir,
        )
        .unwrap();
        let tile = image::open(&tile_asset.file_path).unwrap();

        assert!(tile_asset.file_path.ends_with(".jpg"));
        assert_eq!(tile.dimensions(), (128, 224));
        assert_eq!(tile_asset.width, Some(128));
        assert_eq!(tile_asset.height, Some(224));
    }

    #[test]
    fn large_jpeg_metadata_dimensions_use_header_probe_without_full_decode_budget() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("large-header.jpg");
        fs::write(&image_path, make_large_constant_jpeg()).unwrap();

        let metadata =
            get_image_metadata_blocking(image_path.to_string_lossy().into_owned()).unwrap();
        assert_eq!(metadata.width, Some(10_000));
        assert_eq!(metadata.height, Some(8_000));
        assert!(metadata.detail_supported);
    }

    #[test]
    fn large_jpeg_tile_command_reaches_cropped_decoder_path() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("large-tile.jpg");
        let cache_dir = dir.path().join("cache");
        fs::write(&image_path, make_large_constant_jpeg()).unwrap();

        let tile_asset = get_image_tile_blocking(
            image_path.to_string_lossy().into_owned(),
            10_000,
            8_000,
            128,
            0,
            0,
            cache_dir,
        )
        .unwrap();
        assert_eq!(image::open(&tile_asset.file_path).unwrap().dimensions(), (128, 128));
    }

    #[test]
    fn large_jpeg_preview_uses_reduced_decode_before_full_frame_budget() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("large-preview.jpg");
        let cache_dir = dir.path().join("cache");
        fs::write(&image_path, make_large_constant_jpeg()).unwrap();

        let preview = get_preview_image_blocking(
            image_path.to_string_lossy().into_owned(),
            2048,
            None,
            cache_dir,
        )
        .unwrap();
        assert_eq!(preview.width, Some(2_048));
        assert_eq!(preview.height, Some(1_638));
    }

    #[test]
    fn tile_header_probe_uses_tile_pixel_ceiling_not_preview_ceiling() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("large-tile-header.jpg");
        fs::write(&image_path, make_jpeg_header_with_dimensions(20_000, 15_000)).unwrap();

        assert_eq!(
            thumbnails::oriented_image_dimensions_for_operation(
                &image_path,
                image_resource_policy::OperationClass::Tile,
            )
            .unwrap(),
            (20_000, 15_000)
        );
        let metadata =
            get_image_metadata_blocking(image_path.to_string_lossy().into_owned()).unwrap();
        assert_eq!(metadata.width, Some(20_000));
        assert_eq!(metadata.height, Some(15_000));
        assert!(metadata.detail_supported);
        let preview_error = get_preview_image_blocking(
            image_path.to_string_lossy().into_owned(),
            2048,
            None,
            dir.path().join("preview-cache"),
        )
        .unwrap_err();
        assert!(preview_error.contains("pixel count") || preview_error.contains("working memory"));
    }

    #[test]
    fn test_get_image_tile_blocking_rejects_out_of_bounds_tiles() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("large.jpg");
        let cache_dir = dir.path().join("cache");
        fs::write(&image_path, make_test_jpeg(640, 480, Subsampling::S444)).unwrap();

        let error = get_image_tile_blocking(
            image_path.to_string_lossy().to_string(),
            640,
            480,
            256,
            3,
            1,
            cache_dir,
        )
        .unwrap_err();

        assert!(error.contains("outside"));
    }

    #[test]
    fn test_get_image_tile_blocking_rejects_stale_source_dimensions() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("large.jpg");
        let cache_dir = dir.path().join("cache");
        fs::write(&image_path, make_test_jpeg(640, 480, Subsampling::S444)).unwrap();

        let error = get_image_tile_blocking(
            image_path.to_string_lossy().to_string(),
            800,
            480,
            256,
            0,
            0,
            cache_dir,
        )
        .unwrap_err();

        assert!(error.contains("stale"));
    }

    #[test]
    fn crop_copy_and_overwrite_match_rotate_then_crop_pixels_for_every_quarter_turn() {
        let dir = tempdir().unwrap();
        let original = image::RgbaImage::from_fn(11, 7, |x, y| {
            image::Rgba([(x * 19) as u8, (y * 31) as u8, (x + y * 11) as u8, 255])
        });
        for rotation in [0, 90, 180, 270] {
            for rect in [
                CropRect { x: 1, y: 2, width: 3, height: 4 },
                CropRect { x: 0, y: 0, width: 1, height: 7 },
                CropRect { x: 6, y: 0, width: 1, height: 1 },
            ] {
                let source = dir.path().join("source.png");
                let output = dir.path().join("output.png");
                original.save(&source).unwrap();
                let rotated =
                    apply_rotation(image::DynamicImage::ImageRgba8(original.clone()), rotation)
                        .unwrap();
                let expected =
                    image::imageops::crop_imm(&rotated, rect.x, rect.y, rect.width, rect.height)
                        .to_image();
                save_cropped_copy_blocking(
                    source.to_string_lossy().into_owned(),
                    rect,
                    output.to_string_lossy().into_owned(),
                    Some(rotation),
                )
                .unwrap();
                assert_eq!(image::open(&output).unwrap().to_rgba8(), expected);
                assert_eq!(image::open(&source).unwrap().to_rgba8(), original);
                fs::remove_file(&output).unwrap();
                overwrite_with_crop_blocking(
                    source.to_string_lossy().into_owned(),
                    rect,
                    Some(rotation),
                )
                .unwrap();
                assert_eq!(image::open(&source).unwrap().to_rgba8(), expected);
            }
        }
    }

    #[test]
    fn crop_high_depth_preserves_existing_rgba8_conversion() {
        let source = image::DynamicImage::ImageRgba16(image::ImageBuffer::from_fn(9, 6, |x, y| {
            image::Rgba([(x * 6_000) as u16, (y * 10_000) as u16, 12_345, 65_535])
        }));
        let rect = CropRect { x: 1, y: 2, width: 3, height: 4 };
        for rotation in [0, 90, 180, 270] {
            let rotated = apply_rotation(source.clone(), rotation).unwrap();
            let expected =
                image::imageops::crop_imm(&rotated, rect.x, rect.y, rect.width, rect.height)
                    .to_image();
            let actual = crop_before_rotation(
                source.clone(),
                rect,
                rotation,
                image_resource_policy::OperationClass::Crop,
            )
            .unwrap();
            assert_eq!(actual, expected);
        }
    }

    #[test]
    fn test_save_cropped_copy_blocking_writes_new_image_with_expected_dimensions() {
        let dir = tempdir().unwrap();
        let input_path = dir.path().join("source.png");
        let output_path = dir.path().join("source-cropped.png");

        image::RgbaImage::from_pixel(100, 80, image::Rgba([10, 20, 30, 255]))
            .save(&input_path)
            .unwrap();

        save_cropped_copy_blocking(
            input_path.to_string_lossy().to_string(),
            CropRect { x: 10, y: 5, width: 40, height: 30 },
            output_path.to_string_lossy().to_string(),
            None,
        )
        .unwrap();

        let cropped = image::open(&output_path).unwrap();
        let original = image::open(&input_path).unwrap();

        assert_eq!(cropped.dimensions(), (40, 30));
        assert_eq!(original.dimensions(), (100, 80));
    }

    #[test]
    fn test_save_scaled_copy_blocking_writes_new_image_with_expected_dimensions() {
        let dir = tempdir().unwrap();
        let input_path = dir.path().join("source.png");
        let output_path = dir.path().join("source-scaled.png");

        image::RgbaImage::from_pixel(100, 80, image::Rgba([10, 20, 30, 255]))
            .save(&input_path)
            .unwrap();

        save_scaled_copy_blocking(
            input_path.to_string_lossy().to_string(),
            output_path.to_string_lossy().to_string(),
            50,
            40,
            20.0,
            30.0,
        )
        .unwrap();

        let scaled = image::open(&output_path).unwrap();
        let original = image::open(&input_path).unwrap();

        assert_eq!(scaled.dimensions(), (50, 40));
        assert_eq!(original.dimensions(), (100, 80));
    }

    #[test]
    fn test_save_scaled_copy_blocking_rejects_invalid_dimensions() {
        let dir = tempdir().unwrap();
        let input_path = dir.path().join("source.png");
        let output_path = dir.path().join("source-scaled.png");

        image::RgbaImage::from_pixel(64, 64, image::Rgba([120, 10, 30, 255]))
            .save(&input_path)
            .unwrap();

        let error = save_scaled_copy_blocking(
            input_path.to_string_lossy().to_string(),
            output_path.to_string_lossy().to_string(),
            0,
            40,
            0.0,
            0.0,
        )
        .unwrap_err();

        assert!(error.contains("greater than zero"));
        assert!(!output_path.exists());
    }

    #[test]
    fn test_save_scaled_copy_blocking_rejects_excessive_pixel_count() {
        let dir = tempdir().unwrap();
        let input_path = dir.path().join("source.png");
        let output_path = dir.path().join("source-scaled.png");

        image::RgbaImage::from_pixel(64, 64, image::Rgba([120, 10, 30, 255]))
            .save(&input_path)
            .unwrap();

        let error = save_scaled_copy_blocking(
            input_path.to_string_lossy().to_string(),
            output_path.to_string_lossy().to_string(),
            65_535,
            65_535,
            0.0,
            0.0,
        )
        .unwrap_err();

        assert!(error.contains("limited to 50 megapixels"));
        assert!(!output_path.exists());
    }

    #[test]
    fn test_scaled_copy_preflight_rejects_huge_source_dimensions() {
        let error = image_resource_policy::validate_export_memory(
            16_000,
            1_000,
            256_000_000,
            16,
            3840,
            2160,
            (false, false),
        )
        .unwrap_err()
        .to_string();

        assert!(error.contains("working memory"));
    }

    #[test]
    fn test_save_scaled_copy_blocking_rejects_unsupported_source_format() {
        let dir = tempdir().unwrap();
        let input_path = dir.path().join("source.svg");
        let output_path = dir.path().join("source-scaled.jpg");
        fs::write(&input_path, "<svg xmlns=\"http://www.w3.org/2000/svg\" />").unwrap();

        let error = save_scaled_copy_blocking(
            input_path.to_string_lossy().to_string(),
            output_path.to_string_lossy().to_string(),
            50,
            40,
            0.0,
            0.0,
        )
        .unwrap_err();

        assert!(error.contains("source images"));
        assert!(!output_path.exists());
    }

    #[test]
    fn test_save_scaled_copy_blocking_rejects_unsupported_output_format() {
        let dir = tempdir().unwrap();
        let input_path = dir.path().join("source.png");
        let output_path = dir.path().join("source-scaled.heic");

        image::RgbaImage::from_pixel(100, 80, image::Rgba([10, 20, 30, 255]))
            .save(&input_path)
            .unwrap();

        let error = save_scaled_copy_blocking(
            input_path.to_string_lossy().to_string(),
            output_path.to_string_lossy().to_string(),
            50,
            40,
            0.0,
            0.0,
        )
        .unwrap_err();

        assert!(error.contains("can save"));
        assert!(!output_path.exists());
    }

    #[test]
    fn test_save_scaled_copy_blocking_can_replace_existing_output() {
        let dir = tempdir().unwrap();
        let input_path = dir.path().join("source.png");
        let output_path = dir.path().join("source-scaled.png");

        image::RgbaImage::from_pixel(100, 80, image::Rgba([10, 20, 30, 255]))
            .save(&input_path)
            .unwrap();
        image::RgbaImage::from_pixel(8, 8, image::Rgba([200, 10, 30, 255]))
            .save(&output_path)
            .unwrap();

        save_scaled_copy_blocking(
            input_path.to_string_lossy().to_string(),
            output_path.to_string_lossy().to_string(),
            50,
            40,
            0.0,
            0.0,
        )
        .unwrap();

        let scaled = image::open(&output_path).unwrap();
        assert_eq!(scaled.dimensions(), (50, 40));
    }

    #[test]
    fn test_save_cropped_copy_blocking_rejects_out_of_bounds_crop() {
        let dir = tempdir().unwrap();
        let input_path = dir.path().join("source.png");
        let output_path = dir.path().join("source-cropped.png");

        image::RgbaImage::from_pixel(64, 64, image::Rgba([120, 10, 30, 255]))
            .save(&input_path)
            .unwrap();

        let error = save_cropped_copy_blocking(
            input_path.to_string_lossy().to_string(),
            CropRect { x: 50, y: 50, width: 20, height: 20 },
            output_path.to_string_lossy().to_string(),
            None,
        )
        .unwrap_err();

        assert!(error.contains("outside the image bounds"));
        assert!(!output_path.exists());
    }

    #[test]
    fn test_save_cropped_copy_blocking_rejects_zero_sized_crop() {
        let dir = tempdir().unwrap();
        let input_path = dir.path().join("source.png");
        let output_path = dir.path().join("source-cropped.png");

        image::RgbaImage::from_pixel(64, 64, image::Rgba([120, 10, 30, 255]))
            .save(&input_path)
            .unwrap();

        let error = save_cropped_copy_blocking(
            input_path.to_string_lossy().to_string(),
            CropRect { x: 0, y: 0, width: 0, height: 20 },
            output_path.to_string_lossy().to_string(),
            None,
        )
        .unwrap_err();

        assert!(error.contains("non-zero width and height"));
        assert!(!output_path.exists());
    }

    #[test]
    fn test_save_cropped_copy_blocking_rejects_same_path_as_source() {
        let dir = tempdir().unwrap();
        let input_path = dir.path().join("source.png");

        image::RgbaImage::from_pixel(64, 64, image::Rgba([120, 10, 30, 255]))
            .save(&input_path)
            .unwrap();

        let original = image::open(&input_path).unwrap();
        let error = save_cropped_copy_blocking(
            input_path.to_string_lossy().to_string(),
            CropRect { x: 0, y: 0, width: 20, height: 20 },
            input_path.to_string_lossy().to_string(),
            None,
        )
        .unwrap_err();

        assert!(error.contains("must not match the original image"));
        assert_eq!(image::open(&input_path).unwrap().dimensions(), original.dimensions());
    }

    #[test]
    fn test_save_cropped_copy_blocking_rejects_existing_output_file() {
        let dir = tempdir().unwrap();
        let input_path = dir.path().join("source.png");
        let output_path = dir.path().join("existing.png");

        image::RgbaImage::from_pixel(64, 64, image::Rgba([120, 10, 30, 255]))
            .save(&input_path)
            .unwrap();
        image::RgbaImage::from_pixel(10, 10, image::Rgba([255, 0, 0, 255]))
            .save(&output_path)
            .unwrap();

        let existing = image::open(&output_path).unwrap();
        let error = save_cropped_copy_blocking(
            input_path.to_string_lossy().to_string(),
            CropRect { x: 0, y: 0, width: 20, height: 20 },
            output_path.to_string_lossy().to_string(),
            None,
        )
        .unwrap_err();

        assert!(error.contains("already exists"));
        assert_eq!(image::open(&output_path).unwrap().dimensions(), existing.dimensions());
    }

    #[test]
    fn test_overwrite_with_crop_blocking_replaces_original_dimensions() {
        let dir = tempdir().unwrap();
        let input_path = dir.path().join("source.png");

        image::RgbaImage::from_pixel(120, 90, image::Rgba([10, 20, 30, 255]))
            .save(&input_path)
            .unwrap();

        overwrite_with_crop_blocking(
            input_path.to_string_lossy().to_string(),
            CropRect { x: 10, y: 15, width: 50, height: 40 },
            None,
        )
        .unwrap();

        let overwritten = image::open(&input_path).unwrap();
        assert_eq!(overwritten.dimensions(), (50, 40));
    }

    #[test]
    fn test_overwrite_with_crop_blocking_invalid_crop_keeps_original_dimensions() {
        let dir = tempdir().unwrap();
        let input_path = dir.path().join("source.png");

        image::RgbaImage::from_pixel(120, 90, image::Rgba([10, 20, 30, 255]))
            .save(&input_path)
            .unwrap();

        let before = image::open(&input_path).unwrap();
        let error = overwrite_with_crop_blocking(
            input_path.to_string_lossy().to_string(),
            CropRect { x: 110, y: 80, width: 20, height: 20 },
            None,
        )
        .unwrap_err();

        assert!(error.contains("outside the image bounds"));
        assert_eq!(image::open(&input_path).unwrap().dimensions(), before.dimensions());
    }

    #[cfg(windows)]
    #[test]
    fn test_overwrite_with_crop_blocking_preserves_unrelated_backup_named_file() {
        let dir = tempdir().unwrap();
        let input_path = dir.path().join("photo.jpg");
        let unrelated_backup_path = dir.path().join("photo.lightframe-backup");
        let sentinel = b"keep-this-backup-file";

        image::RgbImage::from_pixel(120, 90, image::Rgb([10, 20, 30])).save(&input_path).unwrap();
        fs::write(&unrelated_backup_path, sentinel).unwrap();

        overwrite_with_crop_blocking(
            input_path.to_string_lossy().to_string(),
            CropRect { x: 10, y: 15, width: 50, height: 40 },
            None,
        )
        .unwrap();

        assert_eq!(image::open(&input_path).unwrap().dimensions(), (50, 40));
        assert_eq!(fs::read(&unrelated_backup_path).unwrap(), sentinel);
    }

    #[test]
    fn test_app_settings_deserialize_legacy_json_without_window_bounds() {
        let legacy_json = r#"{
            "theme":"dark",
            "slideshow_interval_seconds":4,
            "loop_slideshow":false,
            "shuffle_slideshow":false,
            "auto_fullscreen_on_slideshow":true,
            "mouse_wheel_behavior":"zoom",
            "default_fit_mode":"fit",
            "remember_window_bounds":true,
            "sort_order":"name",
            "show_thumbnails":true
        }"#;

        let settings: AppSettings = serde_json::from_str(legacy_json).unwrap();
        assert_eq!(settings.window_x, None);
        assert_eq!(settings.window_y, None);
        assert_eq!(settings.window_width, None);
        assert_eq!(settings.window_height, None);
        assert_eq!(settings.last_window_display_key, None);
        assert!(settings.window_bounds_by_display.is_empty());
        assert!(!settings.open_projector_in_grid_view);
        assert_eq!(settings.performance_mode, "balanced");
        assert!(settings.show_image_captions);
        assert_eq!(settings.slideshow_direction, "forward");
        assert!(settings.auto_refresh_folder);
        assert_eq!(settings.update_channel, "stable");
        assert_eq!(
            settings.saved_view_presets,
            vec!["favorites".to_string(), "rated4".to_string(), "unreviewed".to_string()]
        );
        assert!(settings.recent_folders.is_empty());
        assert_eq!(settings.external_editor_path, None);
        assert_eq!(settings.external_editor_label, None);
        assert!(settings.persisted_marked_folders.is_empty());
        assert!(!settings.skip_delete_confirmation);
        assert!(!settings.sync_curation_to_xmp_sidecar);
    }

    fn build_test_jpeg_with_com_marker(width: u32, height: u32, comment: &[u8]) -> Vec<u8> {
        let img = image::RgbImage::from_fn(width, height, |x, y| {
            image::Rgb([(x * 4) as u8, (y * 4) as u8, 128])
        });
        let mut encoded = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut encoded, 90)
            .encode_image(&image::DynamicImage::ImageRgb8(img))
            .unwrap();
        assert_eq!(&encoded[0..2], &[0xFF, 0xD8]);
        let marker_len = (comment.len() + 2) as u16;
        let mut with_com = Vec::with_capacity(encoded.len() + 4 + comment.len());
        with_com.extend_from_slice(&encoded[0..2]);
        with_com.extend_from_slice(&[0xFF, 0xFE]);
        with_com.extend_from_slice(&marker_len.to_be_bytes());
        with_com.extend_from_slice(comment);
        with_com.extend_from_slice(&encoded[2..]);
        with_com
    }

    #[test]
    fn lossless_jpeg_crop_produces_exact_dimensions_and_preserves_markers() {
        let marker = b"LightFrameLosslessMarker";
        let jpeg = build_test_jpeg_with_com_marker(64, 64, marker);
        let cropped = try_lossless_jpeg_crop_bytes(
            &jpeg,
            CropRect { x: 16, y: 16, width: 32, height: 24 },
            0,
        )
        .expect("MCU-aligned crop should take lossless fast path");

        let decoder = libjpeg_turbo_rs::Decoder::new(&cropped).unwrap();
        assert_eq!(decoder.header().width, 32);
        assert_eq!(decoder.header().height, 24);
        assert!(
            cropped.windows(marker.len()).any(|window| window == marker),
            "expected COM marker to be preserved losslessly"
        );
    }

    #[test]
    fn lossless_jpeg_crop_falls_back_for_unaligned_origin_or_nonzero_rotation() {
        let jpeg = build_test_jpeg_with_com_marker(64, 64, b"marker");
        assert!(try_lossless_jpeg_crop_bytes(
            &jpeg,
            CropRect { x: 3, y: 16, width: 32, height: 24 },
            0,
        )
        .is_none());
        assert!(try_lossless_jpeg_crop_bytes(
            &jpeg,
            CropRect { x: 16, y: 16, width: 32, height: 24 },
            90,
        )
        .is_none());
    }

    #[test]
    fn lossless_jpeg_crop_save_copy_and_overwrite_preserve_markers_and_fallback_cleanly() {
        let dir = tempfile::tempdir().unwrap();
        let marker = b"LosslessCropCopyMarker";
        let jpeg = build_test_jpeg_with_com_marker(64, 64, marker);
        let src_path = dir.path().join("source.jpg");
        let copy_path = dir.path().join("cropped.jpg");
        fs::write(&src_path, &jpeg).unwrap();

        save_cropped_copy_blocking(
            src_path.to_string_lossy().into_owned(),
            CropRect { x: 16, y: 16, width: 32, height: 32 },
            copy_path.to_string_lossy().into_owned(),
            Some(0),
        )
        .unwrap();
        let copy_bytes = fs::read(&copy_path).unwrap();
        let copy_header = libjpeg_turbo_rs::Decoder::new(&copy_bytes).unwrap();
        assert_eq!((copy_header.header().width, copy_header.header().height), (32, 32));
        assert!(copy_bytes.windows(marker.len()).any(|w| w == marker));

        // Non-MCU-aligned overwrite falls back cleanly to re-encode and produces exact dimensions.
        overwrite_with_crop_blocking(
            src_path.to_string_lossy().into_owned(),
            CropRect { x: 5, y: 7, width: 30, height: 26 },
            Some(0),
        )
        .unwrap();
        let (w, h) = image::image_dimensions(&src_path).unwrap();
        assert_eq!((w, h), (30, 26));
    }

    #[cfg(windows)]
    #[test]
    fn test_open_in_external_application_validates_executable_extensions() {
        let dir = tempfile::tempdir().unwrap();
        let image = dir.path().join("photo.jpg");
        let txt_app = dir.path().join("script.txt");
        fs::write(&image, b"dummy-image").unwrap();
        fs::write(&txt_app, b"dummy-script").unwrap();

        let error = open_in_external_application_blocking(
            image.to_string_lossy().to_string(),
            txt_app.to_string_lossy().to_string(),
        )
        .unwrap_err();

        assert!(error.contains("does not have a recognized executable extension"));
    }

    #[test]
    fn test_generated_cache_command_scope_animation_frames_deserializes_and_clears_scoped_bucket() {
        let scope: GeneratedCacheCommandScope = serde_json::from_str("\"animationFrames\"")
            .expect("animationFrames should deserialize");
        assert_eq!(scope, GeneratedCacheCommandScope::AnimationFrames);
        assert_eq!(
            thumbnails::GeneratedCacheClearScope::from(scope),
            thumbnails::GeneratedCacheClearScope::AnimationFrames
        );

        let dir = tempfile::tempdir().unwrap();
        let thumb_file = dir.path().join("thumbnails").join(format!("{}.jpg", "a".repeat(64)));
        let preview_file = dir.path().join("previews").join(format!("{}.jpg", "b".repeat(64)));
        let tile_file = dir.path().join("tiles").join(format!("{}.png", "c".repeat(64)));
        let anim_file = dir.path().join("animation-frames").join(format!("{}.png", "d".repeat(64)));
        for path in [&thumb_file, &preview_file, &tile_file, &anim_file] {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, b"cache-entry").unwrap();
        }

        let _anim_lock = crate::animation::lock_decoder_cache_for_test();
        let summary = thumbnails::clear_generated_cache(dir.path(), scope.into()).unwrap();
        assert!(!anim_file.exists());
        assert!(thumb_file.exists());
        assert!(preview_file.exists());
        assert!(tile_file.exists());
        assert_eq!(summary.total_file_count, 3);
    }

    fn write_quadrant_jpeg_with_orientation(
        path: &Path,
        width: u32,
        height: u32,
        orientation: u16,
    ) {
        let half_w = width / 2;
        let half_h = height / 2;
        let raw = image::RgbImage::from_fn(width, height, |x, y| {
            if x < half_w && y < half_h {
                image::Rgb([240, 20, 20])
            } else if x >= half_w && y < half_h {
                image::Rgb([20, 240, 20])
            } else if x < half_w && y >= half_h {
                image::Rgb([20, 20, 240])
            } else {
                image::Rgb([240, 240, 20])
            }
        });
        let mut file = File::create(path).unwrap();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut file, 100)
            .encode_image(&image::DynamicImage::ImageRgb8(raw))
            .unwrap();
        drop(file);

        let mut image = fs::read(path).unwrap();
        let mut exif = b"Exif\0\0II*\0\x08\0\0\0\x01\0".to_vec();
        exif.extend_from_slice(&0x0112_u16.to_le_bytes());
        exif.extend_from_slice(&3_u16.to_le_bytes());
        exif.extend_from_slice(&1_u32.to_le_bytes());
        exif.extend_from_slice(&orientation.to_le_bytes());
        exif.extend_from_slice(&0_u16.to_le_bytes());
        exif.extend_from_slice(&0_u32.to_le_bytes()); // next IFD offset = 0

        let segment_length = u16::try_from(exif.len() + 2).unwrap();
        let mut segment = vec![0xff, 0xe1];
        segment.extend_from_slice(&segment_length.to_be_bytes());
        segment.extend_from_slice(&exif);
        image.splice(2..2, segment);
        fs::write(path, image).unwrap();
    }

    fn assert_rgb_close(actual: [u8; 3], expected: [u8; 3], context: &str) {
        for channel in 0..3 {
            let diff = actual[channel].abs_diff(expected[channel]);
            assert!(
                diff <= 30,
                "{context}: channel {channel} mismatch, actual={actual:?}, expected={expected:?}"
            );
        }
    }

    fn read_exif_orientation(path: &Path) -> Option<u32> {
        let mut file = std::io::BufReader::new(File::open(path).unwrap());
        let metadata = exif::Reader::new().read_from_container(&mut file).ok()?;
        metadata.get_field(exif::Tag::Orientation, exif::In::PRIMARY)?.value.get_uint(0)
    }

    #[test]
    fn crop_copy_and_overwrite_respect_exif_orientations_6_and_8() {
        for orientation in [6_u16, 8_u16] {
            let dir = tempdir().unwrap();
            let src = dir.path().join("oriented.jpg");
            let copy = dir.path().join("copy.png");
            // Raw 32x16 -> visually 16x32 when orientation is 6 or 8.
            write_quadrant_jpeg_with_orientation(&src, 32, 16, orientation);

            // Visual top-left quadrant is x in [0..8), y in [0..16):
            // orientation 6 -> Blue [20, 20, 240]; orientation 8 -> Green [20, 240, 20].
            let expected_top_left = if orientation == 6 { [20, 20, 240] } else { [20, 240, 20] };
            let crop_rect = CropRect { x: 0, y: 0, width: 8, height: 16 };

            save_cropped_copy_blocking(
                src.to_string_lossy().into_owned(),
                crop_rect,
                copy.to_string_lossy().into_owned(),
                None,
            )
            .unwrap();
            let copy_img = image::open(&copy).unwrap().to_rgb8();
            assert_eq!(copy_img.dimensions(), (8, 16));
            assert_rgb_close(
                copy_img.get_pixel(4, 8).0,
                expected_top_left,
                &format!("save_cropped_copy orientation={orientation}"),
            );

            overwrite_with_crop_blocking(src.to_string_lossy().into_owned(), crop_rect, None)
                .unwrap();
            let overwritten = image::open(&src).unwrap().to_rgb8();
            assert_eq!(overwritten.dimensions(), (8, 16));
            assert_rgb_close(
                overwritten.get_pixel(4, 8).0,
                expected_top_left,
                &format!("overwrite_with_crop orientation={orientation}"),
            );
            assert_eq!(read_exif_orientation(&src), Some(1));
        }
    }

    #[test]
    fn save_rotated_image_respects_exif_orientations_6_and_2() {
        // Orientation 6 (90 CW) + 90 CW = net 180 on 32x16 -> 32x16, top-left becomes Yellow.
        {
            let dir = tempdir().unwrap();
            let src = dir.path().join("orient6.jpg");
            write_quadrant_jpeg_with_orientation(&src, 32, 16, 6);
            save_rotated_image_blocking(src.to_string_lossy().into_owned(), 90).unwrap();

            let rotated = image::open(&src).unwrap().to_rgb8();
            assert_eq!(rotated.dimensions(), (32, 16));
            assert_rgb_close(rotated.get_pixel(8, 4).0, [240, 240, 20], "orient6 +90 top-left");
            assert_rgb_close(rotated.get_pixel(24, 4).0, [20, 20, 240], "orient6 +90 top-right");
            assert_rgb_close(rotated.get_pixel(8, 12).0, [20, 240, 20], "orient6 +90 bottom-left");
            assert_rgb_close(
                rotated.get_pixel(24, 12).0,
                [240, 20, 20],
                "orient6 +90 bottom-right",
            );
            assert_eq!(read_exif_orientation(&src), Some(1));
        }

        // Orientation 2 (horizontal flip: TL=Green, TR=Red, BL=Yellow, BR=Blue) + 90 CW -> 16x32:
        // TL=Yellow, TR=Green, BL=Blue, BR=Red.
        {
            let dir = tempdir().unwrap();
            let src = dir.path().join("orient2.jpg");
            write_quadrant_jpeg_with_orientation(&src, 32, 16, 2);
            save_rotated_image_blocking(src.to_string_lossy().into_owned(), 90).unwrap();

            let rotated = image::open(&src).unwrap().to_rgb8();
            assert_eq!(rotated.dimensions(), (16, 32));
            assert_rgb_close(rotated.get_pixel(4, 8).0, [240, 240, 20], "orient2 +90 top-left");
            assert_rgb_close(rotated.get_pixel(12, 8).0, [20, 240, 20], "orient2 +90 top-right");
            assert_rgb_close(rotated.get_pixel(4, 24).0, [20, 20, 240], "orient2 +90 bottom-left");
            assert_rgb_close(
                rotated.get_pixel(12, 24).0,
                [240, 20, 20],
                "orient2 +90 bottom-right",
            );
            assert_eq!(read_exif_orientation(&src), Some(1));
        }
    }

    #[test]
    fn save_scaled_copy_respects_exif_orientation_6() {
        let dir = tempdir().unwrap();
        let src = dir.path().join("orient6.jpg");
        let dst = dir.path().join("scaled.png");
        // Raw 32x16 with orientation 6 -> visually 16x32, scaled to (8, 16).
        write_quadrant_jpeg_with_orientation(&src, 32, 16, 6);

        save_scaled_copy_blocking(
            src.to_string_lossy().into_owned(),
            dst.to_string_lossy().into_owned(),
            8,
            16,
            0.0,
            0.0,
        )
        .unwrap();

        let scaled = image::open(&dst).unwrap().to_rgb8();
        assert_eq!(scaled.dimensions(), (8, 16));
        assert_rgb_close(scaled.get_pixel(2, 4).0, [20, 20, 240], "scaled orient6 top-left");
        assert_rgb_close(scaled.get_pixel(6, 4).0, [240, 20, 20], "scaled orient6 top-right");
        assert_rgb_close(scaled.get_pixel(2, 12).0, [240, 240, 20], "scaled orient6 bottom-left");
        assert_rgb_close(scaled.get_pixel(6, 12).0, [20, 240, 20], "scaled orient6 bottom-right");
    }

    #[test]
    fn clipboard_decode_helper_respects_exif_orientations_6_and_3() {
        {
            let dir = tempdir().unwrap();
            let src = dir.path().join("orient6.jpg");
            write_quadrant_jpeg_with_orientation(&src, 32, 16, 6);
            let rgba = decode_image_for_clipboard(&src).unwrap();
            assert_eq!(rgba.dimensions(), (16, 32));
            let px = rgba.get_pixel(4, 8).0;
            assert_rgb_close([px[0], px[1], px[2]], [20, 20, 240], "clipboard orient6 top-left");
            let px = rgba.get_pixel(12, 8).0;
            assert_rgb_close([px[0], px[1], px[2]], [240, 20, 20], "clipboard orient6 top-right");
        }
        {
            let dir = tempdir().unwrap();
            let src = dir.path().join("orient3.jpg");
            write_quadrant_jpeg_with_orientation(&src, 32, 16, 3);
            let rgba = decode_image_for_clipboard(&src).unwrap();
            assert_eq!(rgba.dimensions(), (32, 16));
            let px = rgba.get_pixel(8, 4).0;
            assert_rgb_close([px[0], px[1], px[2]], [240, 240, 20], "clipboard orient3 top-left");
            let px = rgba.get_pixel(24, 12).0;
            assert_rgb_close(
                [px[0], px[1], px[2]],
                [240, 20, 20],
                "clipboard orient3 bottom-right",
            );
        }
    }

    struct ChunkedReader<'a> {
        data: &'a [u8],
        pos: usize,
        max_chunk: usize,
        inject_interrupt: bool,
    }

    impl<'a> ChunkedReader<'a> {
        fn new(data: &'a [u8], max_chunk: usize, inject_interrupt: bool) -> Self {
            Self { data, pos: 0, max_chunk, inject_interrupt }
        }
    }

    impl Read for ChunkedReader<'_> {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if self.inject_interrupt {
                self.inject_interrupt = false;
                return Err(io::Error::new(io::ErrorKind::Interrupted, "simulated EINTR"));
            }
            if self.pos >= self.data.len() {
                return Ok(0);
            }
            let remaining = self.data.len() - self.pos;
            let count = remaining.min(buf.len()).min(self.max_chunk);
            buf[..count].copy_from_slice(&self.data[self.pos..self.pos + count]);
            self.pos += count;
            Ok(count)
        }
    }

    #[test]
    fn readers_match_by_content_handles_short_partial_reads_and_interrupts() {
        let payload: Vec<u8> = (0..20_000_usize).map(|i| ((i * 31 + 7) % 251) as u8).collect();
        let mut left = ChunkedReader::new(&payload, 7, true);
        let mut right = ChunkedReader::new(&payload, 113, false);
        assert!(readers_match_by_content(&mut left, &mut right).unwrap());

        let mut single_byte_left = ChunkedReader::new(&payload, 1, false);
        let mut full_chunk_right = ChunkedReader::new(&payload, 8192, true);
        assert!(readers_match_by_content(&mut single_byte_left, &mut full_chunk_right).unwrap());

        let mut different = payload.clone();
        *different.last_mut().unwrap() ^= 0xFF;
        let mut diff_left = ChunkedReader::new(&payload, 19, false);
        let mut diff_right = ChunkedReader::new(&different, 97, false);
        assert!(!readers_match_by_content(&mut diff_left, &mut diff_right).unwrap());

        let mut shorter_left = ChunkedReader::new(&payload[..19_999], 13, false);
        let mut full_right = ChunkedReader::new(&payload, 257, false);
        assert!(!readers_match_by_content(&mut shorter_left, &mut full_right).unwrap());

        let mut empty_left = ChunkedReader::new(&[], 5, false);
        let mut empty_right = ChunkedReader::new(&[], 11, false);
        assert!(readers_match_by_content(&mut empty_left, &mut empty_right).unwrap());
    }

    #[test]
    fn temp_file_guard_cleans_up_on_drop_and_preserves_when_disarmed() {
        let dir = tempdir().unwrap();
        let leaked_path = dir.path().join("staged-error.png");
        fs::write(&leaked_path, b"partial").unwrap();
        {
            let _guard = TempFileGuard::new(leaked_path.clone());
        }
        assert!(!leaked_path.exists(), "armed guard must remove temp file on drop");

        let kept_path = dir.path().join("published.png");
        fs::write(&kept_path, b"committed").unwrap();
        {
            let mut guard = TempFileGuard::new(kept_path.clone());
            guard.disarm();
        }
        assert!(kept_path.exists(), "disarmed guard must preserve committed file");
    }

    #[test]
    fn save_cropped_copy_writes_atomically_and_leaves_no_temp_files_on_failure_or_success() {
        let dir = tempdir().unwrap();
        let input_path = dir.path().join("source.png");
        image::RgbaImage::from_pixel(40, 40, image::Rgba([25, 50, 75, 255]))
            .save(&input_path)
            .unwrap();

        // Failing encode (unsupported output extension) must leave neither destination nor temp files.
        let bad_output = dir.path().join("cropped.unsupportedext");
        let err = save_cropped_copy_blocking(
            input_path.to_string_lossy().into_owned(),
            CropRect { x: 4, y: 4, width: 16, height: 16 },
            bad_output.to_string_lossy().into_owned(),
            None,
        )
        .unwrap_err();
        assert!(err.contains("Failed to save cropped copy"), "{err}");
        assert!(!bad_output.exists());
        assert_eq!(
            fs::read_dir(dir.path()).unwrap().count(),
            1,
            "failed cropped copy must not leak temp files"
        );

        // Successful encode leaves only source and final destination (zero temp files).
        let ok_output = dir.path().join("cropped.png");
        save_cropped_copy_blocking(
            input_path.to_string_lossy().into_owned(),
            CropRect { x: 4, y: 4, width: 16, height: 16 },
            ok_output.to_string_lossy().into_owned(),
            None,
        )
        .unwrap();
        assert_eq!(image::open(&ok_output).unwrap().dimensions(), (16, 16));
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn persist_temp_copy_respects_allow_existing_flag_and_cleans_temp_on_collision() {
        let dir = tempdir().unwrap();
        let output_path = dir.path().join("existing.png");
        fs::write(&output_path, b"original-bytes").unwrap();

        // When allow_existing is false, persist_temp_copy must refuse to overwrite and
        // drop/delete the staged temp file.
        let blocked_temp = dir.path().join("staged-blocked.png");
        fs::write(&blocked_temp, b"new-cropped-bytes").unwrap();
        let err = {
            let mut guard = TempFileGuard::new(blocked_temp.clone());
            persist_temp_copy(&mut guard, &output_path, false, "Failed to save cropped copy")
                .unwrap_err()
        };
        assert_eq!(err, OUTPUT_EXISTS_ERROR);
        assert_eq!(fs::read(&output_path).unwrap(), b"original-bytes");
        assert!(!blocked_temp.exists(), "collision error must remove staged temp file");

        // When allow_existing is false and destination does not exist, publish atomically.
        let fresh_output = dir.path().join("fresh.png");
        let fresh_temp = dir.path().join("staged-fresh.png");
        fs::write(&fresh_temp, b"fresh-cropped-bytes").unwrap();
        {
            let mut guard = TempFileGuard::new(fresh_temp.clone());
            persist_temp_copy(&mut guard, &fresh_output, false, "Failed to save cropped copy")
                .unwrap();
        }
        assert_eq!(fs::read(&fresh_output).unwrap(), b"fresh-cropped-bytes");
        assert!(!fresh_temp.exists());

        // When allow_existing is true, persist_temp_copy replaces the destination atomically.
        let replace_temp = dir.path().join("staged-replace.png");
        fs::write(&replace_temp, b"new-scaled-bytes").unwrap();
        {
            let mut guard = TempFileGuard::new(replace_temp.clone());
            persist_temp_copy(&mut guard, &output_path, true, "Failed to write scaled copy")
                .unwrap();
        }
        assert_eq!(fs::read(&output_path).unwrap(), b"new-scaled-bytes");
        assert!(!replace_temp.exists());
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }
}
