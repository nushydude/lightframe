//! Renderer paths are display data. Only native user selections create authority.
//! Sessions are main-owned, with read-only access for the fixed secondary window.
pub mod commands;
pub mod history;
#[cfg(test)]
mod tests;
use crate::commands::{
    image_file_from_metadata, image_file_from_path, is_supported_image_path, ImageFile,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    path::{Component, Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex, MutexGuard, RwLock,
    },
    time::{Duration, Instant},
};

const LIFETIME: Duration = Duration::from_secs(24 * 60 * 60);
const MAX_GRANTS: usize = 64;
const MAX_DELETED_UNDO_ENTRIES: usize = 16;
const MAX_CAPTION_SEARCH_FILES: usize = 2_000;
const MAX_CAPTION_FILE_BYTES: u64 = 16 * 1024;

fn id() -> String {
    uuid::Uuid::new_v4().to_string()
}
fn error(code: &str) -> String {
    format!("AUTHORITY_{code}")
}
pub fn main_only(window: &str) -> Result<(), String> {
    if window == "main" {
        Ok(())
    } else {
        Err(error("WINDOW_DENIED"))
    }
}
pub(crate) fn path_key(path: &Path) -> PathBuf {
    #[cfg(windows)]
    {
        use std::ffi::OsString;
        use std::os::windows::ffi::{OsStrExt, OsStringExt};
        use std::path::Prefix;

        // Normalize Windows verbatim disk (`\\?\C:\...`) and verbatim UNC
        // (`\\?\UNC\server\share\...`) prefixes to standard `C:\...` and
        // `\\server\share\...` so >= 260-char canonicalized paths match
        // standard roots and sidecars, while preserving device volume GUIDs
        // (`\\?\Volume{...}\`).
        let wide: Vec<u16> = path.as_os_str().encode_wide().collect();
        let (prefix_replacement, slice_start): (&[u16], usize) = match path.components().next() {
            Some(Component::Prefix(prefix)) => match prefix.kind() {
                Prefix::VerbatimDisk(_) if wide.len() >= 4 => (&[], 4),
                Prefix::VerbatimUNC(_, _) if wide.len() >= 8 => {
                    const UNC_PREFIX: [u16; 2] = [b'\\' as u16, b'\\' as u16];
                    (&UNC_PREFIX, 8)
                }
                _ => (&[], 0),
            },
            _ => (&[], 0),
        };

        // Preserve native UTF-16, including unpaired surrogates, while folding
        // case. PathBuf comparisons supply Windows separator/component rules.
        let mut folded = Vec::with_capacity(prefix_replacement.len() + wide.len() - slice_start);
        folded.extend_from_slice(prefix_replacement);
        for character in char::decode_utf16(wide[slice_start..].iter().copied()) {
            match character {
                Ok(character) => {
                    for lowercase in character.to_lowercase() {
                        folded.extend_from_slice(lowercase.encode_utf16(&mut [0; 2]));
                    }
                }
                Err(error) => folded.push(error.unpaired_surrogate()),
            }
        }
        PathBuf::from(OsString::from_wide(&folded))
    }
    #[cfg(not(windows))]
    {
        // A Unix backslash is a filename character, not a separator. Retain
        // native bytes rather than lossy Unicode or Windows-style rewriting.
        path.to_path_buf()
    }
}
pub(crate) fn contained(root: &Path, path: &Path) -> bool {
    path_key(path).starts_with(path_key(root))
}
fn canonical(path: &Path) -> Result<PathBuf, String> {
    #[cfg(test)]
    CANONICAL_CALLS.with(|calls| calls.set(calls.get() + 1));
    dunce::canonicalize(path).map_err(|_| error("PATH_UNAVAILABLE"))
}
#[cfg(test)]
thread_local! { static CANONICAL_CALLS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) }; }
fn directory(path: &Path) -> Result<PathBuf, String> {
    let path = canonical(path)?;
    if !path.is_dir() {
        return Err(error("NOT_DIRECTORY"));
    }
    Ok(path)
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum FolderDeltaChangeKind {
    Added,
    Removed,
    Modified,
    Renamed,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FolderDeltaChange {
    pub kind: FolderDeltaChangeKind,
    pub path: String,
    pub old_path: Option<String>,
}

enum VerifiedDeltaOp {
    Remove(PathBuf),
    Upsert { key: PathBuf, path: PathBuf, metadata: ImageFile, preserve_existing_id: bool },
}

#[derive(Debug, Clone, Serialize)]
pub struct SessionImage {
    #[serde(flatten)]
    pub image: ImageFile,
    pub image_id: String,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Snapshot {
    #[serde(skip)]
    pub(crate) index_revision: (u64, u64),
    pub session_id: String,
    pub folder_path: String,
    pub images: Vec<SessionImage>,
    pub selected_image_id: Option<String>,
    pub needs_refresh: bool,
}
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoredImageSnapshot {
    pub snapshot: Snapshot,
    pub restored_path: String,
}
#[derive(Debug, Clone)]
struct DeletedUndoEntry {
    original_path: PathBuf,
    #[allow(dead_code)]
    deleted_at_secs: i64,
}
struct Session {
    id: String,
    root: PathBuf,
    images: HashMap<String, ImageRecord>,
    created: Instant,
    used: Instant,
    selected: Option<String>,
    complete: bool,
    lifetime: Duration,
    open_generation: u64,
    refresh_generation: u64,
    refresh_ticket: u64,
    prior_image_ids: Option<HashMap<PathBuf, String>>,
    deleted_undo_stack: Vec<DeletedUndoEntry>,
}
struct ImageRecord {
    path: PathBuf,
    source_metadata: ImageFile,
}
#[derive(Clone)]
enum GrantKind {
    Directory,
    Output(String),
    Editor,
}
struct Grant {
    path: PathBuf,
    kind: GrantKind,
    created: Instant,
    fingerprint: Option<(u64, Option<std::time::SystemTime>)>,
    lifetime: Duration,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GrantSnapshot {
    pub grant_id: String,
    pub path: String,
}
#[derive(Clone, Default)]
pub struct Authority {
    inner: Arc<Mutex<Registry>>,
    operation: Arc<RwLock<()>>,
    open_generation: Arc<AtomicU64>,
    native_busy: Arc<AtomicBool>,
}
pub struct NativeDialogGuard(Arc<AtomicBool>);
impl Drop for NativeDialogGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}
#[derive(Default)]
struct Registry {
    session: Option<Session>,
    grants: HashMap<String, Grant>,
    pending_drop: Option<NativeDrop>,
    startup_taken: bool,
}
pub struct NativeDrop {
    pub path: PathBuf,
    pub generation: u64,
}
impl Authority {
    // Identity lookup only. Paths are internal routing data until the worker
    // validates them under the operation lease immediately before filesystem IO.
    fn resolve_images(
        &self,
        window: &str,
        session_id: &str,
        image_ids: &[String],
        write: bool,
    ) -> Result<(PathBuf, Vec<PathBuf>), String> {
        let mut registry = self.lock()?;
        let session = active_identity(&mut registry, window, session_id, write)?;
        let paths = image_ids
            .iter()
            .map(|image_id| {
                session
                    .images
                    .get(image_id)
                    .map(|record| record.path.clone())
                    .ok_or_else(|| error("IMAGE_DENIED"))
            })
            .collect::<Result<Vec<_>, _>>()?;
        Ok((session.root.clone(), paths))
    }
    pub fn write_approved_output(
        &self,
        window: &str,
        grant: &str,
        name: &str,
        content: &[u8],
    ) -> Result<(), String> {
        let _operation = self.operation.read().map_err(|_| error("UNAVAILABLE"))?;
        let target = self.destination(window, grant, Some(name), false)?;
        let result = fs::write(target, content).map_err(|error| error.to_string());
        if result.is_ok() {
            self.consume_output_grant(window, grant);
        }
        result
    }
    pub fn consume_output_grant(&self, window: &str, grant_id: &str) {
        if main_only(window).is_err() {
            return;
        }
        if let Ok(mut registry) = self.lock() {
            if registry
                .grants
                .get(grant_id)
                .is_some_and(|grant| matches!(grant.kind, GrantKind::Output(_)))
            {
                registry.grants.remove(grant_id);
            }
        }
    }
    pub fn begin_native(&self, window: &str) -> Result<NativeDialogGuard, String> {
        main_only(window)?;
        self.native_busy
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .map_err(|_| error("NATIVE_BUSY"))?;
        Ok(NativeDialogGuard(self.native_busy.clone()))
    }
    fn lock(&self) -> Result<MutexGuard<'_, Registry>, String> {
        self.inner.lock().map_err(|_| error("UNAVAILABLE"))
    }
    #[cfg(test)]
    pub fn open(&self, window: &str, selected: &Path, folder: bool) -> Result<Snapshot, String> {
        self.open_candidates(window, selected, folder, None)
    }
    #[cfg(test)]
    pub fn open_candidates(
        &self,
        window: &str,
        selected: &Path,
        folder: bool,
        candidates: Option<Vec<PathBuf>>,
    ) -> Result<Snapshot, String> {
        let generation = self.begin_open(window)?;
        self.open_at(window, selected, folder, candidates, generation)
    }
    pub fn begin_open(&self, window: &str) -> Result<u64, String> {
        main_only(window)?;
        Ok(self.open_generation.fetch_add(1, Ordering::SeqCst) + 1)
    }
    pub fn open_at(
        &self,
        window: &str,
        selected: &Path,
        folder: bool,
        candidates: Option<Vec<PathBuf>>,
        generation: u64,
    ) -> Result<Snapshot, String> {
        main_only(window)?;
        if self.open_generation.load(Ordering::SeqCst) != generation {
            return Err(error("OPEN_SUPERSEDED"));
        }
        let selected = canonical(selected)?;
        if !folder && (!selected.is_file() || !is_supported_image_path(&selected)) {
            return Err(error("NOT_IMAGE"));
        }
        let root = directory(if folder {
            &selected
        } else {
            selected.parent().ok_or_else(|| error("NOT_IMAGE"))?
        })?;
        let now = Instant::now();
        let mut session = Session {
            id: id(),
            root,
            images: HashMap::new(),
            created: now,
            used: now,
            selected: None,
            complete: false,
            lifetime: LIFETIME,
            open_generation: generation,
            refresh_generation: generation,
            refresh_ticket: 0,
            prior_image_ids: None,
            deleted_undo_stack: Vec::new(),
        };
        let selected_image = if folder { None } else { Some(selected.as_path()) };
        let snapshot = if let Some(mut candidates) = candidates {
            if !folder {
                candidates.push(selected.clone());
            }
            populate(&mut session, candidates, selected_image)?;
            snapshot(&session)?
        } else {
            scan(&mut session, selected_image)?
        };
        let _operation = self.operation.write().map_err(|_| error("UNAVAILABLE"))?;
        validate_root(&session.root)?;
        let mut registry = self.lock()?;
        if self.open_generation.load(Ordering::SeqCst) != generation {
            return Err(error("OPEN_SUPERSEDED"));
        }
        registry.session = Some(session);
        registry.pending_drop = None;
        // Replacing a folder revokes its writes/editor choices as well as image identities.
        registry.grants.clear();
        Ok(snapshot)
    }
    pub fn snapshot(
        &self,
        window: &str,
        session_id: &str,
        refresh: bool,
    ) -> Result<Snapshot, String> {
        if !refresh {
            let mut result = {
                let _operation = self.operation.read().map_err(|_| error("UNAVAILABLE"))?;
                let mut registry = self.lock()?;
                collect_snapshot(active(&mut registry, window, session_id, false)?)
            };
            sort_snapshot(&mut result);
            return Ok(result);
        }
        main_only(window)?;
        let mut candidate = self.begin_refresh(window, session_id)?;
        let result = scan(&mut candidate, None)?;
        self.commit_refresh(window, candidate)?;
        Ok(result)
    }
    fn begin_refresh(&self, window: &str, session_id: &str) -> Result<Session, String> {
        let _operation = self.operation.read().map_err(|_| error("UNAVAILABLE"))?;
        let mut registry = self.lock()?;
        let session = active(&mut registry, window, session_id, true)?;
        session.refresh_ticket = session.refresh_ticket.wrapping_add(1);
        session.refresh_generation = self.open_generation.load(Ordering::SeqCst);
        Ok(Session {
            id: session.id.clone(),
            root: session.root.clone(),
            images: HashMap::new(),
            created: session.created,
            used: session.used,
            selected: session.selected.clone(),
            complete: session.complete,
            lifetime: session.lifetime,
            open_generation: session.open_generation,
            refresh_generation: session.refresh_generation,
            refresh_ticket: session.refresh_ticket,
            prior_image_ids: Some(
                session
                    .images
                    .iter()
                    .map(|(id, record)| (path_key(&record.path), id.clone()))
                    .collect(),
            ),
            deleted_undo_stack: Vec::new(),
        })
    }
    fn commit_refresh(&self, window: &str, candidate: Session) -> Result<(), String> {
        let _operation = self.operation.write().map_err(|_| error("UNAVAILABLE"))?;
        let mut registry = self.lock()?;
        let session = active(&mut registry, window, &candidate.id, true)?;
        if session.refresh_ticket != candidate.refresh_ticket
            || self.open_generation.load(Ordering::SeqCst) != candidate.refresh_generation
        {
            return Err(error("OPEN_SUPERSEDED"));
        }
        session.images = candidate.images;
        session.selected = candidate.selected;
        session.complete = candidate.complete;
        Ok(())
    }
    pub fn apply_delta(
        &self,
        window: &str,
        session_id: &str,
        changes: &[FolderDeltaChange],
    ) -> Result<Snapshot, String> {
        main_only(window)?;
        let (root, refresh_ticket, refresh_generation) = {
            let _operation = self.operation.read().map_err(|_| error("UNAVAILABLE"))?;
            let mut registry = self.lock()?;
            let session = active(&mut registry, window, session_id, true)?;
            session.refresh_ticket = session.refresh_ticket.wrapping_add(1);
            session.refresh_generation = self.open_generation.load(Ordering::SeqCst);
            (session.root.clone(), session.refresh_ticket, session.refresh_generation)
        };

        let root_key = path_key(&root);
        let mut verified_ops = Vec::with_capacity(changes.len());
        for change in changes {
            match change.kind {
                FolderDeltaChangeKind::Removed => {
                    if let Some(key) =
                        verify_delta_path_for_removal(&root, &root_key, &change.path)?
                    {
                        verified_ops.push(VerifiedDeltaOp::Remove(key));
                    }
                }
                FolderDeltaChangeKind::Added | FolderDeltaChangeKind::Modified => {
                    if let Some(op) =
                        verify_delta_path_for_upsert(&root, &root_key, &change.path, true)?
                    {
                        verified_ops.push(op);
                    }
                }
                FolderDeltaChangeKind::Renamed => {
                    let old_path =
                        change.old_path.as_deref().ok_or_else(|| error("INVALID_DELTA"))?;
                    if let Some(old_key) =
                        verify_delta_path_for_removal(&root, &root_key, old_path)?
                    {
                        verified_ops.push(VerifiedDeltaOp::Remove(old_key));
                    }
                    if let Some(op) =
                        verify_delta_path_for_upsert(&root, &root_key, &change.path, false)?
                    {
                        verified_ops.push(op);
                    }
                }
            }
        }

        let mut result = {
            let _operation = self.operation.write().map_err(|_| error("UNAVAILABLE"))?;
            let mut registry = self.lock()?;
            let session = active(&mut registry, window, session_id, true)?;
            if session.refresh_ticket != refresh_ticket
                || self.open_generation.load(Ordering::SeqCst) != refresh_generation
            {
                return Err(error("OPEN_SUPERSEDED"));
            }

            let mut id_by_key: HashMap<PathBuf, String> = session
                .images
                .iter()
                .map(|(image_id, record)| (path_key(&record.path), image_id.clone()))
                .collect();

            for op in verified_ops {
                match op {
                    VerifiedDeltaOp::Remove(key) => {
                        if let Some(old_id) = id_by_key.remove(&key) {
                            session.images.remove(&old_id);
                        }
                    }
                    VerifiedDeltaOp::Upsert { key, path, metadata, preserve_existing_id } => {
                        let image_id = if preserve_existing_id {
                            if let Some(existing_id) = id_by_key.get(&key) {
                                existing_id.clone()
                            } else {
                                let fresh_id = id();
                                id_by_key.insert(key, fresh_id.clone());
                                fresh_id
                            }
                        } else {
                            if let Some(old_id) = id_by_key.remove(&key) {
                                session.images.remove(&old_id);
                            }
                            let fresh_id = id();
                            id_by_key.insert(key, fresh_id.clone());
                            fresh_id
                        };
                        session
                            .images
                            .insert(image_id, ImageRecord { path, source_metadata: metadata });
                    }
                }
            }

            if session
                .selected
                .as_ref()
                .is_some_and(|selected| !session.images.contains_key(selected))
            {
                session.selected = None;
            }
            collect_snapshot(session)
        };

        sort_snapshot(&mut result);
        Ok(result)
    }
    pub fn close(&self, window: &str, session_id: &str) -> Result<(), String> {
        self.close_with_policy(window, session_id, false)
    }
    pub fn discard(&self, window: &str, session_id: &str) -> Result<(), String> {
        self.close_with_policy(window, session_id, true)
    }
    fn close_with_policy(
        &self,
        window: &str,
        session_id: &str,
        discard_only: bool,
    ) -> Result<(), String> {
        main_only(window)?;
        let _operation = self.operation.write().map_err(|_| error("UNAVAILABLE"))?;
        let mut registry = self.lock()?;
        let closed_generation = active(&mut registry, window, session_id, true)?.open_generation;
        registry.session = None;
        registry.grants.clear();
        if !discard_only
            || registry
                .pending_drop
                .as_ref()
                .is_none_or(|drop| drop.generation <= closed_generation)
        {
            registry.pending_drop = None;
        }
        if discard_only {
            // A stale renderer response may still name the active old session
            // while a newer picker/drop is pending. Revoke only that session.
            let _ = self.open_generation.compare_exchange(
                closed_generation,
                closed_generation.wrapping_add(1),
                Ordering::SeqCst,
                Ordering::SeqCst,
            );
        } else {
            self.open_generation.fetch_add(1, Ordering::SeqCst);
        }
        Ok(())
    }
    /// Non-blocking immediate invalidation for `CloseRequested`: bumps
    /// `open_generation` and clears active session/grants/pending drop under
    /// `self.inner` without blocking on in-flight `operation.read()` leases.
    pub fn begin_revoke_window(&self, window: &str) {
        if window != "main" {
            return;
        }
        self.open_generation.fetch_add(1, Ordering::SeqCst);
        if let Ok(mut registry) = self.lock() {
            registry.session = None;
            registry.grants.clear();
            registry.pending_drop = None;
        }
    }

    /// Blocks until all in-flight `operation.read()` leases have released.
    /// Safe to invoke on a background teardown thread after `begin_revoke_window`.
    pub fn drain_operations(&self) {
        drop(self.operation.write());
    }

    #[cfg(test)]
    pub fn revoke_window(&self, window: &str) {
        if window != "main" {
            return;
        }
        self.begin_revoke_window(window);
        self.drain_operations();
    }
    pub fn image(
        &self,
        window: &str,
        session_id: &str,
        image_id: &str,
        write: bool,
    ) -> Result<PathBuf, String> {
        let (root, paths) = self.resolve_images(window, session_id, &[image_id.into()], write)?;
        validate_root(&root)?;
        validate_image(&root, &paths[0])
    }
    /// Runs `work` on a validated read-only session image path while holding the
    /// `operation` read lease so session revocation cannot race the file read.
    pub(crate) fn with_authorized_image<T>(
        &self,
        window: &str,
        session_id: &str,
        image_id: &str,
        work: impl FnOnce(&Path) -> Result<T, String>,
    ) -> Result<T, String> {
        let _lock = self.operation.read().map_err(|_| error("UNAVAILABLE"))?;
        let (root, paths) = self.resolve_images(window, session_id, &[image_id.into()], false)?;
        validate_root(&root)?;
        let path = validate_source(&root, &paths[0])?;
        work(&path)
    }
    /// O(1) read-only single-image lookup for synchronized projector updates, avoiding
    /// cloning and sorting the entire folder catalog for every window sync.
    pub fn session_image(
        &self,
        window: &str,
        session_id: &str,
        image_id: &str,
    ) -> Result<SessionImage, String> {
        let _operation = self.operation.read().map_err(|_| error("UNAVAILABLE"))?;
        let (root, image) = {
            let mut registry = self.lock()?;
            let session = active(&mut registry, window, session_id, false)?;
            let record = session.images.get(image_id).ok_or_else(|| error("IMAGE_DENIED"))?;
            (
                session.root.clone(),
                SessionImage {
                    image: record.source_metadata.clone(),
                    image_id: image_id.to_owned(),
                },
            )
        };
        validate_root(&root)?;
        Ok(image)
    }
    /// Bulk read-only image path resolution for AI pipelines. Locks the session
    /// once, validates the root once, and validates each source image path without
    /// cloning/sorting a `Snapshot` or probing sidecar files.
    pub(crate) fn resolve_session_image_paths(
        &self,
        window: &str,
        session_id: &str,
        image_ids: Option<&[String]>,
    ) -> Result<Vec<PathBuf>, String> {
        main_only(window)?;
        let _operation = self.operation.read().map_err(|_| error("UNAVAILABLE"))?;
        let (root, stored_paths) = {
            let mut registry = self.lock()?;
            let session = active(&mut registry, window, session_id, false)?;
            let paths: Vec<PathBuf> = match image_ids {
                Some(ids) if !ids.is_empty() => ids
                    .iter()
                    .filter_map(|id| session.images.get(id).map(|record| record.path.clone()))
                    .collect(),
                _ => session.images.values().map(|record| record.path.clone()).collect(),
            };
            (session.root.clone(), paths)
        };
        validate_root(&root)?;
        let mut resolved = Vec::with_capacity(stored_paths.len());
        for stored in stored_paths {
            if let Ok(current) = validate_source(&root, &stored) {
                resolved.push(current);
            }
        }
        Ok(resolved)
    }
    pub fn root(&self, window: &str, session_id: &str) -> Result<PathBuf, String> {
        let mut registry = self.lock()?;
        Ok(active(&mut registry, window, session_id, true)?.root.clone())
    }
    pub fn record_deleted_image(
        &self,
        window: &str,
        session_id: &str,
        path: PathBuf,
    ) -> Result<(), String> {
        main_only(window)?;
        let mut registry = self.lock()?;
        let session = active_identity(&mut registry, window, session_id, true)?;
        let deleted_at_secs = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs() as i64;
        session.deleted_undo_stack.push(DeletedUndoEntry { original_path: path, deleted_at_secs });
        if session.deleted_undo_stack.len() > MAX_DELETED_UNDO_ENTRIES {
            let excess = session.deleted_undo_stack.len() - MAX_DELETED_UNDO_ENTRIES;
            session.deleted_undo_stack.drain(0..excess);
        }
        Ok(())
    }
    pub fn restore_last_deleted(
        &self,
        window: &str,
        session_id: &str,
    ) -> Result<Option<RestoredImageSnapshot>, String> {
        main_only(window)?;
        let (entry, root, root_key, open_generation) = {
            let _operation = self.operation.read().map_err(|_| error("UNAVAILABLE"))?;
            let mut registry = self.lock()?;
            let session = active(&mut registry, window, session_id, true)?;
            let Some(entry) = session.deleted_undo_stack.pop() else {
                return Ok(None);
            };
            let root = session.root.clone();
            let root_key = path_key(&root);
            (entry, root, root_key, session.open_generation)
        };

        let raw_target = entry.original_path.to_string_lossy().into_owned();
        verify_missing_direct_child_key(&root_key, &raw_target)?;
        if fs::symlink_metadata(&entry.original_path).is_ok() {
            return Err("A file already exists at the original path".to_string());
        }

        restore_from_recycle_bin(&entry.original_path)?;

        let restored = canonical(&entry.original_path)?;
        if !is_direct_child_of_root(&root, &root_key, &restored) {
            return Err(error("PATH_DENIED"));
        }
        let metadata = image_file_from_path(&restored).ok_or_else(|| error("NOT_IMAGE"))?;

        let snap = {
            let _operation = self.operation.write().map_err(|_| error("UNAVAILABLE"))?;
            let mut registry = self.lock()?;
            let session = active(&mut registry, window, session_id, true)?;
            if session.open_generation != open_generation {
                return Err(error("OPEN_SUPERSEDED"));
            }
            let restored_key = path_key(&restored);
            session.images.retain(|_, record| path_key(&record.path) != restored_key);
            let fresh_id = id();
            session.images.insert(
                fresh_id.clone(),
                ImageRecord { path: restored.clone(), source_metadata: metadata },
            );
            session.selected = Some(fresh_id);
            session.refresh_ticket = session.refresh_ticket.wrapping_add(1);
            snapshot(session)?
        };

        Ok(Some(RestoredImageSnapshot {
            snapshot: snap,
            restored_path: restored.to_string_lossy().into_owned(),
        }))
    }
    pub fn search_folder_captions(
        &self,
        window: &str,
        session_id: &str,
        query: &str,
    ) -> Result<Vec<String>, String> {
        let needle = query.trim().to_lowercase();
        if needle.is_empty() {
            return Ok(Vec::new());
        }

        let _operation = self.operation.read().map_err(|_| error("UNAVAILABLE"))?;
        let (root, image_paths) = {
            let mut registry = self.lock()?;
            let session = active(&mut registry, window, session_id, false)?;
            let mut paths =
                session.images.values().map(|record| record.path.clone()).collect::<Vec<_>>();
            paths.sort_by_key(|a| path_key(a));
            paths.truncate(MAX_CAPTION_SEARCH_FILES);
            (session.root.clone(), paths)
        };

        validate_root(&root)?;

        let mut matches = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for image_path in image_paths {
            let sidecar = image_path.with_extension("txt");
            let Ok(meta) = fs::symlink_metadata(&sidecar) else {
                continue;
            };
            if !ordinary_entry(&meta) || !meta.is_file() || meta.len() > MAX_CAPTION_FILE_BYTES {
                continue;
            }
            let Ok(resolved) = canonical(&sidecar) else {
                continue;
            };
            if !contained(&root, &resolved) || !resolved.is_file() {
                continue;
            }
            let Ok(file) = fs::File::open(&resolved) else {
                continue;
            };
            let mut bytes = Vec::new();
            if std::io::Read::read_to_end(
                &mut std::io::Read::take(file, MAX_CAPTION_FILE_BYTES + 1),
                &mut bytes,
            )
            .is_err()
            {
                continue;
            }
            if bytes.len() as u64 > MAX_CAPTION_FILE_BYTES {
                continue;
            }
            let text = String::from_utf8_lossy(&bytes).to_lowercase();
            if text.contains(&needle) && seen.insert(path_key(&image_path)) {
                matches.push(image_path.to_string_lossy().into_owned());
            }
        }
        matches.sort();
        Ok(matches)
    }
}

#[cfg(any(windows, target_os = "linux"))]
fn select_matching_trash_item(
    items: Vec<trash::TrashItem>,
    target_path: &Path,
) -> Option<trash::TrashItem> {
    let target_parent_key = path_key(target_path.parent()?);
    let target_name_key = path_key(Path::new(target_path.file_name()?));
    items
        .into_iter()
        .filter(|item| {
            path_key(&item.original_parent) == target_parent_key
                && path_key(Path::new(&item.name)) == target_name_key
        })
        .max_by_key(|item| item.time_deleted)
}

#[cfg(any(windows, target_os = "linux"))]
fn restore_from_recycle_bin(target_path: &Path) -> Result<(), String> {
    let items =
        trash::os_limited::list().map_err(|e| format!("Failed to inspect Recycle Bin: {e}"))?;
    let Some(item) = select_matching_trash_item(items, target_path) else {
        return Err("Deleted file was not found in the Recycle Bin".to_string());
    };
    trash::os_limited::restore_all([item])
        .map_err(|e| format!("Failed to restore file from Recycle Bin: {e}"))
}

#[cfg(not(any(windows, target_os = "linux")))]
fn restore_from_recycle_bin(_target_path: &Path) -> Result<(), String> {
    Err("Undo delete is not supported on this platform".to_string())
}

fn validate_image(root: &Path, stored: &Path) -> Result<PathBuf, String> {
    let current = validate_source(root, stored)?;
    validate_sidecars(root, &current)?;
    Ok(current)
}
fn validate_source(root: &Path, stored: &Path) -> Result<PathBuf, String> {
    let current = canonical(stored)?;
    if path_key(&current) != path_key(stored)
        || !contained(root, &current)
        || !current.is_file()
        || !is_supported_image_path(&current)
    {
        return Err(error("IMAGE_CHANGED"));
    }
    Ok(current)
}
fn validate_sidecars(root: &Path, current: &Path) -> Result<(), String> {
    // Sidecars are implicitly readable only beside an authorized image. Reject aliases
    // before metadata/caption/transfer implementations can follow them.
    #[cfg(windows)]
    const EXTENSIONS: &[&str] = &["txt", "caption", "xmp"];
    #[cfg(not(windows))]
    const EXTENSIONS: &[&str] = &["txt", "caption", "xmp", "TXT", "CAPTION", "XMP"];

    let mut sidecars: Vec<_> =
        EXTENSIONS.iter().map(|extension| current.with_extension(extension)).collect();
    if let Some(name) = current.file_name().and_then(|v| v.to_str()) {
        sidecars.push(current.with_file_name(format!("{name}.xmp")));
        #[cfg(not(windows))]
        sidecars.push(current.with_file_name(format!("{name}.XMP")));
    }
    for sidecar in sidecars {
        if fs::symlink_metadata(&sidecar).is_ok() {
            let resolved = canonical(&sidecar)?;
            if !contained(root, &resolved) || !resolved.is_file() {
                return Err(error("SIDECAR_DENIED"));
            }
        }
    }
    Ok(())
}
impl Authority {
    pub fn grant_directory(&self, window: &str, path: &Path) -> Result<GrantSnapshot, String> {
        main_only(window)?;
        self.grant(directory(path)?, GrantKind::Directory)
    }
    pub fn grant_output(&self, window: &str, path: &Path) -> Result<GrantSnapshot, String> {
        main_only(window)?;
        let name = valid_name(
            path.file_name().and_then(|v| v.to_str()).ok_or_else(|| error("OUTPUT_NAME"))?,
            false,
        )?;
        let parent = directory(path.parent().ok_or_else(|| error("OUTPUT_NAME"))?)?;
        self.grant(parent, GrantKind::Output(name))
    }
    pub fn grant_editor(&self, window: &str, path: &Path) -> Result<GrantSnapshot, String> {
        main_only(window)?;
        let path = canonical(path)?;
        if !path.is_file() {
            return Err(error("EDITOR_DENIED"));
        }
        #[cfg(windows)]
        if path.extension().and_then(|v| v.to_str()).map(|v| v.eq_ignore_ascii_case("exe"))
            != Some(true)
        {
            return Err(error("EDITOR_DENIED"));
        }
        self.grant(path, GrantKind::Editor)
    }
    fn grant(&self, path: PathBuf, kind: GrantKind) -> Result<GrantSnapshot, String> {
        let mut registry = self.lock()?;
        registry.grants.retain(|_, grant| grant.created.elapsed() < grant.lifetime);
        if registry.grants.len() >= MAX_GRANTS {
            return Err(error("GRANT_LIMIT"));
        }
        let grant_id = id();
        let display = match &kind {
            GrantKind::Output(name) => path.join(name),
            _ => path.clone(),
        };
        let fingerprint = if matches!(kind, GrantKind::Editor) {
            fs::metadata(&path).ok().map(|m| (m.len(), m.modified().ok()))
        } else {
            None
        };
        registry.grants.insert(
            grant_id.clone(),
            Grant { path, kind, created: Instant::now(), fingerprint, lifetime: LIFETIME },
        );
        Ok(GrantSnapshot { grant_id, path: display.to_string_lossy().into_owned() })
    }
    pub fn destination(
        &self,
        window: &str,
        grant_id: &str,
        file_name: Option<&str>,
        image: bool,
    ) -> Result<PathBuf, String> {
        main_only(window)?;
        let registry = self.lock()?;
        let grant = registry
            .grants
            .get(grant_id)
            .filter(|g| g.created.elapsed() < g.lifetime)
            .ok_or_else(|| error("GRANT_DENIED"))?;
        let parent = directory(&grant.path)?;
        if path_key(&parent) != path_key(&grant.path) {
            return Err(error("DESTINATION_CHANGED"));
        }
        let name = match (&grant.kind, file_name) {
            (GrantKind::Directory, None) => return Ok(parent),
            (GrantKind::Directory, Some(name)) => valid_name(name, image)?,
            (GrantKind::Output(approved), Some(name)) if approved == name => {
                valid_name(name, image)?
            }
            _ => return Err(error("GRANT_DENIED")),
        };
        let target = parent.join(name);
        if fs::symlink_metadata(&target).is_ok() {
            let actual = canonical(&target)?;
            if path_key(&actual) != path_key(&target) || !actual.is_file() {
                return Err(error("OUTPUT_ALIAS"));
            }
        }
        Ok(target)
    }
    pub fn editor(&self, window: &str, grant_id: &str) -> Result<PathBuf, String> {
        main_only(window)?;
        let registry = self.lock()?;
        let grant = registry
            .grants
            .get(grant_id)
            .filter(|g| matches!(g.kind, GrantKind::Editor) && g.created.elapsed() < g.lifetime)
            .ok_or_else(|| error("EDITOR_DENIED"))?;
        let current = canonical(&grant.path)?;
        if path_key(&current) != path_key(&grant.path) || !current.is_file() {
            return Err(error("EDITOR_CHANGED"));
        }
        let metadata = fs::metadata(&current).map_err(|_| error("EDITOR_CHANGED"))?;
        if grant.fingerprint != Some((metadata.len(), metadata.modified().ok())) {
            return Err(error("EDITOR_CHANGED"));
        }
        Ok(current)
    }
    pub fn queue_native_drop(&self, window: &str, path: &Path) -> Result<(), String> {
        let generation = self.begin_open(window)?;
        if path.as_os_str().len() > 64 * 1024 {
            return Err(error("PATH_UNAVAILABLE"));
        }
        self.lock()?.pending_drop = Some(NativeDrop { path: path.to_path_buf(), generation });
        Ok(())
    }
    pub fn take_drop(&self, window: &str) -> Result<Option<NativeDrop>, String> {
        main_only(window)?;
        Ok(self.lock()?.pending_drop.take())
    }
    pub fn take_startup(&self, window: &str) -> Result<bool, String> {
        main_only(window)?;
        let mut r = self.lock()?;
        let take = !r.startup_taken;
        r.startup_taken = true;
        Ok(take)
    }
}

/// Captured by the media executor at admission and checked again in its worker.
/// The operation lock serializes revocation with IO, and task-local scopes cannot
/// leak into the next pooled job. Coalescing is additionally session-namespaced.
#[derive(Clone)]
pub struct Operation {
    pub authority: Authority,
    pub window: String,
    pub session_id: String,
    pub image_ids: Vec<String>,
    pub write: bool,
    pub sidecars: bool,
    pub destination: Option<(String, Option<String>, bool)>,
    pub editor: Option<String>,
}
impl Operation {
    pub fn validate(&self) -> Result<(), String> {
        let (root, paths) = self.resolve()?;
        validate_root(&root)?;
        for path in paths {
            if self.sidecars {
                validate_image(&root, &path)?;
            } else {
                validate_source(&root, &path)?;
            }
        }
        if let Some((grant, name, image)) = &self.destination {
            self.authority.destination(&self.window, grant, name.as_deref(), *image)?;
        }
        if let Some(grant) = &self.editor {
            self.authority.editor(&self.window, grant)?;
        }
        Ok(())
    }
    fn resolve(&self) -> Result<(PathBuf, Vec<PathBuf>), String> {
        self.authority.resolve_images(&self.window, &self.session_id, &self.image_ids, self.write)
    }
    pub(super) fn paths(&self) -> Result<Vec<PathBuf>, String> {
        self.resolve().map(|(_, paths)| paths)
    }
    pub(super) fn thumbnail_identity(&self) -> Result<(u64, Option<String>), String> {
        let _lock = self.authority.operation.read().map_err(|_| error("UNAVAILABLE"))?;
        let (root, paths) = self.resolve()?;
        validate_root(&root)?;
        let path = validate_source(&root, &paths[0])?;
        let metadata = fs::metadata(path).map_err(|error| error.to_string())?;
        Ok((metadata.len(), metadata.modified().ok().map(|time| format!("{time:?}"))))
    }
    // Curation reads only fixed config storage, keyed by issued paths. They do
    // not read the photos or their sidecars, but still require a live root and
    // keep revocation excluded for the entire store read.
    pub(super) fn run_curation_read<T>(
        &self,
        work: impl FnOnce(Vec<String>) -> Result<T, String>,
    ) -> Result<T, String> {
        let _lock = self.authority.operation.read().map_err(|_| error("UNAVAILABLE"))?;
        let (root, paths) = self.resolve()?;
        validate_root(&root)?;
        work(paths.into_iter().map(|path| path.to_string_lossy().into_owned()).collect())
    }
    pub fn run<T>(&self, work: impl FnOnce() -> Result<T, String>) -> Result<T, String> {
        let _lock = self.authority.operation.read().map_err(|_| error("UNAVAILABLE"))?;
        self.validate()?;
        work()
    }
}
tokio::task_local! { static CURRENT_OPERATION: Operation; }
pub fn current_operation() -> Option<Operation> {
    CURRENT_OPERATION.try_with(Clone::clone).ok()
}
pub async fn scope<T>(operation: Operation, future: impl std::future::Future<Output = T>) -> T {
    CURRENT_OPERATION.scope(operation, future).await
}
pub fn run_captured<T>(
    operation: Option<Operation>,
    work: impl FnOnce() -> Result<T, String>,
) -> Result<T, String> {
    match operation {
        Some(operation) => operation.run(work),
        None => work(),
    }
}
fn valid_name(name: &str, image: bool) -> Result<String, String> {
    if name.is_empty()
        || name.contains(['/', '\\', ':', '\0'])
        || name.ends_with(['.', ' '])
        || Path::new(name).components().count() != 1
        || !matches!(Path::new(name).components().next(), Some(Component::Normal(_)))
    {
        return Err(error("OUTPUT_NAME"));
    }
    let base = name.split('.').next().unwrap_or_default().to_uppercase();
    if matches!(base.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || (base.len() == 4
            && (base.starts_with("COM") || base.starts_with("LPT"))
            && base.ends_with(['1', '2', '3', '4', '5', '6', '7', '8', '9']))
    {
        return Err(error("OUTPUT_NAME"));
    }
    if image && !is_supported_image_path(Path::new(name)) {
        return Err(error("NOT_IMAGE"));
    }
    Ok(name.to_owned())
}
fn active<'a>(
    registry: &'a mut Registry,
    window: &str,
    id: &str,
    write: bool,
) -> Result<&'a mut Session, String> {
    let session = active_identity(registry, window, id, write)?;
    validate_root(&session.root)?;
    Ok(session)
}
fn validate_root(root: &Path) -> Result<(), String> {
    if path_key(&directory(root).map_err(|_| error("ROOT_CHANGED"))?) != path_key(root) {
        return Err(error("ROOT_CHANGED"));
    }
    Ok(())
}
fn active_identity<'a>(
    registry: &'a mut Registry,
    window: &str,
    id: &str,
    write: bool,
) -> Result<&'a mut Session, String> {
    if write {
        main_only(window)?;
    } else if window != "main" && window != "secondary" {
        return Err(error("WINDOW_DENIED"));
    }
    let session = registry
        .session
        .as_mut()
        .filter(|s| s.id == id && s.created.elapsed() < s.lifetime)
        .ok_or_else(|| error("SESSION_EXPIRED"))?;
    session.used = Instant::now();
    Ok(session)
}
fn is_direct_child_of_root(root: &Path, root_key: &Path, canonical_path: &Path) -> bool {
    contained(root, canonical_path)
        && canonical_path.parent().is_some_and(|parent| path_key(parent) == *root_key)
}

