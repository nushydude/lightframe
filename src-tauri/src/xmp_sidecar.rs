use crate::atomic_file::write_text_file_atomically;
use crate::authority::contained;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};

const MAX_XMP_SIDECAR_BYTES: u64 = 2 * 1024 * 1024;
const XMP_NAMESPACE: &str = "http://ns.adobe.com/xap/1.0/";

fn is_reparse_or_symlink(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_type().is_symlink() || (metadata.file_attributes() & 0x400 != 0)
    }
    #[cfg(not(windows))]
    {
        metadata.file_type().is_symlink()
    }
}

fn validate_existing_sidecar(canonical_root: &Path, candidate: &Path) -> Result<(), String> {
    let meta = fs::symlink_metadata(candidate)
        .map_err(|error| format!("Failed to inspect XMP sidecar: {error}"))?;
    if is_reparse_or_symlink(&meta) {
        return Err("XMP sidecar symlink or reparse point is not allowed".to_string());
    }
    let resolved = dunce::canonicalize(candidate)
        .map_err(|error| format!("Failed to resolve XMP sidecar path: {error}"))?;
    if !contained(canonical_root, &resolved) || !resolved.is_file() {
        return Err("XMP sidecar path escapes authorized folder".to_string());
    }
    Ok(())
}

fn resolve_target_sidecar_path(
    canonical_root: &Path,
    image_path: &Path,
) -> Result<PathBuf, String> {
    let parent =
        image_path.parent().ok_or_else(|| "Image path must have a parent directory".to_string())?;
    let parent_meta = fs::symlink_metadata(parent)
        .map_err(|error| format!("Failed to inspect image directory: {error}"))?;
    if is_reparse_or_symlink(&parent_meta) {
        return Err("Image directory symlink or reparse point is not allowed".to_string());
    }
    let canonical_parent = dunce::canonicalize(parent)
        .map_err(|error| format!("Failed to resolve image directory: {error}"))?;
    if !contained(canonical_root, &canonical_parent) {
        return Err("Image directory escapes authorized folder".to_string());
    }

    let file_name = image_path
        .file_name()
        .and_then(|value| value.to_str())
        .ok_or_else(|| "Image file name is invalid".to_string())?;
    let stem = image_path
        .file_stem()
        .and_then(|value| value.to_str())
        .ok_or_else(|| "Image file stem is invalid".to_string())?;

    let full_name_xmp = canonical_parent.join(format!("{file_name}.xmp"));
    let stem_xmp = canonical_parent.join(format!("{stem}.xmp"));

    let target =
        if fs::symlink_metadata(&full_name_xmp).is_ok() { full_name_xmp } else { stem_xmp };

    if fs::symlink_metadata(&target).is_ok() {
        validate_existing_sidecar(canonical_root, &target)?;
    }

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

fn find_attr_span(tag: &str, attr_name: &str) -> Option<(usize, usize, String)> {
    let bytes = tag.as_bytes();
    let name_bytes = attr_name.as_bytes();
    let mut i = 0;
    while i + name_bytes.len() < bytes.len() {
        if bytes[i..].starts_with(name_bytes) {
            let boundary_before = i == 0 || bytes[i - 1].is_ascii_whitespace();
            if boundary_before {
                let mut j = i + name_bytes.len();
                while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                    j += 1;
                }
                if j < bytes.len() && bytes[j] == b'=' {
                    j += 1;
                    while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                        j += 1;
                    }
                    if j < bytes.len() && (bytes[j] == b'"' || bytes[j] == b'\'') {
                        let quote = bytes[j];
                        let val_start = j + 1;
                        if let Some(rel_end) = bytes[val_start..].iter().position(|&b| b == quote) {
                            let val_end = val_start + rel_end;
                            let attr_start =
                                if i > 0 && bytes[i - 1].is_ascii_whitespace() { i - 1 } else { i };
                            let value = tag[val_start..val_end].to_string();
                            return Some((attr_start, val_end + 1, value));
                        }
                    }
                }
            }
        }
        i += 1;
    }
    None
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
    let Some(desc_start) = content.find("<rdf:Description") else {
        return Err(
            "Existing XMP sidecar does not contain a supported rdf:Description element".to_string()
        );
    };
    let Some(rel_end) = content[desc_start..].find('>') else {
        return Err(
            "Existing XMP sidecar does not contain a supported rdf:Description element".to_string()
        );
    };
    let desc_end = desc_start + rel_end + 1;
    let mut tag = content[desc_start..desc_end].to_string();

    if !content.contains("xmlns:xmp=") {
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
    updated.push_str(&content[desc_end..]);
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

    let target = resolve_target_sidecar_path(&canonical_root, image_path)?;
    let existing = if target.exists() { Some(read_bounded_xmp(&target)?) } else { None };
    let updated = upsert_xmp_document(existing.as_deref(), rating, favorite)?;
    write_text_file_atomically(&target, &updated, "xmp-sidecar")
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
    }
}
