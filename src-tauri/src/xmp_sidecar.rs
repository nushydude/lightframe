use crate::atomic_file::write_text_file_atomically;
use crate::authority::contained;
use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock, Weak};

const MAX_XMP_SIDECAR_BYTES: u64 = 2 * 1024 * 1024;
const XMP_NAMESPACE: &str = "http://ns.adobe.com/xap/1.0/";

static XMP_PATH_LOCKS: OnceLock<Mutex<HashMap<PathBuf, Weak<Mutex<()>>>>> = OnceLock::new();

#[cfg(windows)]
const IO_REPARSE_TAG_CLOUD: u32 = 0x9000_001A;
#[cfg(windows)]
const IO_REPARSE_TAG_CLOUD_MASK: u32 = 0x0000_F000;
#[cfg(windows)]
const IO_REPARSE_TAG_ONEDRIVE: u32 = 0x8000_0021;

#[cfg(windows)]
fn is_allowed_cloud_reparse_tag(tag: u32) -> bool {
    // Allow OneDrive / Windows Cloud Files placeholders (`IO_REPARSE_TAG_CLOUD*` and
    // `IO_REPARSE_TAG_ONEDRIVE`). Strictly reject symlinks (`0xA000000C`), directory junctions /
    // mount points (`0xA0000003`), and all unknown/non-cloud reparse tags (fail closed).
    (tag & !IO_REPARSE_TAG_CLOUD_MASK) == IO_REPARSE_TAG_CLOUD || tag == IO_REPARSE_TAG_ONEDRIVE
}

#[cfg(any(windows, test))]
fn is_verbatim_drive_root_wide(wide: &[u16]) -> bool {
    wide.len() == 7
        && wide[0] == b'\\' as u16
        && wide[1] == b'\\' as u16
        && wide[2] == b'?' as u16
        && wide[3] == b'\\' as u16
        && wide[4] <= 0x7f
        && (wide[4] as u8).is_ascii_alphabetic()
        && wide[5] == b':' as u16
        && wide[6] == b'\\' as u16
}

#[cfg(any(windows, test))]
fn trim_trailing_backslashes_for_find_first(wide: &mut Vec<u16>) {
    // `FindFirstFileW` fails when a directory path has a trailing backslash,
    // except for drive roots (`C:\` or `\\?\C:\`).
    while wide.len() > 3
        && !is_verbatim_drive_root_wide(wide)
        && wide.last() == Some(&(b'\\' as u16))
    {
        wide.pop();
    }
}

#[cfg(windows)]
fn reparse_tag_for_path(path: &Path) -> Option<u32> {
    use std::os::windows::ffi::OsStrExt;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::INVALID_HANDLE_VALUE;
    use windows::Win32::Storage::FileSystem::{
        FindClose, FindFirstFileW, FILE_ATTRIBUTE_REPARSE_POINT, WIN32_FIND_DATAW,
    };

    let absolute = std::path::absolute(path).ok()?;
    let mut wide: Vec<u16> = absolute.as_os_str().encode_wide().collect();
    trim_trailing_backslashes_for_find_first(&mut wide);
    let verbatim_prefix = [b'\\' as u16, b'\\' as u16, b'?' as u16, b'\\' as u16];
    let device_prefix = [b'\\' as u16, b'\\' as u16, b'.' as u16, b'\\' as u16];
    let unc_prefix = [b'\\' as u16, b'\\' as u16];
    let mut encoded = if wide.starts_with(&verbatim_prefix) || wide.starts_with(&device_prefix) {
        wide
    } else if wide.starts_with(&unc_prefix) {
        "\\\\?\\UNC\\".encode_utf16().chain(wide.into_iter().skip(2)).collect()
    } else {
        "\\\\?\\".encode_utf16().chain(wide).collect()
    };
    encoded.push(0);

    let mut data = WIN32_FIND_DATAW::default();
    // SAFETY: `encoded` is a null-terminated UTF-16 path and `data` is a valid out-pointer.
    let handle = unsafe { FindFirstFileW(PCWSTR(encoded.as_ptr()), &mut data) }.ok()?;
    if handle == INVALID_HANDLE_VALUE {
        return None;
    }
    // SAFETY: `handle` is a valid search handle returned by `FindFirstFileW`.
    unsafe {
        let _ = FindClose(handle);
    }
    if (data.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT.0) == 0 {
        return None;
    }
    Some(data.dwReserved0)
}

fn is_disallowed_reparse_or_symlink(path: &Path, metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x0400;
        if metadata.file_type().is_symlink() {
            return true;
        }
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT == 0 {
            return false;
        }
        !reparse_tag_for_path(path).is_some_and(is_allowed_cloud_reparse_tag)
    }
    #[cfg(not(windows))]
    {
        let _ = path;
        metadata.file_type().is_symlink()
    }
}

fn acquire_xmp_path_mutex(key: &Path) -> Arc<Mutex<()>> {
    let table = XMP_PATH_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let mut map = table.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(existing) = map.get(key).and_then(Weak::upgrade) {
        return existing;
    }
    if map.len() >= 64 {
        map.retain(|_, weak| weak.strong_count() > 0);
    }
    let lock = Arc::new(Mutex::new(()));
    map.insert(key.to_path_buf(), Arc::downgrade(&lock));
    lock
}

fn with_xmp_path_lock<T>(
    path: &Path,
    operation: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    let key = crate::authority::path_key(path);
    let path_mutex = acquire_xmp_path_mutex(&key);
    let guard = path_mutex.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let result = operation();
    drop(guard);

    if let Some(table) = XMP_PATH_LOCKS.get() {
        let mut map = table.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if Arc::strong_count(&path_mutex) == 1
            && map.get(&key).is_some_and(|weak| weak.ptr_eq(&Arc::downgrade(&path_mutex)))
        {
            map.remove(&key);
        }
    }
    result
}

