//! Session-scoped custom URI scheme protocol (`lightframe-media`) for serving
//! authorized original session images and LightFrame's own generated cache assets.
//!
//! Supported routes:
//! - `/session/<sessionId>/image/<imageId>` — resolves through `Authority` using
//!   the requesting webview's label under a scoped `operation` read lease.
//! - `/generated/<bucket>/<filename>` — serves only single-segment regular image
//!   files strictly inside LightFrame's canonical generated cache directories.

use crate::authority::{self, Authority};
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Component, Path, PathBuf};
use tauri::http::{header, Method, Request, Response, StatusCode};
use tauri::{Manager, Runtime, UriSchemeContext, UriSchemeResponder};

/// Maximum file size served over `lightframe-media` (256 MiB).
const MAX_MEDIA_PROTOCOL_BYTES: u64 = 256 * 1024 * 1024;

/// Restrictive sandbox CSP applied to all `image/svg+xml` responses so active SVG
/// content cannot execute scripts or fetch external resources even if navigated to directly.
const SVG_SANDBOX_CSP: &str = "default-src 'none'; style-src 'unsafe-inline'; sandbox";

const ALLOWED_GENERATED_BUCKETS: &[&str] =
    &["thumbnails", "previews", "tiles", "animation-frames", "temp-fallback"];

const ALLOWED_GENERATED_EXTENSIONS: &[&str] =
    &["jpg", "jpeg", "png", "webp", "svg", "gif", "bmp", "avif"];

