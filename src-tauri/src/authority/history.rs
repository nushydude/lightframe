//! This fixed-location history is written only after a native-approved session
//! commits. AppSettings/recent-folder labels never authorize shell launch entries.
use crate::{atomic_file::write_text_file_atomically, commands::RecentFolder};
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
    sync::Mutex,
};
use tauri::{AppHandle, Manager};

const MAX_ROOTS: usize = 64;
const MAX_BYTES: u64 = 64 * 1024;
static HISTORY_IO: Mutex<()> = Mutex::new(());

fn history_path(app: &AppHandle) -> Result<PathBuf, String> {
    Ok(app.path().app_config_dir().map_err(|e| e.to_string())?.join("native-approved-folders.json"))
}
fn read(path: &Path) -> Vec<String> {
    let Ok(file) = fs::File::open(path) else { return Vec::new() };
    let mut bytes = Vec::new();
    if file.take(MAX_BYTES + 1).read_to_end(&mut bytes).is_err() || bytes.len() as u64 > MAX_BYTES {
        return Vec::new();
    }
    let Ok(mut paths) = serde_json::from_slice::<Vec<String>>(&bytes) else { return Vec::new() };
    if paths.len() > MAX_ROOTS {
        paths.truncate(MAX_ROOTS);
    }
    paths
}
fn record(path: &Path, root: &Path) -> Result<(), String> {
    let canonical = dunce::canonicalize(root).map_err(|e| e.to_string())?;
    let mut roots = read(path);
    roots.retain(|path| super::path_key(Path::new(path)) != super::path_key(&canonical));
    roots.insert(0, canonical.to_string_lossy().into_owned());
    roots.truncate(MAX_ROOTS);
    let mut content = serde_json::to_string(&roots).map_err(|e| e.to_string())?;
    // Prune oldest entries (at tail) so the 64 KiB cap never permanently wedges
    // future folder opens when persisted paths are long.
    while content.len() as u64 > MAX_BYTES && roots.len() > 1 {
        roots.pop();
        content = serde_json::to_string(&roots).map_err(|e| e.to_string())?;
    }
    if content.len() as u64 > MAX_BYTES {
        return Err("Native folder history entry exceeds bounded size".into());
    }
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    write_text_file_atomically(path, &content, "native-folder-history")
}
pub fn record_opened_root(app: &AppHandle, snapshot: &super::Snapshot) {
    let Ok(_lock) = HISTORY_IO.lock() else { return };
    if let Err(error) =
        history_path(app).and_then(|path| record(&path, Path::new(&snapshot.folder_path)))
    {
        crate::logging::warn!(
            "authority",
            "Unable to persist native folder approval history: {error}"
        );
    }
}
fn approved_entries(roots: Vec<String>, requested: Vec<RecentFolder>) -> Vec<RecentFolder> {
    let roots: std::collections::HashSet<_> =
        roots.iter().map(|root| super::path_key(Path::new(root))).collect();
    requested
        .into_iter()
        .take(MAX_ROOTS)
        .filter_map(|folder| {
            let canonical = dunce::canonicalize(&folder.path).ok()?;
            if !canonical.is_dir() || !roots.contains(&super::path_key(&canonical)) {
                return None;
            }
            let label = canonical
                .file_name()
                .and_then(|v| v.to_str())
                .unwrap_or_else(|| canonical.to_str().unwrap_or("Folder"))
                .to_owned();
            Some(RecentFolder {
                path: canonical.to_string_lossy().into_owned(),
                label,
                opened_at: folder.opened_at,
            })
        })
        .collect()
}
pub fn jump_list_entries(
    app: &AppHandle,
    requested: Vec<RecentFolder>,
) -> Result<Option<Vec<RecentFolder>>, String> {
    let _lock = HISTORY_IO.lock().map_err(|_| "Native folder history unavailable")?;
    let roots = read(&history_path(app)?);
    if roots.is_empty() {
        return Ok(None);
    }
    let entries = approved_entries(roots, requested);
    if entries.is_empty() {
        Ok(None)
    } else {
        Ok(Some(entries))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn settings_and_renderer_labels_cannot_mint_jump_list_authority() {
        let approved = tempfile::tempdir().unwrap();
        let secret = tempfile::tempdir().unwrap();
        let store = tempfile::tempdir().unwrap();
        let path = store.path().join("approvals.json");
        record(&path, approved.path()).unwrap();
        let entries = approved_entries(
            read(&path),
            vec![
                RecentFolder {
                    path: secret.path().to_string_lossy().into_owned(),
                    label: "Photos".into(),
                    opened_at: 0,
                },
                RecentFolder {
                    path: approved.path().to_string_lossy().into_owned(),
                    label: "spoofed renderer label".into(),
                    opened_at: 0,
                },
            ],
        );
        assert_eq!(entries.len(), 1);
        assert_ne!(entries[0].label, "spoofed renderer label");
        assert_eq!(
            super::super::path_key(Path::new(&entries[0].path)),
            super::super::path_key(&dunce::canonicalize(approved.path()).unwrap())
        );
        assert_eq!(read(&path).len(), 1);
    }
    #[test]
    fn approval_history_deduplicates_and_bounds_disk_input() {
        let root = tempfile::tempdir().unwrap();
        let path = root.path().join("approvals.json");
        for _ in 0..100 {
            record(&path, root.path()).unwrap();
        }
        assert_eq!(read(&path).len(), 1);
        fs::write(&path, vec![b' '; MAX_BYTES as usize + 1]).unwrap();
        assert!(read(&path).is_empty());
        fs::write(&path, serde_json::to_vec(&vec!["x"; MAX_ROOTS + 5]).unwrap()).unwrap();
        assert_eq!(read(&path).len(), MAX_ROOTS);
    }

    #[test]
    fn approval_history_prunes_oldest_entries_instead_of_wedging_at_byte_limit() {
        let store = tempfile::tempdir().unwrap();
        let newest = tempfile::tempdir().unwrap();
        let path = store.path().join("approvals.json");

        // Pre-populate history with long entries right up to MAX_BYTES so
        // inserting one more entry exceeds 64 KiB and forces oldest-entry pruning.
        let newest_canonical = dunce::canonicalize(newest.path()).unwrap();
        let newest_serialized_len =
            serde_json::to_string(&newest_canonical.to_string_lossy()).unwrap().len() + 1;
        let long_entry = "C:/archive/".to_string() + &"segment/".repeat(250);
        let mut seeded = Vec::new();
        for index in 0..MAX_ROOTS {
            let candidate = format!("{long_entry}folder-{index:02}");
            seeded.push(candidate);
            if serde_json::to_string(&seeded).unwrap().len() as u64 > MAX_BYTES {
                seeded.pop();
                break;
            }
        }
        // Pad the final entry so that adding `newest` is guaranteed to exceed MAX_BYTES.
        let current_len = serde_json::to_string(&seeded).unwrap().len();
        let remaining = (MAX_BYTES as usize).saturating_sub(current_len);
        if remaining >= newest_serialized_len {
            let pad = remaining - newest_serialized_len + 16;
            seeded.last_mut().unwrap().push_str(&"x".repeat(pad));
        }
        let seeded_json = serde_json::to_string(&seeded).unwrap();
        assert!(seeded_json.len() as u64 <= MAX_BYTES);
        assert!(
            seeded_json.len() + newest_serialized_len > MAX_BYTES as usize,
            "seeded history must exceed MAX_BYTES once newest is added"
        );
        assert!(seeded.len() >= 2, "expected multiple seeded entries before 64 KiB limit");
        let oldest_entry = seeded.last().unwrap().clone();
        fs::write(&path, seeded_json).unwrap();

        record(&path, newest.path()).expect("recording a new folder must prune oldest entries");

        let saved_bytes = fs::read(&path).unwrap();
        assert!(saved_bytes.len() as u64 <= MAX_BYTES);
        let reloaded = read(&path);
        assert!(!reloaded.is_empty());
        assert_eq!(
            super::super::path_key(Path::new(&reloaded[0])),
            super::super::path_key(&dunce::canonicalize(newest.path()).unwrap())
        );
        assert!(!reloaded.contains(&oldest_entry), "oldest entry should have been pruned");
    }
}