fn validate_existing_sidecar(canonical_root: &Path, candidate: &Path) -> Result<(), String> {
    let meta = fs::symlink_metadata(candidate)
        .map_err(|error| format!("Failed to inspect XMP sidecar: {error}"))?;
    if is_disallowed_reparse_or_symlink(candidate, &meta) {
        return Err("XMP sidecar symlink or reparse point is not allowed".to_string());
    }
    let resolved = dunce::canonicalize(candidate)
        .map_err(|error| format!("Failed to resolve XMP sidecar path: {error}"))?;
    if !contained(canonical_root, &resolved) || !resolved.is_file() {
        return Err("XMP sidecar path escapes authorized folder".to_string());
    }
    Ok(())
}

fn candidate_sidecar_paths(
    canonical_parent: &Path,
    image_path: &Path,
) -> Result<Vec<PathBuf>, String> {
    let file_name = image_path
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| "Image file name is invalid".to_string())?;
    let stem = image_path
        .file_stem()
        .and_then(|value| value.to_str())
        .ok_or_else(|| "Image file stem is invalid".to_string())?;

    let mut candidates = Vec::with_capacity(4);
    for name in [
        format!("{file_name}.xmp"),
        format!("{file_name}.XMP"),
        format!("{stem}.xmp"),
        format!("{stem}.XMP"),
    ] {
        let path = canonical_parent.join(name);
        if !candidates.contains(&path) {
            candidates.push(path);
        }
    }
    Ok(candidates)
}

pub(crate) fn resolve_existing_sidecar_for_read(
    image_path: &Path,
) -> Result<Option<PathBuf>, String> {
    let Some(parent) = image_path.parent() else {
        return Ok(None);
    };
    let parent_meta = match fs::symlink_metadata(parent) {
        Ok(meta) => meta,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(format!("Failed to inspect image directory: {error}")),
    };
    if is_disallowed_reparse_or_symlink(parent, &parent_meta) {
        return Err("Image directory symlink or reparse point is not allowed".to_string());
    }
    let canonical_parent = dunce::canonicalize(parent)
        .map_err(|error| format!("Failed to resolve image directory: {error}"))?;
    if !canonical_parent.is_dir() {
        return Ok(None);
    }

    for candidate in candidate_sidecar_paths(&canonical_parent, image_path)? {
        match fs::symlink_metadata(&candidate) {
            Ok(meta) => {
                if is_disallowed_reparse_or_symlink(&candidate, &meta) {
                    return Err("XMP sidecar symlink or reparse point is not allowed".to_string());
                }
                if !meta.is_file() {
                    continue;
                }
                let resolved = dunce::canonicalize(&candidate)
                    .map_err(|error| format!("Failed to resolve XMP sidecar path: {error}"))?;
                if !contained(&canonical_parent, &resolved) || !resolved.is_file() {
                    return Err("XMP sidecar path escapes authorized folder".to_string());
                }
                return Ok(Some(resolved));
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(format!("Failed to inspect XMP sidecar: {error}")),
        }
    }

    Ok(None)
}

fn resolve_authorized_parent(
    canonical_root: &Path,
    image_path: &Path,
) -> Result<(PathBuf, String), String> {
    let parent =
        image_path.parent().ok_or_else(|| "Image path must have a parent directory".to_string())?;
    let parent_meta = fs::symlink_metadata(parent)
        .map_err(|error| format!("Failed to inspect image directory: {error}"))?;
    if is_disallowed_reparse_or_symlink(parent, &parent_meta) {
        return Err("Image directory symlink or reparse point is not allowed".to_string());
    }
    let canonical_parent = dunce::canonicalize(parent)
        .map_err(|error| format!("Failed to resolve image directory: {error}"))?;
    if !contained(canonical_root, &canonical_parent) {
        return Err("Image directory escapes authorized folder".to_string());
    }
    let stem = image_path
        .file_stem()
        .and_then(|value| value.to_str())
        .ok_or_else(|| "Image file stem is invalid".to_string())?
        .to_string();

    Ok((canonical_parent, stem))
}

fn discover_target_sidecar_path(
    canonical_parent: &Path,
    image_path: &Path,
    stem: &str,
) -> Result<PathBuf, String> {
    let candidates = candidate_sidecar_paths(canonical_parent, image_path)?;
    let target = candidates
        .iter()
        .find(|candidate| fs::symlink_metadata(candidate).is_ok())
        .cloned()
        .unwrap_or_else(|| canonical_parent.join(format!("{stem}.xmp")));
    Ok(target)
}

fn read_bounded_xmp(path: &Path) -> Result<String, String> {
    let file =
        fs::File::open(path).map_err(|error| format!("Failed to open XMP sidecar: {error}"))?;
    let mut bytes = Vec::new();
    file.take(MAX_XMP_SIDECAR_BYTES.saturating_add(1))
        .read_to_end(&mut bytes)
        .map_err(|error| format!("Failed to read XMP sidecar: {error}"))?;
    if bytes.len() as u64 > MAX_XMP_SIDECAR_BYTES {
        return Err("XMP sidecar exceeds 2 MiB safety limit".to_string());
    }
    String::from_utf8(bytes).map_err(|error| format!("XMP sidecar is not valid UTF-8: {error}"))
}

fn find_tag_end(slice: &str) -> Option<usize> {
    let bytes = slice.as_bytes();
    if bytes.first() != Some(&b'<') {
        return None;
    }
    let mut quote: Option<u8> = None;
    let mut i = 1;
    while i < bytes.len() {
        let byte = bytes[i];
        match quote {
            Some(q) => {
                if byte == q {
                    quote = None;
                }
            }
            None => match byte {
                b'"' | b'\'' => quote = Some(byte),
                b'>' => return Some(i),
                _ => {}
            },
        }
        i += 1;
    }
    None
}

fn find_attr_span(tag: &str, attr_name: &str) -> Option<(usize, usize, String)> {
    let bytes = tag.as_bytes();
    if bytes.first() != Some(&b'<') {
        return None;
    }
    let mut i = 1;
    while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b'>' && bytes[i] != b'/'
    {
        i += 1;
    }
    while i < bytes.len() {
        let ws_start = i;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] == b'>' || bytes[i] == b'/' {
            break;
        }
        let name_start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'>'
            && bytes[i] != b'/'
        {
            i += 1;
        }
        let name = &tag[name_start..i];
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || bytes[i] != b'=' {
            continue;
        }
        i += 1;
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i >= bytes.len() || (bytes[i] != b'"' && bytes[i] != b'\'') {
            continue;
        }
        let quote = bytes[i];
        let val_start = i + 1;
        let rel_end = bytes[val_start..].iter().position(|&b| b == quote)?;
        let val_end = val_start + rel_end;
        if name == attr_name {
            let attr_start = if ws_start < name_start { name_start - 1 } else { name_start };
            let value = tag[val_start..val_end].to_string();
            return Some((attr_start, val_end + 1, value));
        }
        i = val_end + 1;
    }
    None
}

