use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static UNIQUE_SIBLING_COUNTER: AtomicU64 = AtomicU64::new(0);

const MAX_SIBLING_NAME_UTF16_UNITS: usize = 255;
const MAX_SIBLING_NAME_UTF8_BYTES: usize = 255;
const MAX_SIBLING_EXTENSION_UNITS: usize = 32;
const MAX_SIBLING_LABEL_UNITS: usize = 48;

#[cfg(windows)]
use std::os::windows::ffi::OsStrExt;
#[cfg(windows)]
use windows::{
    core::PCWSTR,
    Win32::Storage::FileSystem::{ReplaceFileW, REPLACE_FILE_FLAGS},
};

#[cfg(windows)]
pub(crate) fn encode_windows_api_path(path: &Path) -> Result<Vec<u16>, String> {
    let absolute = std::path::absolute(path)
        .map_err(|error| format!("Failed to resolve Windows path '{}': {error}", path.display()))?;
    let path_wide: Vec<u16> = absolute.as_os_str().encode_wide().collect();
    let verbatim_prefix = [b'\\' as u16, b'\\' as u16, b'?' as u16, b'\\' as u16];
    let device_prefix = [b'\\' as u16, b'\\' as u16, b'.' as u16, b'\\' as u16];
    let unc_prefix = [b'\\' as u16, b'\\' as u16];

    let mut encoded =
        if path_wide.starts_with(&verbatim_prefix) || path_wide.starts_with(&device_prefix) {
            path_wide
        } else if path_wide.starts_with(&unc_prefix) {
            "\\\\?\\UNC\\".encode_utf16().chain(path_wide.into_iter().skip(2)).collect()
        } else {
            "\\\\?\\".encode_utf16().chain(path_wide).collect()
        };
    encoded.push(0);
    Ok(encoded)
}

pub(crate) fn truncate_to_limits(input: &str, max_utf16: usize, max_utf8: usize) -> &str {
    let mut utf16_used = 0usize;
    let mut end_byte = 0usize;
    for (byte_idx, ch) in input.char_indices() {
        let ch_utf16 = ch.len_utf16();
        let ch_utf8 = ch.len_utf8();
        if utf16_used + ch_utf16 > max_utf16 || byte_idx + ch_utf8 > max_utf8 {
            break;
        }
        utf16_used += ch_utf16;
        end_byte = byte_idx + ch_utf8;
    }
    &input[..end_byte]
}

pub(crate) fn short_stem_hash(stem: &str) -> String {
    let digest = Sha256::digest(stem.as_bytes());
    format!(
        "{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        digest[0], digest[1], digest[2], digest[3], digest[4], digest[5]
    )
}

fn build_sibling_file_name(
    stem: &str,
    label: &str,
    unique_suffix: u128,
    pid: u32,
    counter: u64,
    extension: &str,
) -> String {
    let safe_extension = if extension.is_empty() {
        "img"
    } else if extension.encode_utf16().count() <= MAX_SIBLING_EXTENSION_UNITS
        && extension.len() <= MAX_SIBLING_EXTENSION_UNITS
    {
        extension
    } else {
        "tmp"
    };
    let safe_label = truncate_to_limits(label, MAX_SIBLING_LABEL_UNITS, MAX_SIBLING_LABEL_UNITS);
    let suffix = format!(".{safe_label}-{unique_suffix}-{pid}-{counter}.{safe_extension}");
    let suffix_utf16 = suffix.encode_utf16().count();
    let suffix_utf8 = suffix.len();

    if stem.encode_utf16().count() + suffix_utf16 <= MAX_SIBLING_NAME_UTF16_UNITS
        && stem.len() + suffix_utf8 <= MAX_SIBLING_NAME_UTF8_BYTES
    {
        return format!("{stem}{suffix}");
    }

    let hash_part = format!("-{}", short_stem_hash(stem));
    let max_stem_utf16 =
        MAX_SIBLING_NAME_UTF16_UNITS.saturating_sub(suffix_utf16 + hash_part.len());
    let max_stem_utf8 = MAX_SIBLING_NAME_UTF8_BYTES.saturating_sub(suffix_utf8 + hash_part.len());
    let prefix = truncate_to_limits(stem, max_stem_utf16, max_stem_utf8);
    format!("{prefix}{hash_part}{suffix}")
}

fn path_slot_is_free(path: &Path) -> bool {
    fs::symlink_metadata(path).is_err()
}

