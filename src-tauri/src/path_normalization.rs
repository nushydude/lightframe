use std::path::{Component, Path, PathBuf};

fn lexical_normalize(path: &Path) -> PathBuf {
    let mut stack: Vec<Component<'_>> = Vec::new();
    for component in path.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => match stack.last() {
                Some(Component::Normal(_)) => {
                    stack.pop();
                }
                Some(Component::RootDir | Component::Prefix(_)) => {}
                _ => stack.push(component),
            },
            Component::Prefix(_) | Component::RootDir | Component::Normal(_) => {
                stack.push(component);
            }
        }
    }
    stack.iter().collect()
}

fn normalize_key_str(raw: &str, windows_rules: bool) -> String {
    let mut normalized = raw.replace('\\', "/");

    if windows_rules {
        normalized = normalized.to_lowercase();
        if let Some(rest) = normalized.strip_prefix("//?/unc/") {
            normalized = format!("//{rest}");
        } else if let Some(rest) = normalized.strip_prefix("//?/") {
            // Strip extended-length verbatim prefix ONLY for Windows drive paths
            // (`\\?\C:\...`), preserving device namespaces like `\\?\Volume{...}\`
            // and `\\?\GLOBALROOT\...`.
            let bytes = rest.as_bytes();
            if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
                normalized = rest.to_string();
            }
        }
    }

    // Trim trailing separators on non-root paths so online canonicalize and
    // offline std::path::absolute produce identical keys for trailing-slash inputs.
    while normalized.ends_with('/') {
        let is_unix_root = normalized == "/";
        let is_unc_root = windows_rules && normalized == "//";
        let is_windows_drive_root = windows_rules
            && normalized.len() == 3
            && normalized.as_bytes()[0].is_ascii_alphabetic()
            && normalized.as_bytes()[1] == b':'
            && normalized.as_bytes()[2] == b'/';
        if is_unix_root || is_unc_root || is_windows_drive_root {
            break;
        }
        normalized.pop();
    }

    normalized
}

pub fn normalize_path_for_key(path: &Path) -> String {
    let absolute = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir().map(|cwd| cwd.join(path)).unwrap_or_else(|_| path.to_path_buf())
    };

    let canonical = dunce::canonicalize(&absolute).unwrap_or_else(|_| {
        let abs = std::path::absolute(&absolute).unwrap_or(absolute);
        lexical_normalize(&abs)
    });
    let raw = canonical.to_string_lossy();
    normalize_key_str(&raw, cfg!(windows))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn normalize_path_for_key_canonicalizes_relative_segments() {
        let dir = tempdir().unwrap();
        let nested = dir.path().join("images");
        std::fs::create_dir_all(&nested).unwrap();

        let normalized = normalize_path_for_key(&nested.join("."));
        let direct = normalize_path_for_key(&nested);

        assert_eq!(normalized, direct);
    }

    #[test]
    fn normalize_path_for_key_uses_absolute_paths_for_relative_inputs() {
        let current_dir = std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("."));
        let normalized = normalize_path_for_key(Path::new("."));
        let expected = normalize_path_for_key(&current_dir);

        assert_eq!(normalized, expected);
    }

    #[test]
    fn normalize_key_str_strips_windows_verbatim_disk_and_unc_prefixes() {
        assert_eq!(
            normalize_key_str(r"\\?\C:\Photos\Trip\IMG_001.JPG", true),
            normalize_key_str(r"c:/photos/trip/img_001.jpg", true)
        );
        assert_eq!(
            normalize_key_str(r"\\?\UNC\MediaServer\Share\Album\photo.png", true),
            normalize_key_str(r"\\mediaserver\share\album\photo.png", true)
        );
        assert_eq!(
            normalize_key_str(r"\\?\UNC\MediaServer\Share\Album\photo.png", true),
            "//mediaserver/share/album/photo.png"
        );
        // Preserve Windows device namespace paths (volume GUIDs & GLOBALROOT).
        assert_eq!(
            normalize_key_str(r"\\?\Volume{01234567-89ab-cdef-0123-456789abcdef}\photo.png", true),
            "//?/volume{01234567-89ab-cdef-0123-456789abcdef}/photo.png"
        );
        assert_eq!(
            normalize_key_str(r"\\?\GLOBALROOT\Device\HarddiskVolume1\photo.png", true),
            "//?/globalroot/device/harddiskvolume1/photo.png"
        );
        // Trailing-slash parity on non-root paths while preserving roots.
        assert_eq!(
            normalize_key_str(r"C:\Photos\Trip\", true),
            normalize_key_str(r"C:\Photos\Trip", true)
        );
        assert_eq!(normalize_key_str(r"C:\", true), "c:/");
        assert_eq!(normalize_key_str(r"\\?\C:\", true), "c:/");
        assert_eq!(normalize_key_str("/photos/trip/", false), "/photos/trip");
        assert_eq!(normalize_key_str("/", false), "/");
    }

    #[test]
    fn lexical_normalize_collapses_cur_and_parent_segments_portably() {
        assert_eq!(
            lexical_normalize(Path::new("/tmp/album/sub/.././photo.jpg")),
            PathBuf::from("/tmp/album/photo.jpg")
        );
        assert_eq!(lexical_normalize(Path::new("/../../photo.jpg")), PathBuf::from("/photo.jpg"));
        assert_eq!(lexical_normalize(Path::new("a/b/../c/./d.png")), PathBuf::from("a/c/d.png"));
    }

    #[test]
    fn normalize_path_for_key_matches_online_and_offline_paths() {
        let dir = tempdir().unwrap();
        let canonical_root = dunce::canonicalize(dir.path()).unwrap();
        let folder = canonical_root.join("album");
        std::fs::create_dir_all(&folder).unwrap();
        let online_key = normalize_path_for_key(&folder);

        // Collapse relative `.` / `..` on non-existent child so offline fallback matches online.
        let child = folder.join("photo.jpg");
        let child_with_dots = folder.join("sub").join("..").join("photo.jpg");
        assert_eq!(normalize_path_for_key(&child), normalize_path_for_key(&child_with_dots));

        // Remove the directory so it takes the offline fallback path and compare against online key.
        std::fs::remove_dir_all(&folder).unwrap();
        let offline_key = normalize_path_for_key(&folder);
        assert_eq!(online_key, offline_key);
    }

    #[cfg(windows)]
    #[test]
    fn normalize_path_for_key_matches_verbatim_and_standard_windows_paths() {
        let dir = tempdir().unwrap();
        let canonical = dunce::canonicalize(dir.path()).unwrap();
        let standard = canonical.to_string_lossy().into_owned();
        let verbatim = format!(r"\\?\{}", standard);

        assert_eq!(
            normalize_path_for_key(Path::new(&standard)),
            normalize_path_for_key(Path::new(&verbatim))
        );

        // Long path (>= 260 chars) where dunce::canonicalize keeps \\?\ when online.
        let long_dir = canonical.join("a".repeat(80)).join("b".repeat(80)).join("c".repeat(80));
        let long_file = long_dir.join("d".repeat(60) + ".jpg");
        let verbatim_long = format!(r"\\?\{}", long_file.to_string_lossy());
        assert!(long_file.to_string_lossy().len() >= 260);
        assert_eq!(
            normalize_path_for_key(&long_file),
            normalize_path_for_key(Path::new(&verbatim_long))
        );
    }
}