fn find_open_tag_and_ancestors<'a>(
    content: &'a str,
    target_tag: &str,
) -> Option<(usize, usize, Vec<&'a str>)> {
    let bytes = content.as_bytes();
    let mut ancestors: Vec<(String, &'a str)> = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        let Some(rel_lt) = content[i..].find('<') else {
            break;
        };
        let pos = i + rel_lt;
        let rest = &content[pos..];
        if let Some(after) = rest.strip_prefix("<!--") {
            let end = after.find("-->")?;
            i = pos + 4 + end + 3;
            continue;
        }
        if let Some(after) = rest.strip_prefix("<![CDATA[") {
            let end = after.find("]]>")?;
            i = pos + 9 + end + 3;
            continue;
        }
        if let Some(after) = rest.strip_prefix("<?") {
            let end = after.find("?>")?;
            i = pos + 2 + end + 2;
            continue;
        }
        if rest.starts_with("<!") {
            let end = find_tag_end(rest)?;
            i = pos + end + 1;
            continue;
        }
        let end = find_tag_end(rest)?;
        let tag_slice = &content[pos..pos + end + 1];
        if rest.starts_with("</") {
            let close_name = tag_slice[2..tag_slice.len() - 1].trim();
            if let Some(idx) = ancestors.iter().rposition(|(name, _)| name == close_name) {
                ancestors.truncate(idx);
            }
            i = pos + end + 1;
            continue;
        }
        let name_bytes = &tag_slice.as_bytes()[1..];
        let name_len = name_bytes
            .iter()
            .position(|b| b.is_ascii_whitespace() || *b == b'>' || *b == b'/')
            .unwrap_or(name_bytes.len());
        let name = &tag_slice[1..1 + name_len];
        if name == target_tag {
            return Some((
                pos,
                pos + end + 1,
                ancestors.into_iter().map(|(_, slice)| slice).collect(),
            ));
        }
        if !tag_slice.ends_with("/>") {
            ancestors.push((name.to_string(), tag_slice));
        }
        i = pos + end + 1;
    }
    None
}

fn find_matching_close_tag(content: &str, body_start: usize, tag_name: &str) -> Option<usize> {
    let mut depth = 1usize;
    let mut i = body_start;
    while i < content.len() {
        let Some(rel_lt) = content[i..].find('<') else {
            break;
        };
        let pos = i + rel_lt;
        let rest = &content[pos..];
        if let Some(after) = rest.strip_prefix("<!--") {
            let end = after.find("-->")?;
            i = pos + 4 + end + 3;
            continue;
        }
        if let Some(after) = rest.strip_prefix("<![CDATA[") {
            let end = after.find("]]>")?;
            i = pos + 9 + end + 3;
            continue;
        }
        if let Some(after) = rest.strip_prefix("<?") {
            let end = after.find("?>")?;
            i = pos + 2 + end + 2;
            continue;
        }
        let end = find_tag_end(rest)?;
        let tag_slice = &content[pos..pos + end + 1];
        if rest.starts_with("</") {
            let close_name = tag_slice[2..tag_slice.len() - 1].trim();
            if close_name == tag_name {
                depth -= 1;
                if depth == 0 {
                    return Some(pos);
                }
            }
        } else if !rest.starts_with("<!") && !tag_slice.ends_with("/>") {
            let name_bytes = &tag_slice.as_bytes()[1..];
            let name_len = name_bytes
                .iter()
                .position(|b| b.is_ascii_whitespace() || *b == b'>' || *b == b'/')
                .unwrap_or(name_bytes.len());
            if &tag_slice[1..1 + name_len] == tag_name {
                depth += 1;
            }
        }
        i = pos + end + 1;
    }
    None
}