#[derive(Debug, Clone, PartialEq, Eq)]
enum MediaRoute {
    SessionImage { session_id: String, image_id: String },
    Generated { bucket: String, file_name: String },
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum ProtocolError {
    BadRequest(&'static str),
    Forbidden(&'static str),
    NotFound(&'static str),
    MethodNotAllowed,
    PayloadTooLarge,
    RangeNotSatisfiable(u64),
    Internal(&'static str),
}

const ALLOWED_CORS_ORIGINS: &[&str] =
    &["http://tauri.localhost", "https://tauri.localhost", "tauri://localhost"];

#[cfg(debug_assertions)]
const ALLOWED_DEV_CORS_ORIGINS: &[&str] = &["http://localhost:1420", "http://127.0.0.1:1420"];

const SESSION_CACHE_CONTROL: &str = "private, no-store";
const GENERATED_CACHE_CONTROL: &str = "private, max-age=3600";

fn allowed_cors_origin(origin: Option<&str>) -> Option<&str> {
    let origin = origin?;
    if ALLOWED_CORS_ORIGINS.contains(&origin) {
        return Some(origin);
    }
    #[cfg(debug_assertions)]
    if ALLOWED_DEV_CORS_ORIGINS.contains(&origin) {
        return Some(origin);
    }
    None
}

fn attach_cors_headers(response: &mut Response<Vec<u8>>, origin: Option<&str>) {
    response.headers_mut().insert(header::VARY, tauri::http::HeaderValue::from_static("Origin"));
    if let Some(allowed) = allowed_cors_origin(origin) {
        if let Ok(origin_value) = tauri::http::HeaderValue::from_str(allowed) {
            response.headers_mut().insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, origin_value);
        }
    }
}

fn is_authorized_media_window(window_label: &str) -> bool {
    window_label == "main" || window_label == "secondary"
}

/// Derives a `/generated/<bucket>/<file_name>` relative media path (without leading slash)
/// for a generated cache file when it lives directly inside one of LightFrame's known
/// generated-asset bucket directories.
pub(crate) fn generated_media_path(asset_path: &Path) -> Option<String> {
    let file_name = asset_path.file_name()?.to_str()?;
    validate_generated_file_name(file_name).ok()?;
    let parent_name = asset_path.parent()?.file_name()?.to_str()?;
    let bucket = match parent_name {
        "thumbnails" => "thumbnails",
        "previews" => "previews",
        "tiles" => "tiles",
        "animation-frames" => "animation-frames",
        name if name == "lightframe-generated-assets"
            || name.starts_with("lightframe-generated-assets-test-") =>
        {
            "temp-fallback"
        }
        _ => return None,
    };
    Some(format!("generated/{bucket}/{file_name}"))
}

struct MediaRequest<'a> {
    window_label: &'a str,
    method: &'a Method,
    uri_path: &'a str,
    range_header: Option<&'a str>,
    origin: Option<&'a str>,
}

pub(crate) fn handle_media_protocol_request<R: Runtime>(
    ctx: UriSchemeContext<'_, R>,
    request: Request<Vec<u8>>,
    responder: UriSchemeResponder,
) {
    let app = ctx.app_handle().clone();
    let window_label = ctx.webview_label().to_owned();
    let method = request.method().clone();
    let uri_path = request.uri().path().to_owned();
    let range_header = request
        .headers()
        .get(header::RANGE)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);
    let origin = request
        .headers()
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
        .map(str::to_owned);

    tauri::async_runtime::spawn_blocking(move || {
        let req = MediaRequest {
            window_label: &window_label,
            method: &method,
            uri_path: &uri_path,
            range_header: range_header.as_deref(),
            origin: origin.as_deref(),
        };
        let response = serve_app_media_request(&app, &req);
        responder.respond(response);
    });
}

fn serve_app_media_request<R: Runtime>(
    app: &tauri::AppHandle<R>,
    req: &MediaRequest<'_>,
) -> Response<Vec<u8>> {
    let authority = app.state::<Authority>().inner();
    let app_cache_dir = app.path().app_cache_dir().ok();
    let temp_fallback_dir = crate::thumbnails::temp_generated_asset_root();

    build_media_response(authority, app_cache_dir.as_deref(), &temp_fallback_dir, req)
}

fn build_media_response(
    authority: &Authority,
    app_cache_dir: Option<&Path>,
    temp_fallback_dir: &Path,
    req: &MediaRequest<'_>,
) -> Response<Vec<u8>> {
    let mut response =
        match dispatch_media_request(authority, app_cache_dir, temp_fallback_dir, req) {
            Ok(response) => response,
            Err(error) => error_response(error),
        };
    attach_cors_headers(&mut response, req.origin);
    response
}

fn dispatch_media_request(
    authority: &Authority,
    app_cache_dir: Option<&Path>,
    temp_fallback_dir: &Path,
    req: &MediaRequest<'_>,
) -> Result<Response<Vec<u8>>, ProtocolError> {
    if req.method != Method::GET && req.method != Method::HEAD {
        return Err(ProtocolError::MethodNotAllowed);
    }
    if !is_authorized_media_window(req.window_label) {
        return Err(ProtocolError::Forbidden("Window not authorized"));
    }

    let head_only = req.method == Method::HEAD;
    match parse_media_route(req.uri_path)? {
        MediaRoute::SessionImage { session_id, image_id } => serve_session_image(
            authority,
            req.window_label,
            &session_id,
            &image_id,
            head_only,
            req.range_header,
        ),
        MediaRoute::Generated { bucket, file_name } => {
            let bucket_root =
                resolve_generated_bucket_root(app_cache_dir, temp_fallback_dir, &bucket)?;
            let target = resolve_generated_file(&bucket_root, &file_name)?;
            read_and_build_file_response(
                &target,
                head_only,
                req.range_header,
                GENERATED_CACHE_CONTROL,
            )
        }
    }
}

fn serve_session_image(
    authority: &Authority,
    window_label: &str,
    session_id: &str,
    image_id: &str,
    head_only: bool,
    range_header: Option<&str>,
) -> Result<Response<Vec<u8>>, ProtocolError> {
    let mut inner_result: Option<Result<Response<Vec<u8>>, ProtocolError>> = None;
    let authority_result =
        authority.with_authorized_image(window_label, session_id, image_id, |path| {
            inner_result = Some(read_and_build_file_response(
                path,
                head_only,
                range_header,
                SESSION_CACHE_CONTROL,
            ));
            Ok(())
        });

    if let Err(err) = authority_result {
        return Err(map_authority_error(&err));
    }

    inner_result.unwrap_or(Err(ProtocolError::Internal("Media read did not execute")))
}

fn map_authority_error(err: &str) -> ProtocolError {
    match err {
        "AUTHORITY_PATH_UNAVAILABLE" => ProtocolError::NotFound("Image not found"),
        _ => ProtocolError::Forbidden("Access denied"),
    }
}

fn resolve_generated_bucket_root(
    app_cache_dir: Option<&Path>,
    temp_fallback_dir: &Path,
    bucket: &str,
) -> Result<PathBuf, ProtocolError> {
    match bucket {
        "thumbnails" | "previews" | "tiles" | "animation-frames" => {
            let cache_dir =
                app_cache_dir.ok_or(ProtocolError::NotFound("Generated cache unavailable"))?;
            Ok(cache_dir.join(bucket))
        }
        "temp-fallback" => Ok(temp_fallback_dir.to_path_buf()),
        _ => Err(ProtocolError::Forbidden("Unknown generated cache bucket")),
    }
}

fn resolve_generated_file(bucket_root: &Path, file_name: &str) -> Result<PathBuf, ProtocolError> {
    validate_generated_file_name(file_name)?;
    if !is_allowed_generated_extension(Path::new(file_name)) {
        return Err(ProtocolError::Forbidden("Unsupported generated media type"));
    }

    let root_meta = fs::symlink_metadata(bucket_root).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            ProtocolError::NotFound("Generated cache bucket not found")
        } else {
            ProtocolError::Forbidden("Generated cache bucket unavailable")
        }
    })?;
    if !authority::ordinary_entry(&root_meta) || !root_meta.is_dir() {
        return Err(ProtocolError::Forbidden("Generated cache bucket rejected"));
    }

    let canonical_root = dunce::canonicalize(bucket_root)
        .map_err(|_| ProtocolError::NotFound("Generated cache bucket unavailable"))?;
    let candidate = canonical_root.join(file_name);

    let file_meta = fs::symlink_metadata(&candidate).map_err(|err| {
        if err.kind() == std::io::ErrorKind::NotFound {
            ProtocolError::NotFound("Generated asset not found")
        } else {
            ProtocolError::Forbidden("Generated asset unavailable")
        }
    })?;
    if !authority::ordinary_entry(&file_meta) || !file_meta.is_file() {
        return Err(ProtocolError::Forbidden("Generated asset must be a regular file"));
    }

    let canonical_target = dunce::canonicalize(&candidate)
        .map_err(|_| ProtocolError::NotFound("Generated asset unavailable"))?;
    if !authority::contained(&canonical_root, &canonical_target)
        || !canonical_target.parent().is_some_and(|parent| {
            authority::path_key(parent) == authority::path_key(&canonical_root)
        })
        || !canonical_target.is_file()
    {
        return Err(ProtocolError::Forbidden("Generated asset escapes cache bucket"));
    }

    Ok(canonical_target)
}