fn verify_missing_direct_child_key(root_key: &Path, raw_path: &str) -> Result<PathBuf, String> {
    let path = Path::new(raw_path);
    if raw_path.is_empty()
        || path.components().any(|component| matches!(component, Component::ParentDir))
    {
        return Err(error("PATH_DENIED"));
    }
    let file_name = path.file_name().ok_or_else(|| error("PATH_DENIED"))?;
    let parent = path.parent().ok_or_else(|| error("PATH_DENIED"))?;
    let canonical_parent = canonical(parent).map_err(|_| error("PATH_DENIED"))?;
    if path_key(&canonical_parent) != *root_key {
        return Err(error("PATH_DENIED"));
    }
    Ok(path_key(&canonical_parent.join(file_name)))
}

fn verify_delta_path_for_removal(
    root: &Path,
    root_key: &Path,
    raw_path: &str,
) -> Result<Option<PathBuf>, String> {
    if raw_path.is_empty() {
        return Err(error("PATH_DENIED"));
    }
    let path = Path::new(raw_path);
    match canonical(path) {
        Ok(canonical_path) => {
            if !is_direct_child_of_root(root, root_key, &canonical_path) {
                return Err(error("PATH_DENIED"));
            }
            if image_file_from_path(&canonical_path).is_none() {
                Ok(Some(path_key(&canonical_path)))
            } else {
                Ok(None)
            }
        }
        Err(_) => Ok(Some(verify_missing_direct_child_key(root_key, raw_path)?)),
    }
}