fn remove_child_elements(body: &str, tag_name: &str, expected_value: Option<&str>) -> String {
    let mut result = String::with_capacity(body.len());
    let mut cursor = 0usize;
    let mut i = 0usize;
    let mut depth = 0usize;
    while i < body.len() {
        let Some(rel_lt) = body[i..].find('<') else {
            break;
        };
        let pos = i + rel_lt;
        let rest = &body[pos..];
        if let Some(after) = rest.strip_prefix("<!--") {
            if let Some(end) = after.find("-->") {
                i = pos + 4 + end + 3;
                continue;
            }
            break;
        }
        if let Some(after) = rest.strip_prefix("<![CDATA[") {
            if let Some(end) = after.find("]]>") {
                i = pos + 9 + end + 3;
                continue;
            }
            break;
        }
        if let Some(after) = rest.strip_prefix("<?") {
            if let Some(end) = after.find("?>") {
                i = pos + 2 + end + 2;
                continue;
            }
            break;
        }
        let Some(end) = find_tag_end(rest) else {
            break;
        };
        let tag_slice = &body[pos..pos + end + 1];
        if rest.starts_with("</") {
            depth = depth.saturating_sub(1);
            i = pos + end + 1;
            continue;
        }
        if rest.starts_with("<!") {
            i = pos + end + 1;
            continue;
        }
        let name_bytes = &tag_slice.as_bytes()[1..];
        let name_len = name_bytes
            .iter()
            .position(|b| b.is_ascii_whitespace() || *b == b'>' || *b == b'/')
            .unwrap_or(name_bytes.len());
        if depth == 0 && &tag_slice[1..1 + name_len] == tag_name {
            let (elem_end, inner_text) = if tag_slice.ends_with("/>") {
                (pos + end + 1, "")
            } else if let Some(close_pos) = find_matching_close_tag(body, pos + end + 1, tag_name) {
                let close_end = find_tag_end(&body[close_pos..])
                    .map(|offset| close_pos + offset + 1)
                    .unwrap_or(body.len());
                (close_end, body[pos + end + 1..close_pos].trim())
            } else {
                i = pos + end + 1;
                continue;
            };
            let should_remove = match expected_value {
                Some(expected) => inner_text == expected,
                None => true,
            };
            if should_remove {
                let mut remove_start = pos;
                let prefix = &body[cursor..pos];
                if let Some(last_nl) = prefix.rfind('\n') {
                    if prefix[last_nl + 1..].bytes().all(|b| b == b' ' || b == b'\t') {
                        remove_start = cursor + last_nl + 1;
                    }
                } else if cursor == 0 && prefix.bytes().all(|b| b == b' ' || b == b'\t') {
                    remove_start = 0;
                }
                let mut remove_end = elem_end;
                if body[remove_end..].starts_with("\r\n") {
                    remove_end += 2;
                } else if body[remove_end..].starts_with('\n') {
                    remove_end += 1;
                }
                result.push_str(&body[cursor..remove_start]);
                cursor = remove_end;
                i = remove_end;
                continue;
            }
            i = elem_end;
            continue;
        }
        if !tag_slice.ends_with("/>") {
            depth += 1;
        }
        i = pos + end + 1;
    }
    result.push_str(&body[cursor..]);
    result
}

fn upsert_tag_attribute(tag: &str, attr_name: &str, attr_value: &str) -> String {
    let replacement = format!(" {attr_name}=\"{attr_value}\"");
    if let Some((start, end, _)) = find_attr_span(tag, attr_name) {
        let mut updated = String::with_capacity(tag.len() + replacement.len());
        updated.push_str(&tag[..start]);
        updated.push_str(&replacement);
        updated.push_str(&tag[end..]);
        return updated;
    }
    let insert_at = if tag.ends_with("/>") { tag.len() - 2 } else { tag.len() - 1 };
    let mut updated = String::with_capacity(tag.len() + replacement.len());
    updated.push_str(&tag[..insert_at]);
    updated.push_str(&replacement);
    updated.push_str(&tag[insert_at..]);
    updated
}

fn remove_tag_attribute(tag: &str, attr_name: &str) -> String {
    let Some((start, end, _)) = find_attr_span(tag, attr_name) else {
        return tag.to_string();
    };
    let mut updated = String::with_capacity(tag.len());
    updated.push_str(&tag[..start]);
    updated.push_str(&tag[end..]);
    updated
}

fn remove_tag_attribute_if_value(tag: &str, attr_name: &str, expected_value: &str) -> String {
    let Some((start, end, value)) = find_attr_span(tag, attr_name) else {
        return tag.to_string();
    };
    if value != expected_value {
        return tag.to_string();
    }
    let mut updated = String::with_capacity(tag.len());
    updated.push_str(&tag[..start]);
    updated.push_str(&tag[end..]);
    updated
}

fn strip_curation_from_description_body(body: &str, favorite: bool) -> String {
    let body = remove_child_elements(body, "xmp:Rating", None);
    if favorite {
        remove_child_elements(&body, "xmp:Label", None)
    } else {
        remove_child_elements(&body, "xmp:Label", Some("Favorite"))
    }
}

fn strip_curation_from_sibling_descriptions(remainder: &str, favorite: bool) -> String {
    let mut out = String::with_capacity(remainder.len());
    let mut cursor = 0usize;
    while let Some((rel_start, rel_end, _)) =
        find_open_tag_and_ancestors(&remainder[cursor..], "rdf:Description")
    {
        let start = cursor + rel_start;
        let end = cursor + rel_end;
        out.push_str(&remainder[cursor..start]);

        let sib_tag = &remainder[start..end];
        let cleaned_tag = remove_tag_attribute(sib_tag, "xmp:Rating");
        let cleaned_tag = if favorite {
            remove_tag_attribute(&cleaned_tag, "xmp:Label")
        } else {
            remove_tag_attribute_if_value(&cleaned_tag, "xmp:Label", "Favorite")
        };
        out.push_str(&cleaned_tag);

        if !sib_tag.ends_with("/>") {
            if let Some(close_start) = find_matching_close_tag(remainder, end, "rdf:Description") {
                let cleaned_body =
                    strip_curation_from_description_body(&remainder[end..close_start], favorite);
                out.push_str(&cleaned_body);
                if let Some(close_rel_end) = find_tag_end(&remainder[close_start..]) {
                    let close_end = close_start + close_rel_end + 1;
                    out.push_str(&remainder[close_start..close_end]);
                    cursor = close_end;
                    continue;
                }
                cursor = close_start;
                continue;
            }
        }
        cursor = end;
    }
    out.push_str(&remainder[cursor..]);
    out
}

fn build_minimal_xmp(rating: u8, favorite: bool) -> String {
    let label_attr = if favorite { " xmp:Label=\"Favorite\"" } else { "" };
    format!(
        "<?xpacket begin=\"\" id=\"W5M0MpCehiHzreSzNTczkc9d\"?>\n\
<x:xmpmeta xmlns:x=\"adobe:ns:meta/\">\n\
  <rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\">\n\
    <rdf:Description rdf:about=\"\" xmlns:xmp=\"{XMP_NAMESPACE}\" xmp:Rating=\"{rating}\"{label_attr}/>\n\
  </rdf:RDF>\n\
</x:xmpmeta>\n\
<?xpacket end=\"w\"?>\n"
    )
}