fn read_and_build_file_response(
    path: &Path,
    head_only: bool,
    range_header: Option<&str>,
    cache_control: &str,
) -> Result<Response<Vec<u8>>, ProtocolError> {
    read_and_build_file_response_with_limit(
        path,
        head_only,
        range_header,
        cache_control,
        MAX_MEDIA_PROTOCOL_BYTES,
    )
}

fn read_and_build_file_response_with_limit(
    path: &Path,
    head_only: bool,
    range_header: Option<&str>,
    cache_control: &str,
    max_bytes: u64,
) -> Result<Response<Vec<u8>>, ProtocolError> {
    let mut file = fs::File::open(path).map_err(|err| match err.kind() {
        std::io::ErrorKind::NotFound => ProtocolError::NotFound("Media file not found"),
        std::io::ErrorKind::PermissionDenied => ProtocolError::Forbidden("Media file unreadable"),
        _ => ProtocolError::Internal("Failed to open media file"),
    })?;

    let metadata = file.metadata().map_err(|_| ProtocolError::Internal("Failed to stat media"))?;
    if !metadata.is_file() {
        return Err(ProtocolError::Forbidden("Media target is not a file"));
    }

    let total_len = metadata.len();
    if total_len > max_bytes {
        return Err(ProtocolError::PayloadTooLarge);
    }

    let mime = content_type_for_path(path);

    if let Some(raw_range) = range_header {
        let (start, end) = parse_byte_range(raw_range, total_len)?;
        let requested_len = end - start + 1;
        let (body, content_length, content_range) = if head_only {
            (Vec::new(), requested_len, format!("bytes {start}-{end}/{total_len}"))
        } else {
            file.seek(SeekFrom::Start(start))
                .map_err(|_| ProtocolError::Internal("Failed to seek media file"))?;
            let mut buf = Vec::with_capacity(requested_len as usize);
            file.take(requested_len)
                .read_to_end(&mut buf)
                .map_err(|_| ProtocolError::Internal("Failed to read media range"))?;
            let actual_len = buf.len() as u64;
            if actual_len == 0 {
                return Err(ProtocolError::RangeNotSatisfiable(total_len));
            }
            let actual_end = start + actual_len - 1;
            let effective_total =
                if actual_len < requested_len { start + actual_len } else { total_len };
            (buf, actual_len, format!("bytes {start}-{actual_end}/{effective_total}"))
        };

        let mut builder = Response::builder()
            .status(StatusCode::PARTIAL_CONTENT)
            .header(header::CONTENT_TYPE, mime)
            .header(header::CONTENT_LENGTH, content_length.to_string())
            .header(header::CONTENT_RANGE, content_range)
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CACHE_CONTROL, cache_control)
            .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
        if mime == "image/svg+xml" {
            builder = builder.header(header::CONTENT_SECURITY_POLICY, SVG_SANDBOX_CSP);
        }
        return builder
            .body(body)
            .map_err(|_| ProtocolError::Internal("Failed to build partial media response"));
    }

    let (body, content_length) = if head_only {
        (Vec::new(), total_len)
    } else {
        let mut buf = Vec::with_capacity(total_len.min(max_bytes) as usize);
        file.take(max_bytes.saturating_add(1))
            .read_to_end(&mut buf)
            .map_err(|_| ProtocolError::Internal("Failed to read media file"))?;
        if buf.len() as u64 > max_bytes {
            return Err(ProtocolError::PayloadTooLarge);
        }
        let actual_len = buf.len() as u64;
        (buf, actual_len)
    };

    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime)
        .header(header::CONTENT_LENGTH, content_length.to_string())
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CACHE_CONTROL, cache_control)
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    if mime == "image/svg+xml" {
        builder = builder.header(header::CONTENT_SECURITY_POLICY, SVG_SANDBOX_CSP);
    }
    builder.body(body).map_err(|_| ProtocolError::Internal("Failed to build media response"))
}

fn error_response(error: ProtocolError) -> Response<Vec<u8>> {
    let (status, message, extra_header) = match error {
        ProtocolError::BadRequest(msg) => (StatusCode::BAD_REQUEST, msg, None),
        ProtocolError::Forbidden(msg) => (StatusCode::FORBIDDEN, msg, None),
        ProtocolError::NotFound(msg) => (StatusCode::NOT_FOUND, msg, None),
        ProtocolError::MethodNotAllowed => (
            StatusCode::METHOD_NOT_ALLOWED,
            "Method not allowed",
            Some((header::ALLOW, "GET, HEAD".to_string())),
        ),
        ProtocolError::PayloadTooLarge => {
            (StatusCode::PAYLOAD_TOO_LARGE, "Media file exceeds protocol size limit", None)
        }
        ProtocolError::RangeNotSatisfiable(total) => (
            StatusCode::RANGE_NOT_SATISFIABLE,
            "Range not satisfiable",
            Some((header::CONTENT_RANGE, format!("bytes */{total}"))),
        ),
        ProtocolError::Internal(msg) => (StatusCode::INTERNAL_SERVER_ERROR, msg, None),
    };

    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "text/plain; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-store")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    if let Some((name, value)) = extra_header {
        builder = builder.header(name, value);
    }
    builder.body(message.as_bytes().to_vec()).unwrap_or_else(|_| Response::new(Vec::new()))
}