pub(crate) fn build_unique_sibling_path(
    source_path: &Path,
    label: &str,
) -> Result<PathBuf, String> {
    let parent_dir = source_path
        .parent()
        .ok_or_else(|| "Source path must include a parent directory".to_string())?;
    let stem = source_path
        .file_stem()
        .and_then(|value| value.to_str())
        .ok_or_else(|| "Source file name is invalid".to_string())?;
    let extension = source_path.extension().and_then(|value| value.to_str()).unwrap_or("img");
    let pid = std::process::id();
    let unique_suffix = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();

    loop {
        let counter = UNIQUE_SIBLING_COUNTER.fetch_add(1, Ordering::Relaxed);
        let file_name =
            build_sibling_file_name(stem, label, unique_suffix, pid, counter, extension);
        let candidate = parent_dir.join(file_name);
        if path_slot_is_free(&candidate) {
            return Ok(candidate);
        }
    }
}

pub(crate) fn write_text_file_atomically(
    path: &Path,
    content: &str,
    label: &str,
) -> Result<(), String> {
    let parent_dir =
        path.parent().ok_or_else(|| format!("{} path must include a parent directory", label))?;
    fs::create_dir_all(parent_dir)
        .map_err(|error| format!("Failed to create {} directory: {}", label, error))?;

    let temp_label = format!("lightframe-{}", label);
    let (temp_path, mut temp_file) = loop {
        let candidate = build_unique_sibling_path(path, &temp_label)?;
        match OpenOptions::new().write(true).create_new(true).open(&candidate) {
            Ok(file) => break (candidate, file),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => {
                return Err(format!("Failed to create temporary {} file: {}", label, error));
            }
        }
    };

    let write_result = (|| -> std::io::Result<()> {
        temp_file.write_all(content.as_bytes())?;
        temp_file.sync_all()
    })();
    drop(temp_file);
    if let Err(error) = write_result {
        let _ = fs::remove_file(&temp_path);
        return Err(format!("Failed to write temporary {} file: {}", label, error));
    }

    if fs::symlink_metadata(path).is_ok() {
        replace_file_safely_with_label(&temp_path, path, label)
    } else {
        fs::rename(&temp_path, path).map_err(|error| {
            let _ = fs::remove_file(&temp_path);
            format!("Failed to finalize {} file: {}", label, error)
        })
    }
}

pub(crate) fn replace_file_safely(temp_path: &Path, destination_path: &Path) -> Result<(), String> {
    replace_file_safely_with_label(temp_path, destination_path, "image")
}

#[cfg(windows)]
fn finalize_windows_replace_with<'a, R>(
    replace_result: Result<(), String>,
    temp_path: &Path,
    destination_path: &Path,
    backup_path: &'a Path,
    label: &str,
    remove_backup: R,
) -> Result<(), String>
where
    R: FnOnce(&'a Path) -> std::io::Result<()>,
{
    match replace_result {
        Ok(()) => {
            // `ReplaceFileW` has already atomically committed the new destination.
            // Never report failure to the caller if deleting the temporary recovery backup fails.
            if let Err(error) = remove_backup(backup_path) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    crate::logging::warn!(
                        "atomic_file",
                        "Replaced {} file but failed to clear recovery backup '{}': {}",
                        label,
                        crate::logging::redact_path(backup_path),
                        error
                    );
                }
            }
            Ok(())
        }
        Err(error) => {
            let destination_exists = fs::symlink_metadata(destination_path).is_ok();
            let backup_exists = fs::symlink_metadata(backup_path).is_ok();
            let temp_exists = fs::symlink_metadata(temp_path).is_ok();

            if destination_exists {
                if temp_exists {
                    let _ = fs::remove_file(temp_path);
                }
                if backup_exists {
                    let _ = fs::remove_file(backup_path);
                }
                return Err(format!("Failed to replace {label} file: {error}"));
            }

            if backup_exists {
                return match fs::rename(backup_path, destination_path) {
                    Ok(()) => {
                        if temp_exists {
                            let _ = fs::remove_file(temp_path);
                        }
                        Err(format!("Failed to replace {label} file: {error}"))
                    }
                    Err(recovery_error) => Err(format!(
                        "Failed to replace {label} file: {error}; failed to restore a live destination: {recovery_error}"
                    )),
                };
            }

            if temp_exists {
                return match fs::rename(temp_path, destination_path) {
                    Ok(()) => {
                        crate::logging::warn!(
                            "atomic_file",
                            "ReplaceFileW failed for {} ({}) while destination was absent; promoted replacement via fallback rename",
                            label,
                            error
                        );
                        Ok(())
                    }
                    Err(rename_error) => {
                        let _ = fs::remove_file(temp_path);
                        Err(format!(
                            "Failed to replace {label} file: {error}; fallback rename also failed: {rename_error}"
                        ))
                    }
                };
            }

            Err(format!(
                "Failed to replace {label} file: {error}; failed to restore a live destination: no replacement file survived"
            ))
        }
    }
}