pub(crate) fn upsert_xmp_document(
    existing: Option<&str>,
    rating: u8,
    favorite: bool,
) -> Result<String, String> {
    let clamped_rating = rating.min(5);
    let Some(content) = existing.filter(|text| !text.trim().is_empty()) else {
        return Ok(build_minimal_xmp(clamped_rating, favorite));
    };
    let Some((desc_start, desc_end, ancestors)) =
        find_open_tag_and_ancestors(content, "rdf:Description")
    else {
        return Err(
            "Existing XMP sidecar does not contain a supported rdf:Description element".to_string()
        );
    };
    let mut tag = content[desc_start..desc_end].to_string();

    let has_xmp_namespace = find_attr_span(&tag, "xmlns:xmp").is_some()
        || ancestors.iter().any(|ancestor| find_attr_span(ancestor, "xmlns:xmp").is_some());
    if !has_xmp_namespace {
        tag = upsert_tag_attribute(&tag, "xmlns:xmp", XMP_NAMESPACE);
    }
    tag = upsert_tag_attribute(&tag, "xmp:Rating", &clamped_rating.to_string());
    tag = if favorite {
        upsert_tag_attribute(&tag, "xmp:Label", "Favorite")
    } else {
        remove_tag_attribute_if_value(&tag, "xmp:Label", "Favorite")
    };

    let mut updated = String::with_capacity(content.len() + 64);
    updated.push_str(&content[..desc_start]);
    updated.push_str(&tag);
    if !tag.ends_with("/>") {
        if let Some(close_start) = find_matching_close_tag(content, desc_end, "rdf:Description") {
            let body =
                strip_curation_from_description_body(&content[desc_end..close_start], favorite);
            updated.push_str(&body);
            let close_end = find_tag_end(&content[close_start..])
                .map(|offset| close_start + offset + 1)
                .unwrap_or(close_start);
            updated.push_str(&content[close_start..close_end]);
            updated.push_str(&strip_curation_from_sibling_descriptions(
                &content[close_end..],
                favorite,
            ));
            return Ok(updated);
        }
    }
    updated.push_str(&strip_curation_from_sibling_descriptions(&content[desc_end..], favorite));
    Ok(updated)
}