fn parse_media_route(raw_path: &str) -> Result<MediaRoute, ProtocolError> {
    let trimmed = raw_path.strip_prefix('/').unwrap_or(raw_path);
    if trimmed.is_empty() || trimmed.contains(['\\', '\0']) {
        return Err(ProtocolError::BadRequest("Invalid media route"));
    }

    let raw_segments: Vec<&str> = trimmed.split('/').collect();
    let mut segments = Vec::with_capacity(raw_segments.len());
    for raw in raw_segments {
        let decoded = percent_decode_segment(raw)?;
        if decoded.is_empty() || decoded == "." || decoded == ".." {
            return Err(ProtocolError::BadRequest("Invalid path segment"));
        }
        segments.push(decoded);
    }

    match segments.as_slice() {
        [kind, session_id, item, image_id] if kind == "session" && item == "image" => {
            validate_opaque_id(session_id)?;
            validate_opaque_id(image_id)?;
            Ok(MediaRoute::SessionImage {
                session_id: session_id.clone(),
                image_id: image_id.clone(),
            })
        }
        [kind, bucket, file_name] if kind == "generated" => {
            if !ALLOWED_GENERATED_BUCKETS.contains(&bucket.as_str()) {
                return Err(ProtocolError::Forbidden("Unknown generated cache bucket"));
            }
            validate_generated_file_name(file_name)?;
            Ok(MediaRoute::Generated { bucket: bucket.clone(), file_name: file_name.clone() })
        }
        _ => Err(ProtocolError::BadRequest("Unsupported media route")),
    }
}

fn percent_decode_segment(segment: &str) -> Result<String, ProtocolError> {
    if segment.is_empty() {
        return Err(ProtocolError::BadRequest("Empty path segment"));
    }
    let bytes = segment.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            if i + 2 >= bytes.len() {
                return Err(ProtocolError::BadRequest("Malformed percent encoding"));
            }
            let hi = hex_nibble(bytes[i + 1])
                .ok_or(ProtocolError::BadRequest("Invalid percent encoding"))?;
            let lo = hex_nibble(bytes[i + 2])
                .ok_or(ProtocolError::BadRequest("Invalid percent encoding"))?;
            let byte = (hi << 4) | lo;
            if byte == 0 || byte == b'/' || byte == b'\\' {
                return Err(ProtocolError::BadRequest("Disallowed encoded byte in segment"));
            }
            out.push(byte);
            i += 3;
        } else {
            if bytes[i] == 0 || bytes[i] == b'/' || bytes[i] == b'\\' {
                return Err(ProtocolError::BadRequest("Disallowed character in segment"));
            }
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).map_err(|_| ProtocolError::BadRequest("Invalid UTF-8 in segment"))
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn validate_opaque_id(value: &str) -> Result<(), ProtocolError> {
    if value.is_empty()
        || value.len() > 128
        || !value.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(ProtocolError::BadRequest("Invalid media identifier"));
    }
    Ok(())
}

fn validate_generated_file_name(name: &str) -> Result<(), ProtocolError> {
    if name.is_empty()
        || name.len() > 255
        || name.contains(['/', '\\', ':', '\0'])
        || name.ends_with(['.', ' '])
        || Path::new(name).components().count() != 1
        || !matches!(Path::new(name).components().next(), Some(Component::Normal(_)))
    {
        return Err(ProtocolError::BadRequest("Invalid generated filename"));
    }

    let base = name.split('.').next().unwrap_or_default().to_ascii_uppercase();
    if matches!(base.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (base.len() == 4
            && (base.starts_with("COM") || base.starts_with("LPT"))
            && base.ends_with(['1', '2', '3', '4', '5', '6', '7', '8', '9']))
    {
        return Err(ProtocolError::BadRequest("Reserved generated filename"));
    }

    Ok(())
}

fn is_allowed_generated_extension(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.to_ascii_lowercase())
        .is_some_and(|ext| ALLOWED_GENERATED_EXTENSIONS.contains(&ext.as_str()))
}

fn content_type_for_path(path: &Path) -> &'static str {
    let ext = path.extension().and_then(|ext| ext.to_str()).map(|ext| ext.to_ascii_lowercase());
    match ext.as_deref() {
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("png") => "image/png",
        Some("webp") => "image/webp",
        Some("gif") => "image/gif",
        Some("bmp") => "image/bmp",
        Some("svg") => "image/svg+xml",
        Some("avif") => "image/avif",
        Some("jxl") => "image/jxl",
        Some("tif" | "tiff") => "image/tiff",
        Some("heic") => "image/heic",
        Some("heif") => "image/heif",
        _ => "application/octet-stream",
    }
}