fn replace_file_safely_with_label(
    temp_path: &Path,
    destination_path: &Path,
    label: &str,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        let backup_path = build_unique_sibling_path(destination_path, "lightframe-replace-backup")?;
        let destination_wide = encode_windows_api_path(destination_path)?;
        let temp_wide = encode_windows_api_path(temp_path)?;
        let backup_wide = encode_windows_api_path(&backup_path)?;
        // SAFETY: all three paths are null-terminated UTF-16 buffers that remain alive for the
        // duration of the call, and the reserved pointer parameters are required to be null.
        let replace_result = unsafe {
            ReplaceFileW(
                PCWSTR(destination_wide.as_ptr()),
                PCWSTR(temp_wide.as_ptr()),
                PCWSTR(backup_wide.as_ptr()),
                REPLACE_FILE_FLAGS(0),
                None,
                None,
            )
        }
        .map_err(|error| error.to_string());

        finalize_windows_replace_with(
            replace_result,
            temp_path,
            destination_path,
            &backup_path,
            label,
            fs::remove_file,
        )
    }

    #[cfg(not(windows))]
    {
        fs::rename(temp_path, destination_path)
            .map_err(|error| format!("Failed to replace {} file: {}", label, error))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn atomic_text_write_replaces_existing_content() {
        let dir = tempdir().unwrap();
        let path = dir.path().join("state.json");
        fs::write(&path, "old").unwrap();

        write_text_file_atomically(&path, "new", "test state").unwrap();

        assert_eq!(fs::read_to_string(path).unwrap(), "new");
    }

    #[test]
    fn build_unique_sibling_path_clamps_and_hashes_long_stems_within_ntfs_limits() {
        let dir = tempdir().unwrap();
        let stem_a = format!("{}_tail_alpha", "ComfyUI_prompt_token_".repeat(12));
        let stem_b = format!("{}_tail_beta", "ComfyUI_prompt_token_".repeat(12));
        assert!(stem_a.len() > 240);

        let path_a = dir.path().join(format!("{stem_a}.png"));
        let path_b = dir.path().join(format!("{stem_b}.png"));

        let sibling_a = build_unique_sibling_path(&path_a, "lightframe-replace-backup").unwrap();
        let sibling_b = build_unique_sibling_path(&path_b, "lightframe-replace-backup").unwrap();

        let name_a = sibling_a.file_name().unwrap().to_str().unwrap();
        let name_b = sibling_b.file_name().unwrap().to_str().unwrap();
        assert!(
            name_a.encode_utf16().count() <= MAX_SIBLING_NAME_UTF16_UNITS,
            "UTF-16 length {} exceeded 255: {name_a}",
            name_a.encode_utf16().count()
        );
        assert!(name_a.len() <= MAX_SIBLING_NAME_UTF8_BYTES);
        assert!(name_a.ends_with(".png"));
        assert!(name_b.encode_utf16().count() <= MAX_SIBLING_NAME_UTF16_UNITS);
        assert!(name_b.ends_with(".png"));

        // Distinct tails on shared long prefixes produce distinct stem hashes.
        let hash_a = short_stem_hash(&stem_a);
        let hash_b = short_stem_hash(&stem_b);
        assert_ne!(hash_a, hash_b);
        assert!(name_a.contains(&hash_a));
        assert!(name_b.contains(&hash_b));

        // Surrogate-pair Unicode stems (2 UTF-16 units / 4 UTF-8 bytes per char) stay within limits.
        let emoji_stem = "📷".repeat(120);
        let emoji_path = dir.path().join(format!("{emoji_stem}.jpg"));
        let emoji_sibling =
            build_unique_sibling_path(&emoji_path, "lightframe-replace-backup").unwrap();
        let emoji_name = emoji_sibling.file_name().unwrap().to_str().unwrap();
        assert!(emoji_name.encode_utf16().count() <= MAX_SIBLING_NAME_UTF16_UNITS);
        assert!(emoji_name.len() <= MAX_SIBLING_NAME_UTF8_BYTES);
        assert!(emoji_name.ends_with(".jpg"));
    }

    #[test]
    fn atomic_text_write_succeeds_for_near_limit_filename_stem() {
        let dir = tempdir().unwrap();
        let long_stem = "a".repeat(230);
        let path = dir.path().join(format!("{long_stem}.xmp"));

        write_text_file_atomically(&path, "v1", "xmp-sidecar").unwrap();
        write_text_file_atomically(&path, "v2", "xmp-sidecar").unwrap();

        assert_eq!(fs::read_to_string(&path).unwrap(), "v2");
    }

    #[cfg(unix)]
    #[test]
    fn build_unique_sibling_path_skips_dangling_symlink_collision() {
        let dir = tempdir().unwrap();
        let source = dir.path().join("photo.jpg");
        fs::write(&source, b"jpg").unwrap();

        // Pre-create a dangling symlink and verify the slot check detects it while exists() does not.
        let dangling = dir.path().join("dangling.jpg");
        std::os::unix::fs::symlink(dir.path().join("missing-target"), &dangling).unwrap();
        assert!(!dangling.exists());
        assert!(!path_slot_is_free(&dangling));

        let sibling = build_unique_sibling_path(&source, "lightframe-rotate").unwrap();
        assert!(path_slot_is_free(&sibling));
    }

    #[cfg(windows)]
    #[test]
    fn windows_replacement_does_not_leave_staged_backups() {
        let dir = tempdir().unwrap();
        let destination = dir.path().join("state.json");
        let replacement = dir.path().join("replacement.json");
        fs::write(&destination, "old").unwrap();
        fs::write(&replacement, "new").unwrap();

        replace_file_safely(&replacement, &destination).unwrap();

        assert_eq!(fs::read_to_string(destination).unwrap(), "new");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[cfg(windows)]
    #[test]
    fn windows_replacement_returns_ok_when_committed_but_backup_cleanup_fails() {
        let dir = tempdir().unwrap();
        let destination = dir.path().join("state.json");
        let replacement = dir.path().join("replacement.json");
        let backup = dir.path().join("state.backup.json");
        fs::write(&destination, "new").unwrap();
        fs::write(&backup, "old").unwrap();

        let result = finalize_windows_replace_with(
            Ok(()),
            &replacement,
            &destination,
            &backup,
            "state",
            |_| Err(std::io::Error::new(std::io::ErrorKind::PermissionDenied, "AV scanner lock")),
        );

        assert!(
            result.is_ok(),
            "committed replacement must not fail on backup cleanup: {result:?}"
        );
        assert_eq!(fs::read_to_string(&destination).unwrap(), "new");
    }

    #[cfg(windows)]
    #[test]
    fn windows_replacement_error_restores_backup_and_cleans_temp() {
        let dir = tempdir().unwrap();
        let destination = dir.path().join("state.json");
        let replacement = dir.path().join("replacement.json");
        let backup = dir.path().join("state.backup.json");
        fs::write(&backup, "original").unwrap();
        fs::write(&replacement, "new").unwrap();

        let err = finalize_windows_replace_with(
            Err("simulated ReplaceFileW failure".to_string()),
            &replacement,
            &destination,
            &backup,
            "state",
            fs::remove_file,
        )
        .unwrap_err();

        assert!(err.contains("simulated ReplaceFileW failure"), "{err}");
        assert_eq!(fs::read_to_string(&destination).unwrap(), "original");
        assert!(!backup.exists());
        assert!(!replacement.exists());
    }

    #[cfg(windows)]
    #[test]
    fn windows_replacement_error_promotes_temp_when_destination_disappeared() {
        let dir = tempdir().unwrap();
        let destination = dir.path().join("state.json");
        let replacement = dir.path().join("replacement.json");
        let backup = dir.path().join("state.backup.json");
        fs::write(&replacement, "new").unwrap();

        let result = finalize_windows_replace_with(
            Err("ERROR_FILE_NOT_FOUND".to_string()),
            &replacement,
            &destination,
            &backup,
            "state",
            fs::remove_file,
        );

        assert!(result.is_ok(), "fallback rename promotion should succeed: {result:?}");
        assert_eq!(fs::read_to_string(&destination).unwrap(), "new");
        assert!(!replacement.exists());
    }

    #[cfg(windows)]
    #[test]
    fn windows_replacement_supports_extended_length_paths() {
        let dir = tempdir().unwrap();
        let mut nested = dir.path().to_path_buf();
        for index in 0..6 {
            nested.push(format!("segment-{index}-abcdefghijklmnopqrstuvwxyz0123456789"));
        }
        fs::create_dir_all(&nested).unwrap();
        let destination = nested.join("state.json");
        let replacement = nested.join("replacement.json");
        assert!(destination.as_os_str().encode_wide().count() > 260);
        fs::write(&destination, "old").unwrap();
        fs::write(&replacement, "new").unwrap();

        replace_file_safely(&replacement, &destination).unwrap();

        assert_eq!(fs::read_to_string(destination).unwrap(), "new");
    }
}