pub fn upsert_xmp_curation_sidecar(
    root: &Path,
    image_path: &Path,
    rating: u8,
    favorite: bool,
) -> Result<(), String> {
    let canonical_root = dunce::canonicalize(root)
        .map_err(|error| format!("Failed to resolve session root: {error}"))?;
    if !canonical_root.is_dir() {
        return Err("Session root is not a directory".to_string());
    }

    let (canonical_parent, stem) = resolve_authorized_parent(&canonical_root, image_path)?;
    let lock_target = canonical_parent.join(&stem);
    with_xmp_path_lock(&lock_target, || {
        let target = discover_target_sidecar_path(&canonical_parent, image_path, &stem)?;
        let existing = if fs::symlink_metadata(&target).is_ok() {
            validate_existing_sidecar(&canonical_root, &target)?;
            Some(read_bounded_xmp(&target)?)
        } else {
            None
        };
        let updated = upsert_xmp_document(existing.as_deref(), rating, favorite)?;
        write_text_file_atomically(&target, &updated, "xmp-sidecar")
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn xmp_sidecar_creates_valid_document_for_new_image() {
        let dir = tempdir().unwrap();
        let photo = dir.path().join("sunset.jpg");
        fs::write(&photo, b"jpg").unwrap();

        upsert_xmp_curation_sidecar(dir.path(), &photo, 4, true).unwrap();

        let sidecar = dir.path().join("sunset.xmp");
        let content = fs::read_to_string(&sidecar).unwrap();
        assert!(content.contains("<x:xmpmeta"));
        assert!(content.contains("xmlns:xmp=\"http://ns.adobe.com/xap/1.0/\""));
        assert!(content.contains("xmp:Rating=\"4\""));
        assert!(content.contains("xmp:Label=\"Favorite\""));
    }

    #[test]
    fn xmp_sidecar_updates_existing_lightroom_xmp_preserving_other_tags() {
        let dir = tempdir().unwrap();
        let photo = dir.path().join("portrait.arw");
        fs::write(&photo, b"raw").unwrap();
        let existing_xmp = dir.path().join("portrait.xmp");
        fs::write(
            &existing_xmp,
            r#"<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about=""
    xmlns:xmp="http://ns.adobe.com/xap/1.0/"
    xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"
    xmp:Rating="2"
    xmp:Label="Favorite"
    crs:Exposure2012="+0.50">
   <dc:subject><rdf:Bag><rdf:li>studio</rdf:li></rdf:Bag></dc:subject>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>"#,
        )
        .unwrap();

        upsert_xmp_curation_sidecar(dir.path(), &photo, 5, false).unwrap();

        let updated = fs::read_to_string(&existing_xmp).unwrap();
        assert!(updated.contains("xmp:Rating=\"5\""));
        assert!(!updated.contains("xmp:Label=\"Favorite\""));
        assert!(updated.contains("crs:Exposure2012=\"+0.50\""));
        assert!(updated.contains("<rdf:li>studio</rdf:li>"));
    }

    #[test]
    fn xmp_sidecar_prefers_existing_filename_dot_xmp() {
        let dir = tempdir().unwrap();
        let photo = dir.path().join("shot.jpg");
        fs::write(&photo, b"jpg").unwrap();
        let full_xmp = dir.path().join("shot.jpg.xmp");
        fs::write(
            &full_xmp,
            "<x:xmpmeta xmlns:x=\"adobe:ns:meta/\"><rdf:RDF xmlns:rdf=\"http://www.w3.org/1999/02/22-rdf-syntax-ns#\"><rdf:Description rdf:about=\"\"/></rdf:RDF></x:xmpmeta>",
        )
        .unwrap();

        upsert_xmp_curation_sidecar(dir.path(), &photo, 3, true).unwrap();

        let updated = fs::read_to_string(&full_xmp).unwrap();
        assert!(updated.contains("xmp:Rating=\"3\""));
        assert!(updated.contains("xmp:Label=\"Favorite\""));
        assert!(!dir.path().join("shot.xmp").exists());
    }

    #[test]
    fn xmp_sidecar_rejects_escape_outside_root() {
        let root = tempdir().unwrap();
        let outside = tempdir().unwrap();
        let outside_photo = outside.path().join("escape.jpg");
        fs::write(&outside_photo, b"jpg").unwrap();

        let err = upsert_xmp_curation_sidecar(root.path(), &outside_photo, 5, true).unwrap_err();
        assert!(err.contains("escapes authorized folder"), "unexpected error: {err}");
        assert!(!outside.path().join("escape.xmp").exists());
    }

    #[test]
    fn xmp_sidecar_refuses_to_overwrite_existing_file_without_rdf_description() {
        let dir = tempdir().unwrap();
        let photo = dir.path().join("custom.jpg");
        fs::write(&photo, b"jpg").unwrap();
        let sidecar = dir.path().join("custom.xmp");
        let original = b"<x:xmpmeta xmlns:x=\"adobe:ns:meta/\"><custom:metadata>keep-me</custom:metadata></x:xmpmeta>";
        fs::write(&sidecar, original).unwrap();

        let err = upsert_xmp_curation_sidecar(dir.path(), &photo, 4, true).unwrap_err();
        assert!(err.contains("rdf:Description"), "unexpected error: {err}");
        assert_eq!(fs::read(&sidecar).unwrap(), original);
    }

    #[cfg(unix)]
    #[test]
    fn xmp_sidecar_rejects_symlink_escape() {
        let root = tempdir().unwrap();
        let outside = tempdir().unwrap();
        let photo = root.path().join("photo.jpg");
        fs::write(&photo, b"jpg").unwrap();
        let secret = outside.path().join("secret.xmp");
        fs::write(&secret, "original").unwrap();
        std::os::unix::fs::symlink(&secret, root.path().join("photo.xmp")).unwrap();

        let err = upsert_xmp_curation_sidecar(root.path(), &photo, 5, true).unwrap_err();
        assert!(err.contains("symlink"), "unexpected error: {err}");
        assert_eq!(fs::read_to_string(&secret).unwrap(), "original");

        let read_err = resolve_existing_sidecar_for_read(&photo).unwrap_err();
        assert!(read_err.contains("symlink"), "unexpected read error: {read_err}");
    }

    #[test]
    fn xmp_sidecar_handles_gt_inside_quoted_attributes() {
        let input = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about=""
      xmlns:xmp="http://ns.adobe.com/xap/1.0/"
      dc:description="a > b"
      dc:title='x > y'
      xmp:Rating="1"/>
  </rdf:RDF>
</x:xmpmeta>"#;

        let updated = upsert_xmp_document(Some(input), 5, true).unwrap();
        assert!(updated.contains("dc:description=\"a > b\""), "got:\n{updated}");
        assert!(updated.contains("dc:title='x > y'"), "got:\n{updated}");
        assert!(updated.contains("xmp:Rating=\"5\""), "got:\n{updated}");
        assert!(updated.contains("xmp:Label=\"Favorite\""), "got:\n{updated}");
        assert!(!updated.contains("xmp:Rating=\"1\""), "got:\n{updated}");
    }

    #[test]
    fn xmp_sidecar_removes_conflicting_child_rating_and_label_elements() {
        let input = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/">
      <xmp:Rating>2</xmp:Rating>
      <xmp:Label>Favorite</xmp:Label>
      <dc:subject>studio</dc:subject>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>"#;

        let updated = upsert_xmp_document(Some(input), 4, false).unwrap();
        assert!(updated.contains("xmp:Rating=\"4\""), "got:\n{updated}");
        assert!(!updated.contains("<xmp:Rating>"), "got:\n{updated}");
        assert!(!updated.contains("<xmp:Label>"), "got:\n{updated}");
        assert!(updated.contains("<dc:subject>studio</dc:subject>"), "got:\n{updated}");

        // Non-Favorite child label is preserved when favorite == false, removed when favorite == true.
        let custom_label = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/">
      <xmp:Rating>1</xmp:Rating>
      <xmp:Label>Red</xmp:Label>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>"#;
        let kept = upsert_xmp_document(Some(custom_label), 3, false).unwrap();
        assert!(kept.contains("<xmp:Label>Red</xmp:Label>"), "got:\n{kept}");
        assert!(!kept.contains("<xmp:Rating>"), "got:\n{kept}");

        let replaced = upsert_xmp_document(Some(custom_label), 3, true).unwrap();
        assert!(replaced.contains("xmp:Label=\"Favorite\""), "got:\n{replaced}");
        assert!(!replaced.contains("<xmp:Label>"), "got:\n{replaced}");
    }

    #[test]
    fn xmp_sidecar_scopes_xmlns_xmp_to_target_description_and_ancestors() {
        // xmlns:xmp only in a comment and in a later sibling rdf:Description -> must add to target!
        let sibling_only = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <!-- xmlns:xmp="http://ns.adobe.com/xap/1.0/" -->
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about=""/>
    <rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/"/>
  </rdf:RDF>
</x:xmpmeta>"#;
        let updated = upsert_xmp_document(Some(sibling_only), 4, false).unwrap();
        let first_desc_end = updated.find("/>").unwrap();
        let first_desc = &updated[updated.find("<rdf:Description").unwrap()..=first_desc_end + 1];
        assert!(
            first_desc.contains("xmlns:xmp=\"http://ns.adobe.com/xap/1.0/\""),
            "expected xmlns:xmp on target description, got:\n{first_desc}"
        );

        // xmlns:xmp on enclosing rdf:RDF -> should not duplicate on rdf:Description.
        let ancestor_ns = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:xmp="http://ns.adobe.com/xap/1.0/">
    <rdf:Description rdf:about=""/>
  </rdf:RDF>
</x:xmpmeta>"#;
        let updated_anc = upsert_xmp_document(Some(ancestor_ns), 4, false).unwrap();
        assert_eq!(updated_anc.matches("xmlns:xmp=").count(), 1, "got:\n{updated_anc}");
    }

    #[test]
    fn xmp_sidecar_ignores_attr_name_inside_other_attribute_value() {
        let input = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" dc:description="note xmp:Rating='1' end" xmp:Rating="2"/>
  </rdf:RDF>
</x:xmpmeta>"#;
        let updated = upsert_xmp_document(Some(input), 5, false).unwrap();
        assert!(updated.contains("dc:description=\"note xmp:Rating='1' end\""), "got:\n{updated}");
        assert!(updated.contains("xmp:Rating=\"5\""), "got:\n{updated}");
        assert!(!updated.contains("xmp:Rating=\"2\""), "got:\n{updated}");
    }

    #[test]
    fn xmp_sidecar_reader_matches_writer_precedence() {
        let dir = tempdir().unwrap();
        let photo = dir.path().join("shot.jpg");
        fs::write(&photo, b"jpg").unwrap();
        let stem_xmp = dir.path().join("shot.xmp");
        let full_xmp = dir.path().join("shot.jpg.xmp");
        fs::write(&stem_xmp, "<x:xmpmeta/>").unwrap();
        fs::write(&full_xmp, "<x:xmpmeta/>").unwrap();

        let resolved = resolve_existing_sidecar_for_read(&photo).unwrap().unwrap();
        assert_eq!(resolved.file_name().and_then(|v| v.to_str()), Some("shot.jpg.xmp"));
    }

    #[test]
    fn xmp_sidecar_preserves_nested_pantry_rating_while_removing_direct_child() {
        let input = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:xmpMM="http://ns.adobe.com/xap/1.0/mm/">
      <xmp:Rating>1</xmp:Rating>
      <xmpMM:Pantry>
        <rdf:Bag>
          <rdf:li rdf:parseType="Resource">
            <xmp:Rating>3</xmp:Rating>
            <xmp:Label>Favorite</xmp:Label>
          </rdf:li>
        </rdf:Bag>
      </xmpMM:Pantry>
    </rdf:Description>
  </rdf:RDF>
</x:xmpmeta>"#;

        let updated = upsert_xmp_document(Some(input), 5, false).unwrap();
        assert!(updated.contains("xmp:Rating=\"5\""), "got:\n{updated}");
        assert!(!updated.contains("<xmp:Rating>1</xmp:Rating>"), "got:\n{updated}");
        assert!(
            updated.contains("<xmp:Rating>3</xmp:Rating>"),
            "nested pantry rating must be preserved, got:\n{updated}"
        );
        assert!(
            updated.contains("<xmp:Label>Favorite</xmp:Label>"),
            "nested pantry label must be preserved, got:\n{updated}"
        );
    }

    #[test]
    fn xmp_sidecar_serializes_concurrent_writes_to_same_path() {
        let dir = tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let photo = root.join("burst.jpg");
        fs::write(&photo, b"jpg").unwrap();
        let sidecar = root.join("burst.xmp");
        fs::write(
            &sidecar,
            r#"<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about=""
      xmlns:xmp="http://ns.adobe.com/xap/1.0/"
      xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"
      crs:Exposure2012="+0.75"
      xmp:Rating="0"/>
  </rdf:RDF>
</x:xmpmeta>"#,
        )
        .unwrap();

        let barrier = Arc::new(std::sync::Barrier::new(8));
        let mut handles = Vec::new();
        for worker in 0..8_u8 {
            let root = root.clone();
            let photo = photo.clone();
            let barrier = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                barrier.wait();
                for step in 0..6_u8 {
                    let rating = (worker + step) % 6;
                    let favorite = (worker + step) % 2 == 0;
                    upsert_xmp_curation_sidecar(&root, &photo, rating, favorite)?;
                }
                Ok::<(), String>(())
            }));
        }

        for handle in handles {
            handle.join().unwrap().unwrap();
        }

        let final_content = fs::read_to_string(&sidecar).unwrap();
        assert!(final_content.contains("crs:Exposure2012=\"+0.75\""), "got:\n{final_content}");
        assert!(final_content.contains("xmp:Rating=\""), "got:\n{final_content}");
        assert_eq!(fs::read_dir(&root).unwrap().count(), 2);
    }

    #[test]
    fn xmp_sidecar_serializes_concurrent_writes_to_existing_filename_dot_xmp() {
        let dir = tempdir().unwrap();
        let root = dir.path().to_path_buf();
        let photo = root.join("burst.jpg");
        fs::write(&photo, b"jpg").unwrap();
        let full_sidecar = root.join("burst.jpg.xmp");
        fs::write(
            &full_sidecar,
            r#"<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about=""
      xmlns:xmp="http://ns.adobe.com/xap/1.0/"
      xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/"
      crs:Exposure2012="+1.25"
      xmp:Rating="0"/>
  </rdf:RDF>
</x:xmpmeta>"#,
        )
        .unwrap();

        let barrier = Arc::new(std::sync::Barrier::new(8));
        let mut handles = Vec::new();
        for worker in 0..8_u8 {
            let root = root.clone();
            let photo = photo.clone();
            let barrier = Arc::clone(&barrier);
            handles.push(std::thread::spawn(move || {
                barrier.wait();
                for step in 0..8_u8 {
                    let rating = (worker + step) % 6;
                    let favorite = (worker + step) % 2 == 0;
                    upsert_xmp_curation_sidecar(&root, &photo, rating, favorite)?;
                }
                Ok::<(), String>(())
            }));
        }

        for handle in handles {
            handle.join().unwrap().unwrap();
        }

        let final_content = fs::read_to_string(&full_sidecar).unwrap();
        assert!(final_content.contains("crs:Exposure2012=\"+1.25\""), "got:\n{final_content}");
        assert!(final_content.contains("xmp:Rating=\""), "got:\n{final_content}");
        assert!(
            !root.join("burst.xmp").exists(),
            "concurrent writes must not create a duplicate stem .xmp sidecar"
        );
        assert_eq!(fs::read_dir(&root).unwrap().count(), 2);
    }

    #[cfg(windows)]
    #[test]
    fn windows_cloud_reparse_tag_allowlist_accepts_onedrive_and_rejects_symlinks_and_junctions() {
        assert!(is_allowed_cloud_reparse_tag(0x9000_001A)); // IO_REPARSE_TAG_CLOUD
        assert!(is_allowed_cloud_reparse_tag(0x9000_101A)); // IO_REPARSE_TAG_CLOUD_1
        assert!(is_allowed_cloud_reparse_tag(0x9000_F01A)); // IO_REPARSE_TAG_CLOUD_F
        assert!(is_allowed_cloud_reparse_tag(0x8000_0021)); // IO_REPARSE_TAG_ONEDRIVE

        assert!(!is_allowed_cloud_reparse_tag(0xA000_000C)); // IO_REPARSE_TAG_SYMLINK
        assert!(!is_allowed_cloud_reparse_tag(0xA000_0003)); // IO_REPARSE_TAG_MOUNT_POINT
        assert!(!is_allowed_cloud_reparse_tag(0x8000_001B)); // IO_REPARSE_TAG_APPEXECLINK
        assert!(!is_allowed_cloud_reparse_tag(0));
    }

    #[cfg(windows)]
    #[test]
    fn xmp_sidecar_rejects_windows_directory_junction() {
        let root = tempdir().unwrap();
        let outside = tempdir().unwrap();
        let junction = root.path().join("linked-folder");

        let status = std::process::Command::new("cmd")
            .args([
                "/C",
                "mklink",
                "/J",
                &junction.to_string_lossy(),
                &outside.path().to_string_lossy(),
            ])
            .status()
            .unwrap();
        assert!(status.success(), "mklink /J failed");

        let photo = junction.join("shot.jpg");
        fs::write(outside.path().join("shot.jpg"), b"jpg").unwrap();

        let err = upsert_xmp_curation_sidecar(root.path(), &photo, 5, true).unwrap_err();
        assert!(err.contains("reparse point"), "unexpected error: {err}");
        let read_err = resolve_existing_sidecar_for_read(&photo).unwrap_err();
        assert!(read_err.contains("reparse point"), "unexpected read error: {read_err}");
    }

    #[test]
    fn trim_trailing_backslashes_preserves_verbatim_drive_roots() {
        let mut root_wide: Vec<u16> = r"\\?\C:\".encode_utf16().collect();
        trim_trailing_backslashes_for_find_first(&mut root_wide);
        assert_eq!(String::from_utf16(&root_wide).unwrap(), r"\\?\C:\");

        let mut root_extra: Vec<u16> = r"\\?\C:\\".encode_utf16().collect();
        trim_trailing_backslashes_for_find_first(&mut root_extra);
        assert_eq!(String::from_utf16(&root_extra).unwrap(), r"\\?\C:\");

        let mut subdir: Vec<u16> = r"\\?\C:\Photos\".encode_utf16().collect();
        trim_trailing_backslashes_for_find_first(&mut subdir);
        assert_eq!(String::from_utf16(&subdir).unwrap(), r"\\?\C:\Photos");
    }

    #[test]
    fn xmp_sidecar_clears_conflicting_rating_and_label_from_sibling_descriptions() {
        let input = r#"<x:xmpmeta xmlns:x="adobe:ns:meta/">
  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
    <rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmp:Rating="1"/>
    <rdf:Description rdf:about="" xmlns:crs="http://ns.adobe.com/camera-raw-settings/1.0/" xmp:Rating="2" xmp:Label="Favorite" crs:Exposure2012="+0.50">
      <xmp:Rating>3</xmp:Rating>
      <xmp:Label>Favorite</xmp:Label>
      <dc:subject>keep</dc:subject>
    </rdf:Description>
    <rdf:Description rdf:about="" xmp:Rating="1" xmp:Label="Red"/>
  </rdf:RDF>
</x:xmpmeta>"#;

        let unfav = upsert_xmp_document(Some(input), 5, false).unwrap();
        assert_eq!(unfav.matches("xmp:Rating=").count(), 1, "got:\n{unfav}");
        assert!(unfav.contains("xmp:Rating=\"5\""), "got:\n{unfav}");
        assert!(!unfav.contains("xmp:Rating=\"2\""), "got:\n{unfav}");
        assert!(!unfav.contains("<xmp:Rating>3</xmp:Rating>"), "got:\n{unfav}");
        assert!(!unfav.contains("Favorite"), "got:\n{unfav}");
        assert!(
            unfav.contains("xmp:Label=\"Red\""),
            "non-Favorite custom label should survive when favorite=false:\n{unfav}"
        );
        assert!(unfav.contains("crs:Exposure2012=\"+0.50\""), "got:\n{unfav}");
        assert!(unfav.contains("<dc:subject>keep</dc:subject>"), "got:\n{unfav}");

        let fav = upsert_xmp_document(Some(input), 4, true).unwrap();
        assert_eq!(fav.matches("xmp:Rating=").count(), 1, "got:\n{fav}");
        assert_eq!(fav.matches("xmp:Label=").count(), 1, "got:\n{fav}");
        assert!(fav.contains("xmp:Rating=\"4\""), "got:\n{fav}");
        assert!(fav.contains("xmp:Label=\"Favorite\""), "got:\n{fav}");
        assert!(!fav.contains("xmp:Label=\"Red\""), "got:\n{fav}");
        assert!(!fav.contains("<xmp:Label>"), "got:\n{fav}");
    }
}