fn verify_delta_path_for_upsert(
    root: &Path,
    root_key: &Path,
    raw_path: &str,
    preserve_existing_id: bool,
) -> Result<Option<VerifiedDeltaOp>, String> {
    if raw_path.is_empty() {
        return Err(error("PATH_DENIED"));
    }
    let path = Path::new(raw_path);
    match canonical(path) {
        Ok(canonical_path) => {
            if !is_direct_child_of_root(root, root_key, &canonical_path) {
                return Err(error("PATH_DENIED"));
            }
            let key = path_key(&canonical_path);
            if let Some(metadata) = image_file_from_path(&canonical_path) {
                Ok(Some(VerifiedDeltaOp::Upsert {
                    key,
                    path: canonical_path,
                    metadata,
                    preserve_existing_id,
                }))
            } else {
                Ok(Some(VerifiedDeltaOp::Remove(key)))
            }
        }
        Err(_) => {
            let key = verify_missing_direct_child_key(root_key, raw_path)?;
            Ok(Some(VerifiedDeltaOp::Remove(key)))
        }
    }
}

fn scan(session: &mut Session, selected: Option<&Path>) -> Result<Snapshot, String> {
    let root_key = path_key(&session.root);
    let candidates = fs::read_dir(&session.root)
        .map_err(|_| error("PATH_UNAVAILABLE"))?
        .flatten()
        .filter_map(|entry| live_entry(&entry, &root_key))
        .collect();
    populate_verified(session, candidates, selected);
    session.complete = true;
    snapshot(session)
}
// Windows directory enumeration already supplies metadata. Reparse points
// (including junctions, not just symlinks) must take the canonical fallback.
pub(crate) fn ordinary_entry(metadata: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        metadata.file_attributes() & 0x400 == 0 // FILE_ATTRIBUTE_REPARSE_POINT
    }
    #[cfg(not(windows))]
    {
        !metadata.file_type().is_symlink()
    }
}
fn live_entry(entry: &fs::DirEntry, root_key: &Path) -> Option<(PathBuf, ImageFile)> {
    let path = entry.path();
    let metadata = entry.metadata().ok()?;
    if ordinary_entry(&metadata) {
        let image = image_file_from_metadata(&path, &metadata)?;
        return Some((path, image));
    }
    // Aliases may have a different extension from their canonical target.
    let path = canonical(&path).ok()?;
    if !path_key(&path).starts_with(root_key) {
        return None;
    }
    let image = image_file_from_path(&path)?;
    Some((path, image))
}
fn populate(
    session: &mut Session,
    candidates: Vec<PathBuf>,
    selected: Option<&Path>,
) -> Result<(), String> {
    let root_key = path_key(&session.root);
    let candidates = candidates
        .into_iter()
        .filter_map(|candidate| {
            if !is_supported_image_path(&candidate) {
                return None;
            }
            let path = canonical(&candidate).ok()?;
            if !path_key(&path).starts_with(&root_key) {
                return None;
            }
            let metadata = image_file_from_path(&path)?;
            Some((path, metadata))
        })
        .collect();
    populate_verified(session, candidates, selected);
    Ok(())
}
fn populate_verified(
    session: &mut Session,
    candidates: Vec<(PathBuf, ImageFile)>,
    selected: Option<&Path>,
) {
    let previous = session.prior_image_ids.take().unwrap_or_else(|| {
        session.images.iter().map(|(id, record)| (path_key(&record.path), id.clone())).collect()
    });
    let mut images = HashMap::new();
    let mut seen = HashMap::new();
    let selected_key = selected.map(path_key);
    for (path, source_metadata) in candidates {
        let key = path_key(&path);
        let image_id = previous.get(&key).or_else(|| seen.get(&key)).cloned().unwrap_or_else(id);
        if selected_key.as_ref() == Some(&key) {
            session.selected = Some(image_id.clone());
        }
        seen.insert(key, image_id.clone());
        images.insert(image_id, ImageRecord { path, source_metadata });
    }
    session.images = images;
    if session.selected.as_ref().is_some_and(|selected| !session.images.contains_key(selected)) {
        session.selected = None;
    }
}
fn snapshot(session: &Session) -> Result<Snapshot, String> {
    let mut result = collect_snapshot(session);
    sort_snapshot(&mut result);
    Ok(result)
}
fn sort_snapshot(snapshot: &mut Snapshot) {
    snapshot.images.sort_by(|a, b| natord::compare(&a.image.file_name, &b.image.file_name));
}
fn collect_snapshot(session: &Session) -> Snapshot {
    let images: Vec<_> = session
        .images
        .iter()
        .map(|(id, record)| SessionImage {
            image: record.source_metadata.clone(),
            image_id: id.clone(),
        })
        .collect();
    Snapshot {
        index_revision: (session.open_generation, session.refresh_ticket),
        session_id: session.id.clone(),
        folder_path: session.root.to_string_lossy().into_owned(),
        images,
        selected_image_id: session.selected.clone(),
        needs_refresh: !session.complete,
    }
}