/// Parses a single HTTP `Range: bytes=...` header value against `total_len`.
fn parse_byte_range(header_value: &str, total_len: u64) -> Result<(u64, u64), ProtocolError> {
    if total_len == 0 {
        return Err(ProtocolError::RangeNotSatisfiable(0));
    }
    let spec = header_value
        .trim()
        .strip_prefix("bytes=")
        .ok_or(ProtocolError::RangeNotSatisfiable(total_len))?;
    if spec.contains(',') {
        return Err(ProtocolError::RangeNotSatisfiable(total_len));
    }
    let (start_str, end_str) =
        spec.split_once('-').ok_or(ProtocolError::RangeNotSatisfiable(total_len))?;

    if start_str.is_empty() {
        let suffix: u64 =
            end_str.parse().map_err(|_| ProtocolError::RangeNotSatisfiable(total_len))?;
        if suffix == 0 {
            return Err(ProtocolError::RangeNotSatisfiable(total_len));
        }
        let start = total_len.saturating_sub(suffix);
        return Ok((start, total_len - 1));
    }

    let start: u64 =
        start_str.parse().map_err(|_| ProtocolError::RangeNotSatisfiable(total_len))?;
    if start >= total_len {
        return Err(ProtocolError::RangeNotSatisfiable(total_len));
    }

    let end = if end_str.is_empty() {
        total_len - 1
    } else {
        let parsed_end: u64 =
            end_str.parse().map_err(|_| ProtocolError::RangeNotSatisfiable(total_len))?;
        if parsed_end < start {
            return Err(ProtocolError::RangeNotSatisfiable(total_len));
        }
        parsed_end.min(total_len - 1)
    };

    Ok((start, end))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    fn get(
        authority: &Authority,
        app_cache_dir: Option<&Path>,
        temp_fallback_dir: &Path,
        req: MediaRequest<'_>,
    ) -> Response<Vec<u8>> {
        build_media_response(authority, app_cache_dir, temp_fallback_dir, &req)
    }

    #[test]
    fn serves_authorized_session_image_for_main_and_secondary_windows() {
        let dir = tempdir().unwrap();
        let img_path = dir.path().join("photo.jpg");
        let payload = b"\xff\xd8\xff\xe0test-jpeg-bytes".to_vec();
        fs::write(&img_path, &payload).unwrap();

        let authority = Authority::default();
        let snapshot = authority.open("main", dir.path(), true).unwrap();
        let image_id = &snapshot.images[0].image_id;
        let uri_path = format!("/session/{}/image/{}", snapshot.session_id, image_id);

        for window in ["main", "secondary"] {
            let response = get(
                &authority,
                None,
                dir.path(),
                MediaRequest {
                    window_label: window,
                    method: &Method::GET,
                    uri_path: &uri_path,
                    range_header: None,
                    origin: None,
                },
            );
            assert_eq!(response.status(), StatusCode::OK);
            assert_eq!(response.headers().get(header::CONTENT_TYPE).unwrap(), "image/jpeg");
            assert_eq!(response.headers().get(header::X_CONTENT_TYPE_OPTIONS).unwrap(), "nosniff");
            assert_eq!(response.headers().get(header::CACHE_CONTROL).unwrap(), "private, no-store");
            assert_eq!(response.body(), &payload);
        }

        // HEAD returns headers and empty body.
        let head = get(
            &authority,
            None,
            dir.path(),
            MediaRequest {
                window_label: "main",
                method: &Method::HEAD,
                uri_path: &uri_path,
                range_header: None,
                origin: None,
            },
        );
        assert_eq!(head.status(), StatusCode::OK);
        assert_eq!(head.headers().get(header::CONTENT_LENGTH).unwrap(), &payload.len().to_string());
        assert!(head.body().is_empty());
    }

    #[test]
    fn supports_http_range_requests_and_rejects_unsatisfiable_ranges() {
        let dir = tempdir().unwrap();
        let img_path = dir.path().join("sample.png");
        let payload = b"0123456789abcdef".to_vec();
        fs::write(&img_path, &payload).unwrap();

        let authority = Authority::default();
        let snapshot = authority.open("main", dir.path(), true).unwrap();
        let uri_path =
            format!("/session/{}/image/{}", snapshot.session_id, snapshot.images[0].image_id);

        let partial = get(
            &authority,
            None,
            dir.path(),
            MediaRequest {
                window_label: "main",
                method: &Method::GET,
                uri_path: &uri_path,
                range_header: Some("bytes=4-9"),
                origin: None,
            },
        );
        assert_eq!(partial.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(partial.headers().get(header::CONTENT_TYPE).unwrap(), "image/png");
        assert_eq!(partial.headers().get(header::CONTENT_RANGE).unwrap(), "bytes 4-9/16");
        assert_eq!(partial.body(), b"456789");

        let suffix = get(
            &authority,
            None,
            dir.path(),
            MediaRequest {
                window_label: "main",
                method: &Method::GET,
                uri_path: &uri_path,
                range_header: Some("bytes=-4"),
                origin: None,
            },
        );
        assert_eq!(suffix.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(suffix.headers().get(header::CONTENT_RANGE).unwrap(), "bytes 12-15/16");
        assert_eq!(suffix.body(), b"cdef");

        let invalid = get(
            &authority,
            None,
            dir.path(),
            MediaRequest {
                window_label: "main",
                method: &Method::GET,
                uri_path: &uri_path,
                range_header: Some("bytes=99-120"),
                origin: None,
            },
        );
        assert_eq!(invalid.status(), StatusCode::RANGE_NOT_SATISFIABLE);
        assert_eq!(invalid.headers().get(header::CONTENT_RANGE).unwrap(), "bytes */16");
    }

    #[test]
    fn rejects_unauthorized_window_expired_session_unknown_image_and_raw_paths() {
        let dir = tempdir().unwrap();
        let img_path = dir.path().join("photo.webp");
        fs::write(&img_path, b"RIFF....WEBP").unwrap();

        let authority = Authority::default();
        let snapshot = authority.open("main", dir.path(), true).unwrap();
        let valid_uri =
            format!("/session/{}/image/{}", snapshot.session_id, snapshot.images[0].image_id);

        // Unauthorized window label.
        let denied_win = get(
            &authority,
            None,
            dir.path(),
            MediaRequest {
                window_label: "untrusted-popup",
                method: &Method::GET,
                uri_path: &valid_uri,
                range_header: None,
                origin: None,
            },
        );
        assert_eq!(denied_win.status(), StatusCode::FORBIDDEN);

        // Unknown image ID.
        let unknown_uri = format!("/session/{}/image/unknown-id", snapshot.session_id);
        let unknown_img = get(
            &authority,
            None,
            dir.path(),
            MediaRequest {
                window_label: "main",
                method: &Method::GET,
                uri_path: &unknown_uri,
                range_header: None,
                origin: None,
            },
        );
        assert_eq!(unknown_img.status(), StatusCode::FORBIDDEN);

        // Arbitrary filesystem path or traversal routes are rejected.
        for bad_uri in [
            "/C:/Windows/System32/drivers/etc/hosts",
            "/session/../etc/passwd",
            "/session/abc/image/..%2Fsecret.jpg",
            "/generated/thumbnails/../../secret.jpg",
            "/generated/thumbnails/sub%2Ffile.jpg",
            "/generated/thumbnails/file.jpg:ads",
            "/generated/unknown-bucket/file.jpg",
        ] {
            let res = get(
                &authority,
                Some(dir.path()),
                dir.path(),
                MediaRequest {
                    window_label: "main",
                    method: &Method::GET,
                    uri_path: bad_uri,
                    range_header: None,
                    origin: None,
                },
            );
            assert!(
                res.status() == StatusCode::BAD_REQUEST || res.status() == StatusCode::FORBIDDEN,
                "expected 400/403 for {bad_uri}, got {}",
                res.status()
            );
        }

        // Revoked/closed session is rejected.
        authority.close("main", &snapshot.session_id).unwrap();
        let expired = get(
            &authority,
            None,
            dir.path(),
            MediaRequest {
                window_label: "main",
                method: &Method::GET,
                uri_path: &valid_uri,
                range_header: None,
                origin: None,
            },
        );
        assert_eq!(expired.status(), StatusCode::FORBIDDEN);
    }

    #[test]
    fn serves_generated_assets_strictly_within_allowed_buckets_and_temp_fallback() {
        let dir = tempdir().unwrap();
        let app_cache = dir.path().join("cache");
        let temp_fallback = dir.path().join("temp-fallback");
        fs::create_dir_all(app_cache.join("thumbnails")).unwrap();
        fs::create_dir_all(app_cache.join("previews")).unwrap();
        fs::create_dir_all(app_cache.join("tiles")).unwrap();
        fs::create_dir_all(app_cache.join("animation-frames")).unwrap();
        fs::create_dir_all(&temp_fallback).unwrap();

        fs::write(app_cache.join("thumbnails").join("abc.svg"), b"<svg/>").unwrap();
        fs::write(app_cache.join("previews").join("def.jpg"), b"jpeg").unwrap();
        fs::write(app_cache.join("tiles").join("ghi.png"), b"png").unwrap();
        fs::write(app_cache.join("animation-frames").join("jkl.png"), b"frame").unwrap();
        fs::write(temp_fallback.join("fallback.jpg"), b"temp-jpg").unwrap();
        // Non-image file in cache bucket must be refused.
        fs::write(app_cache.join("thumbnails").join("secret.txt"), b"nope").unwrap();

        let authority = Authority::default();

        let svg_res = get(
            &authority,
            Some(&app_cache),
            &temp_fallback,
            MediaRequest {
                window_label: "main",
                method: &Method::GET,
                uri_path: "/generated/thumbnails/abc.svg",
                range_header: None,
                origin: None,
            },
        );
        assert_eq!(svg_res.status(), StatusCode::OK);
        assert_eq!(svg_res.headers().get(header::CONTENT_TYPE).unwrap(), "image/svg+xml");
        assert_eq!(
            svg_res.headers().get(header::CONTENT_SECURITY_POLICY).unwrap(),
            SVG_SANDBOX_CSP
        );
        assert_eq!(svg_res.headers().get(header::CACHE_CONTROL).unwrap(), "private, max-age=3600");
        assert_eq!(svg_res.body(), b"<svg/>");

        let temp_res = get(
            &authority,
            Some(&app_cache),
            &temp_fallback,
            MediaRequest {
                window_label: "secondary",
                method: &Method::GET,
                uri_path: "/generated/temp-fallback/fallback.jpg",
                range_header: None,
                origin: None,
            },
        );
        assert_eq!(temp_res.status(), StatusCode::OK);
        assert_eq!(temp_res.headers().get(header::CONTENT_TYPE).unwrap(), "image/jpeg");
        assert_eq!(temp_res.headers().get(header::CACHE_CONTROL).unwrap(), "private, max-age=3600");
        assert_eq!(temp_res.body(), b"temp-jpg");

        let txt_res = get(
            &authority,
            Some(&app_cache),
            &temp_fallback,
            MediaRequest {
                window_label: "main",
                method: &Method::GET,
                uri_path: "/generated/thumbnails/secret.txt",
                range_header: None,
                origin: None,
            },
        );
        assert_eq!(txt_res.status(), StatusCode::FORBIDDEN);

        let missing_res = get(
            &authority,
            Some(&app_cache),
            &temp_fallback,
            MediaRequest {
                window_label: "main",
                method: &Method::GET,
                uri_path: "/generated/previews/does-not-exist.jpg",
                range_header: None,
                origin: None,
            },
        );
        assert_eq!(missing_res.status(), StatusCode::NOT_FOUND);
    }

    #[test]
    fn session_svg_responses_include_sandbox_csp_for_full_and_range_requests() {
        let dir = tempdir().unwrap();
        let svg_path = dir.path().join("vector.svg");
        let payload = b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>".to_vec();
        fs::write(&svg_path, &payload).unwrap();

        let authority = Authority::default();
        let snapshot = authority.open("main", dir.path(), true).unwrap();
        let uri_path =
            format!("/session/{}/image/{}", snapshot.session_id, snapshot.images[0].image_id);

        let full = get(
            &authority,
            None,
            dir.path(),
            MediaRequest {
                window_label: "main",
                method: &Method::GET,
                uri_path: &uri_path,
                range_header: None,
                origin: None,
            },
        );
        assert_eq!(full.status(), StatusCode::OK);
        assert_eq!(full.headers().get(header::CONTENT_TYPE).unwrap(), "image/svg+xml");
        assert_eq!(full.headers().get(header::CONTENT_SECURITY_POLICY).unwrap(), SVG_SANDBOX_CSP);
        assert_eq!(
            full.headers().get(header::CONTENT_LENGTH).unwrap(),
            &full.body().len().to_string()
        );

        let partial = get(
            &authority,
            None,
            dir.path(),
            MediaRequest {
                window_label: "main",
                method: &Method::GET,
                uri_path: &uri_path,
                range_header: Some("bytes=0-3"),
                origin: None,
            },
        );
        assert_eq!(partial.status(), StatusCode::PARTIAL_CONTENT);
        assert_eq!(
            partial.headers().get(header::CONTENT_SECURITY_POLICY).unwrap(),
            SVG_SANDBOX_CSP
        );
        assert_eq!(partial.body(), b"<svg");
        assert_eq!(partial.headers().get(header::CONTENT_LENGTH).unwrap(), "4");
    }

    #[test]
    fn enforces_payload_size_limit_and_matches_content_length_to_body() {
        let dir = tempdir().unwrap();
        let img_path = dir.path().join("bounded.png");
        fs::write(&img_path, b"0123456789").unwrap();

        let ok = read_and_build_file_response_with_limit(
            &img_path,
            false,
            None,
            GENERATED_CACHE_CONTROL,
            10,
        )
        .unwrap();
        assert_eq!(ok.status(), StatusCode::OK);
        assert_eq!(ok.body().len(), 10);
        assert_eq!(ok.headers().get(header::CONTENT_LENGTH).unwrap(), "10");

        let too_large = read_and_build_file_response_with_limit(
            &img_path,
            false,
            None,
            GENERATED_CACHE_CONTROL,
            9,
        );
        assert_eq!(too_large.unwrap_err(), ProtocolError::PayloadTooLarge);
        let mapped = error_response(ProtocolError::PayloadTooLarge);
        assert_eq!(mapped.status(), StatusCode::PAYLOAD_TOO_LARGE);
    }

    #[test]
    fn cors_headers_allow_only_app_origins_across_200_206_and_error_responses() {
        let dir = tempdir().unwrap();
        let img_path = dir.path().join("photo.jpg");
        fs::write(&img_path, b"0123456789abcdef").unwrap();

        let authority = Authority::default();
        let snapshot = authority.open("main", dir.path(), true).unwrap();
        let uri_path =
            format!("/session/{}/image/{}", snapshot.session_id, snapshot.images[0].image_id);

        for allowed_origin in
            ["http://tauri.localhost", "https://tauri.localhost", "tauri://localhost"]
        {
            let ok_res = get(
                &authority,
                None,
                dir.path(),
                MediaRequest {
                    window_label: "main",
                    method: &Method::GET,
                    uri_path: &uri_path,
                    range_header: None,
                    origin: Some(allowed_origin),
                },
            );
            assert_eq!(ok_res.status(), StatusCode::OK);
            assert_eq!(
                ok_res.headers().get(header::ACCESS_CONTROL_ALLOW_ORIGIN).unwrap(),
                allowed_origin
            );
            assert_eq!(ok_res.headers().get(header::VARY).unwrap(), "Origin");

            let partial_res = get(
                &authority,
                None,
                dir.path(),
                MediaRequest {
                    window_label: "main",
                    method: &Method::GET,
                    uri_path: &uri_path,
                    range_header: Some("bytes=0-3"),
                    origin: Some(allowed_origin),
                },
            );
            assert_eq!(partial_res.status(), StatusCode::PARTIAL_CONTENT);
            assert_eq!(
                partial_res.headers().get(header::ACCESS_CONTROL_ALLOW_ORIGIN).unwrap(),
                allowed_origin
            );
            assert_eq!(partial_res.headers().get(header::VARY).unwrap(), "Origin");

            let err_res = get(
                &authority,
                None,
                dir.path(),
                MediaRequest {
                    window_label: "main",
                    method: &Method::GET,
                    uri_path: "/session/missing/image/missing",
                    range_header: None,
                    origin: Some(allowed_origin),
                },
            );
            assert_eq!(err_res.status(), StatusCode::FORBIDDEN);
            assert_eq!(
                err_res.headers().get(header::ACCESS_CONTROL_ALLOW_ORIGIN).unwrap(),
                allowed_origin
            );
            assert_eq!(err_res.headers().get(header::VARY).unwrap(), "Origin");
        }

        for disallowed_origin in [None, Some("https://evil.example"), Some("null"), Some("*")] {
            let ok_res = get(
                &authority,
                None,
                dir.path(),
                MediaRequest {
                    window_label: "main",
                    method: &Method::GET,
                    uri_path: &uri_path,
                    range_header: None,
                    origin: disallowed_origin,
                },
            );
            assert_eq!(ok_res.status(), StatusCode::OK);
            assert!(ok_res.headers().get(header::ACCESS_CONTROL_ALLOW_ORIGIN).is_none());
            assert_eq!(ok_res.headers().get(header::VARY).unwrap(), "Origin");

            let partial_res = get(
                &authority,
                None,
                dir.path(),
                MediaRequest {
                    window_label: "main",
                    method: &Method::GET,
                    uri_path: &uri_path,
                    range_header: Some("bytes=0-3"),
                    origin: disallowed_origin,
                },
            );
            assert_eq!(partial_res.status(), StatusCode::PARTIAL_CONTENT);
            assert!(partial_res.headers().get(header::ACCESS_CONTROL_ALLOW_ORIGIN).is_none());
            assert_eq!(partial_res.headers().get(header::VARY).unwrap(), "Origin");

            let err_res = get(
                &authority,
                None,
                dir.path(),
                MediaRequest {
                    window_label: "main",
                    method: &Method::GET,
                    uri_path: "/session/missing/image/missing",
                    range_header: None,
                    origin: disallowed_origin,
                },
            );
            assert_eq!(err_res.status(), StatusCode::FORBIDDEN);
            assert!(err_res.headers().get(header::ACCESS_CONTROL_ALLOW_ORIGIN).is_none());
            assert_eq!(err_res.headers().get(header::VARY).unwrap(), "Origin");
        }
    }

    #[test]
    fn generated_media_path_maps_known_buckets_and_rejects_unknown_parents() {
        assert_eq!(
            generated_media_path(Path::new("C:/cache/thumbnails/abc.jpg")).as_deref(),
            Some("generated/thumbnails/abc.jpg")
        );
        assert_eq!(
            generated_media_path(Path::new("C:/cache/previews/abc.jpg")).as_deref(),
            Some("generated/previews/abc.jpg")
        );
        assert_eq!(
            generated_media_path(Path::new("C:/cache/tiles/abc.png")).as_deref(),
            Some("generated/tiles/abc.png")
        );
        assert_eq!(
            generated_media_path(Path::new("C:/cache/animation-frames/abc.png")).as_deref(),
            Some("generated/animation-frames/abc.png")
        );
        assert_eq!(
            generated_media_path(Path::new("C:/Temp/lightframe-generated-assets/abc.jpg"))
                .as_deref(),
            Some("generated/temp-fallback/abc.jpg")
        );
        assert_eq!(generated_media_path(Path::new("C:/Users/Alice/Pictures/cat.jpg")), None);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlinked_file_inside_generated_bucket() {
        let dir = tempdir().unwrap();
        let app_cache = dir.path().join("cache");
        let thumbs = app_cache.join("thumbnails");
        fs::create_dir_all(&thumbs).unwrap();
        let outside = dir.path().join("outside.jpg");
        fs::write(&outside, b"secret").unwrap();
        std::os::unix::fs::symlink(&outside, thumbs.join("escape.jpg")).unwrap();

        let authority = Authority::default();
        let res = get(
            &authority,
            Some(&app_cache),
            dir.path(),
            MediaRequest {
                window_label: "main",
                method: &Method::GET,
                uri_path: "/generated/thumbnails/escape.jpg",
                range_header: None,
                origin: None,
            },
        );
        assert_eq!(res.status(), StatusCode::FORBIDDEN);
    }
}
