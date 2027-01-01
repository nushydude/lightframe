use crate::commands::{image_file_from_path, is_supported_image_path, ImageFile};
use crate::path_normalization::normalize_path_for_key;
use notify::event::{ModifyKind, RenameMode};
use notify::{Config, Event, EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use serde::Serialize;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, SyncSender, TrySendError};
use std::sync::{Arc, Mutex, OnceLock};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

pub const FOLDER_WATCHER_EVENT: &str = "folder-watcher-changed";
const DEBOUNCE_INTERVAL: Duration = Duration::from_millis(250);
const MAX_DEBOUNCE_LATENCY: Duration = Duration::from_secs(1);
const MAX_BURST_DRAIN_DURATION: Duration = Duration::from_secs(2);
const RAW_EVENT_FULL_REFRESH_THRESHOLD: usize = 128;
const CHANGE_FULL_REFRESH_THRESHOLD: usize = 64;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FolderWatcherPayload {
    pub folder_path: String,
    pub changes: Vec<FolderWatcherChange>,
    pub requires_full_refresh: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct FolderWatcherChange {
    pub kind: FolderWatcherChangeKind,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<ImageFile>,
    #[serde(skip_serializing)]
    split_rename: Option<SplitRenameMeta>,
}

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum FolderWatcherChangeKind {
    Added,
    Removed,
    Modified,
    Renamed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SplitRenameSide {
    From,
    To,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SplitRenameMeta {
    side: SplitRenameSide,
    tracker: Option<usize>,
    sequence: Option<usize>,
}

#[derive(Debug, Default)]
struct EventClassification {
    changes: Vec<FolderWatcherChange>,
    requires_full_refresh: bool,
}

enum WatcherMessage {
    Event(notify::Result<Event>),
    Overflow,
}

struct FolderWatcherSession {
    _watcher: RecommendedWatcher,
    shutdown: Arc<AtomicBool>,
    worker: Option<JoinHandle<()>>,
    watch_id: String,
    session_id: String,
}

impl FolderWatcherSession {
    fn shutdown(mut self) {
        self.shutdown.store(true, Ordering::Release);
        // Dropping the only producer disconnects recv_timeout immediately,
        // independently of whether the bounded event queue is saturated.
        drop(self._watcher);
        if let Some(worker) = self.worker.take() {
            let _ = worker.join();
        }
    }

    fn shutdown_nonblocking(mut self) {
        self.shutdown.store(true, Ordering::Release);
        // Move both OS watcher drop and worker.join() off the UI thread so
        // CloseRequested never stalls on platform watcher teardown or worker exit.
        let watcher = self._watcher;
        let worker = self.worker.take();
        let _ = thread::Builder::new().name("watcher-teardown".to_string()).spawn(move || {
            drop(watcher);
            if let Some(worker) = worker {
                let _ = worker.join();
            }
        });
    }
}

pub fn watch_folder(
    app: AppHandle,
    folder_path: String,
    watch_id: String,
    operation: crate::authority::Operation,
) -> Result<(), String> {
    let folder_path = PathBuf::from(folder_path);
    if !folder_path.is_dir() {
        return Err(format!("'{}' is not a valid directory", folder_path.display()));
    }

    // Install under the revocation lease, then join the old worker outside it.
    // Joining while holding a read lease can deadlock with a waiting close writer.
    let previous = operation.run(|| {
        let session = create_watcher_session(app, folder_path, watch_id, operation.clone())?;
        let mut active = active_watcher().lock().unwrap_or_else(|err| err.into_inner());
        Ok(active.replace(session))
    })?;

    if let Some(previous) = previous {
        previous.shutdown();
    }

    Ok(())
}

pub fn unwatch_folder(watch_id: Option<String>) -> Result<(), String> {
    if let Some(watch_id) = watch_id {
        unwatch_active_folder_by_id(&watch_id);
    } else {
        unwatch_active_folder();
    }
    Ok(())
}

pub fn unwatch_active_folder() {
    shutdown_active_watcher(None, None);
}

/// Non-blocking shutdown for UI-thread `CloseRequested`: signals stop and drops
/// the OS watcher immediately, joining the worker thread asynchronously.
pub fn signal_unwatch_active_folder() {
    let previous = {
        let mut active = active_watcher().lock().unwrap_or_else(|err| err.into_inner());
        active.take()
    };

    if let Some(previous) = previous {
        previous.shutdown_nonblocking();
    }
}

pub fn unwatch_folder_session(session_id: &str) {
    shutdown_active_watcher(None, Some(session_id));
}

fn unwatch_active_folder_by_id(watch_id: &str) {
    shutdown_active_watcher(Some(watch_id), None);
}

fn shutdown_active_watcher(expected_watch_id: Option<&str>, expected_session_id: Option<&str>) {
    let previous = {
        let mut active = active_watcher().lock().unwrap_or_else(|err| err.into_inner());
        let should_take = active
            .as_ref()
            .map(|session| {
                expected_watch_id.is_none_or(|watch_id| session.watch_id == watch_id)
                    && expected_session_id.is_none_or(|session_id| session.session_id == session_id)
            })
            .unwrap_or(false);

        if should_take {
            active.take()
        } else {
            None
        }
    };

    if let Some(previous) = previous {
        previous.shutdown();
    }
}

fn active_watcher() -> &'static Mutex<Option<FolderWatcherSession>> {
    static ACTIVE_WATCHER: OnceLock<Mutex<Option<FolderWatcherSession>>> = OnceLock::new();
    ACTIVE_WATCHER.get_or_init(|| Mutex::new(None))
}

fn create_watcher_session(
    app: AppHandle,
    folder_path: PathBuf,
    watch_id: String,
    operation: crate::authority::Operation,
) -> Result<FolderWatcherSession, String> {
    let (sender, receiver) = mpsc::sync_channel::<WatcherMessage>(RAW_EVENT_FULL_REFRESH_THRESHOLD);
    let overflow = Arc::new(AtomicBool::new(false));
    let shutdown = Arc::new(AtomicBool::new(false));
    let watcher_overflow = overflow.clone();
    let mut watcher = RecommendedWatcher::new(
        move |result| {
            enqueue_event(&sender, &watcher_overflow, result);
        },
        Config::default(),
    )
    .map_err(|err| format!("Failed to create folder watcher: {}", err))?;

    watcher
        .watch(&folder_path, RecursiveMode::NonRecursive)
        .map_err(|err| format!("Failed to watch folder '{}': {}", folder_path.display(), err))?;

    let worker_folder_path = folder_path.clone();
    let session_id = operation.session_id.clone();
    let worker_shutdown = shutdown.clone();
    let worker = thread::spawn(move || {
        run_watcher_worker(app, worker_folder_path, receiver, operation, overflow, worker_shutdown)
    });

    Ok(FolderWatcherSession {
        _watcher: watcher,
        shutdown,
        worker: Some(worker),
        watch_id,
        session_id,
    })
}

fn mark_overflow_and_wake(sender: &SyncSender<WatcherMessage>, overflow: &AtomicBool) {
    // Store with SeqCst before sending the wakeup token so the worker cannot
    // observe overflow == false and then block in recv() after an empty channel.
    overflow.store(true, Ordering::SeqCst);
    let _ = sender.try_send(WatcherMessage::Overflow);
}

fn enqueue_event(
    sender: &SyncSender<WatcherMessage>,
    overflow: &AtomicBool,
    result: notify::Result<Event>,
) {
    if result.as_ref().is_ok_and(|event| event.paths.len() > RAW_EVENT_FULL_REFRESH_THRESHOLD) {
        mark_overflow_and_wake(sender, overflow);
        return;
    }
    if matches!(sender.try_send(WatcherMessage::Event(result)), Err(TrySendError::Full(_))) {
        mark_overflow_and_wake(sender, overflow);
    }
}

fn run_watcher_worker(
    app: AppHandle,
    folder_path: PathBuf,
    receiver: Receiver<WatcherMessage>,
    operation: crate::authority::Operation,
    overflow: Arc<AtomicBool>,
    shutdown: Arc<AtomicBool>,
) {
    run_watcher_loop(receiver, &overflow, &shutdown, |results, force_refresh| {
        let _ = operation.run(|| {
            publish_watcher_batch(&app, &folder_path, results, force_refresh);
            Ok(())
        });
    });
}

fn run_watcher_loop(
    receiver: Receiver<WatcherMessage>,
    overflow: &AtomicBool,
    shutdown: &AtomicBool,
    publish: impl FnMut(Vec<notify::Result<Event>>, bool),
) {
    run_watcher_loop_with_timing(
        receiver,
        overflow,
        shutdown,
        DEBOUNCE_INTERVAL,
        MAX_DEBOUNCE_LATENCY,
        MAX_BURST_DRAIN_DURATION,
        publish,
    );
}

fn run_watcher_loop_with_timing(
    receiver: Receiver<WatcherMessage>,
    overflow: &AtomicBool,
    shutdown: &AtomicBool,
    debounce_interval: Duration,
    max_debounce_latency: Duration,
    max_burst_drain_duration: Duration,
    mut publish: impl FnMut(Vec<notify::Result<Event>>, bool),
) {
    while !shutdown.load(Ordering::Acquire) {
        let mut results = Vec::new();
        let mut disconnected = false;
        let mut burst_overflow = overflow.load(Ordering::SeqCst);

        if !burst_overflow {
            // Block without periodic wakeups while idle; shutdown drops the sole
            // producer and disconnects recv() immediately.
            match receiver.recv() {
                Ok(WatcherMessage::Event(result)) => {
                    results.push(result);
                    if overflow.load(Ordering::SeqCst) {
                        burst_overflow = true;
                    }
                }
                Ok(WatcherMessage::Overflow) => {
                    burst_overflow = true;
                }
                Err(_) => break,
            }
        }

        let batch_deadline = Instant::now() + max_debounce_latency;
        while !burst_overflow
            && results.len() < RAW_EVENT_FULL_REFRESH_THRESHOLD
            && !shutdown.load(Ordering::Acquire)
        {
            let Some(remaining) = batch_deadline.checked_duration_since(Instant::now()) else {
                break;
            };
            if remaining.is_zero() {
                break;
            }
            match receiver.recv_timeout(debounce_interval.min(remaining)) {
                Ok(WatcherMessage::Event(result)) => {
                    results.push(result);
                    if overflow.load(Ordering::SeqCst) {
                        burst_overflow = true;
                    }
                }
                Ok(WatcherMessage::Overflow) => {
                    burst_overflow = true;
                }
                Err(RecvTimeoutError::Disconnected) => {
                    disconnected = true;
                    break;
                }
                Err(RecvTimeoutError::Timeout) => {
                    if overflow.load(Ordering::SeqCst) {
                        burst_overflow = true;
                    }
                    break;
                }
            }
        }
        if !disconnected
            && !shutdown.load(Ordering::Acquire)
            && (burst_overflow || results.len() >= RAW_EVENT_FULL_REFRESH_THRESHOLD)
        {
            results.clear();
            burst_overflow = true;
            let drain_deadline = Instant::now() + max_burst_drain_duration;
            while !shutdown.load(Ordering::Acquire) {
                let Some(remaining) = drain_deadline.checked_duration_since(Instant::now()) else {
                    break;
                };
                if remaining.is_zero() {
                    break;
                }
                match receiver.recv_timeout(debounce_interval.min(remaining)) {
                    Ok(WatcherMessage::Event(_) | WatcherMessage::Overflow) => {}
                    Err(RecvTimeoutError::Timeout) => break,
                    Err(RecvTimeoutError::Disconnected) => {
                        disconnected = true;
                        break;
                    }
                }
            }
        }
        if shutdown.load(Ordering::Acquire) {
            break;
        }
        let force_refresh = overflow.swap(false, Ordering::SeqCst) || burst_overflow;
        if results.is_empty() && !force_refresh {
            if disconnected {
                break;
            }
            continue;
        }
        publish(results, force_refresh);
        if disconnected {
            break;
        }
    }
}
fn publish_watcher_batch(
    app: &AppHandle,
    folder_path: &Path,
    raw_results: Vec<notify::Result<Event>>,
    force_refresh: bool,
) {
    let Some(payload) = watcher_payload(folder_path, raw_results, force_refresh) else { return };
    // Watcher data is only an invalidation hint. The authoritative refresh is
    // the sole index writer, after validating and committing its catalog.
    if let Err(err) = app.emit(FOLDER_WATCHER_EVENT, payload) {
        crate::logging::warn!(
            "folder_watcher",
            "Failed to emit folder watcher update for '{}': {}",
            crate::logging::redact_path(folder_path),
            err
        );
    }
}

fn watcher_payload(
    folder_path: &Path,
    raw_results: Vec<notify::Result<Event>>,
    force_refresh: bool,
) -> Option<FolderWatcherPayload> {
    if force_refresh || raw_results.len() > RAW_EVENT_FULL_REFRESH_THRESHOLD {
        // Overflow already requires authoritative discovery: avoid probing any
        // of the queued paths under the authority lease.
        return Some(FolderWatcherPayload {
            folder_path: folder_path.to_string_lossy().to_string(),
            changes: Vec::new(),
            requires_full_refresh: true,
        });
    }
    let mut requires_full_refresh = false;
    let mut changes = Vec::new();

    for (event_index, result) in raw_results.into_iter().enumerate() {
        match result {
            Ok(mut event) => {
                let previous_count = event.paths.len();
                event.paths.retain(|path| safe_watcher_path(folder_path, path));
                requires_full_refresh |= previous_count != event.paths.len();
                let classification = classify_notify_event_with_sequence(&event, Some(event_index));
                changes.extend(classification.changes);
                requires_full_refresh |= classification.requires_full_refresh;
            }
            Err(err) => {
                crate::logging::warn!(
                    "folder_watcher",
                    "Folder watcher error for '{}': {}. Falling back to full refresh.",
                    crate::logging::redact_path(folder_path),
                    err
                );
                requires_full_refresh = true;
            }
        }
    }

    let pairing = pair_split_rename_changes(changes);
    requires_full_refresh |= pairing.requires_full_refresh;

    let mut changes = coalesce_repeated_changes(pairing.changes);
    if changes.len() > CHANGE_FULL_REFRESH_THRESHOLD {
        changes.clear();
        requires_full_refresh = true;
    }

    if changes.is_empty() && !requires_full_refresh {
        return None;
    }

    Some(FolderWatcherPayload {
        folder_path: folder_path.to_string_lossy().to_string(),
        changes,
        requires_full_refresh,
    })
}
fn safe_watcher_path(root: &Path, path: &Path) -> bool {
    match dunce::canonicalize(path) {
        Ok(path) => crate::authority::contained(root, &path),
        Err(_) => path
            .parent()
            .and_then(|parent| dunce::canonicalize(parent).ok())
            .is_some_and(|parent| crate::authority::contained(root, &parent)),
    }
}

#[cfg(test)]
fn classify_notify_event(event: &Event) -> EventClassification {
    classify_notify_event_with_sequence(event, None)
}

fn classify_notify_event_with_sequence(
    event: &Event,
    sequence: Option<usize>,
) -> EventClassification {
    match &event.kind {
        EventKind::Create(_) => classify_added_paths(&event.paths),
        EventKind::Remove(_) => classify_removed_paths(&event.paths),
        EventKind::Modify(ModifyKind::Data(_) | ModifyKind::Metadata(_)) => {
            classify_modified_paths(&event.paths)
        }
        EventKind::Modify(ModifyKind::Name(rename_mode)) => {
            classify_rename_paths(&event.paths, *rename_mode, event.attrs.tracker(), sequence)
        }
        EventKind::Modify(ModifyKind::Any) => {
            let changes: Vec<_> = event
                .paths
                .iter()
                .filter_map(|path| {
                    if !is_supported_image_path(path) {
                        None
                    } else if path.is_file() {
                        modified_change(path)
                    } else if !path.is_dir() {
                        removed_change(path)
                    } else {
                        None
                    }
                })
                .collect();

            let requires_full_refresh = !changes.is_empty();
            EventClassification { changes, requires_full_refresh }
        }
        EventKind::Any => EventClassification {
            changes: Vec::new(),
            requires_full_refresh: !event.paths.is_empty(),
        },
        EventKind::Access(_) | EventKind::Modify(_) | EventKind::Other => {
            EventClassification::default()
        }
    }
}

fn classify_added_paths(paths: &[PathBuf]) -> EventClassification {
    EventClassification {
        changes: paths.iter().filter_map(|path| added_change(path)).collect(),
        requires_full_refresh: false,
    }
}

fn classify_removed_paths(paths: &[PathBuf]) -> EventClassification {
    EventClassification {
        changes: paths.iter().filter_map(|path| removed_change(path)).collect(),
        requires_full_refresh: false,
    }
}

fn classify_modified_paths(paths: &[PathBuf]) -> EventClassification {
    EventClassification {
        changes: paths.iter().filter_map(|path| modified_change(path)).collect(),
        requires_full_refresh: false,
    }
}

fn classify_rename_paths(
    paths: &[PathBuf],
    rename_mode: RenameMode,
    tracker: Option<usize>,
    sequence: Option<usize>,
) -> EventClassification {
    if paths.len() >= 2 {
        return classify_rename_pair(&paths[0], &paths[1]);
    }

    match (rename_mode, paths.first()) {
        (RenameMode::From, Some(path)) => {
            classify_removed_rename_from_paths(std::slice::from_ref(path), tracker, sequence)
        }
        (RenameMode::To, Some(path)) => {
            classify_added_rename_to_paths(std::slice::from_ref(path), tracker, sequence)
        }
        (_, Some(path)) if is_supported_image_path(path) => {
            let changes: Vec<_> = if path.is_file() {
                added_change(path).into_iter().collect()
            } else if !path.is_dir() {
                removed_change(path).into_iter().collect()
            } else {
                Vec::new()
            };
            let requires_full_refresh = !changes.is_empty();
            EventClassification { changes, requires_full_refresh }
        }
        _ => EventClassification::default(),
    }
}

fn classify_rename_pair(old_path: &Path, new_path: &Path) -> EventClassification {
    let old_supported = is_supported_image_path(old_path);
    let new_image = image_file_from_path(new_path);

    let change = match (old_supported, new_image) {
        (true, Some(image)) => Some(FolderWatcherChange {
            kind: FolderWatcherChangeKind::Renamed,
            path: path_string(new_path),
            old_path: Some(path_string(old_path)),
            image: Some(image),
            split_rename: None,
        }),
        (true, None) => removed_change(old_path),
        (false, Some(image)) => Some(FolderWatcherChange {
            kind: FolderWatcherChangeKind::Added,
            path: path_string(new_path),
            old_path: None,
            image: Some(image),
            split_rename: None,
        }),
        (false, None) => None,
    };

    EventClassification { changes: change.into_iter().collect(), requires_full_refresh: false }
}

fn added_change(path: &Path) -> Option<FolderWatcherChange> {
    added_change_with_rename_meta(path, None)
}

fn added_change_with_rename_meta(
    path: &Path,
    split_rename: Option<SplitRenameMeta>,
) -> Option<FolderWatcherChange> {
    image_file_from_path(path).map(|image| FolderWatcherChange {
        kind: FolderWatcherChangeKind::Added,
        path: path_string(path),
        old_path: None,
        image: Some(image),
        split_rename,
    })
}

fn removed_change(path: &Path) -> Option<FolderWatcherChange> {
    removed_change_with_rename_meta(path, None)
}

fn removed_change_with_rename_meta(
    path: &Path,
    split_rename: Option<SplitRenameMeta>,
) -> Option<FolderWatcherChange> {
    if !is_supported_image_path(path) {
        return None;
    }

    Some(FolderWatcherChange {
        kind: FolderWatcherChangeKind::Removed,
        path: path_string(path),
        old_path: None,
        image: None,
        split_rename,
    })
}

fn modified_change(path: &Path) -> Option<FolderWatcherChange> {
    image_file_from_path(path).map(|image| FolderWatcherChange {
        kind: FolderWatcherChangeKind::Modified,
        path: path_string(path),
        old_path: None,
        image: Some(image),
        split_rename: None,
    })
}

fn classify_added_rename_to_paths(
    paths: &[PathBuf],
    tracker: Option<usize>,
    sequence: Option<usize>,
) -> EventClassification {
    let meta = Some(SplitRenameMeta { side: SplitRenameSide::To, tracker, sequence });
    EventClassification {
        changes: paths
            .iter()
            .filter_map(|path| added_change_with_rename_meta(path, meta))
            .collect(),
        requires_full_refresh: false,
    }
}

fn classify_removed_rename_from_paths(
    paths: &[PathBuf],
    tracker: Option<usize>,
    sequence: Option<usize>,
) -> EventClassification {
    let meta = Some(SplitRenameMeta { side: SplitRenameSide::From, tracker, sequence });
    EventClassification {
        changes: paths
            .iter()
            .filter_map(|path| removed_change_with_rename_meta(path, meta))
            .collect(),
        requires_full_refresh: false,
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
struct SplitRenamePairing {
    changes: Vec<FolderWatcherChange>,
    requires_full_refresh: bool,
}

fn are_untracked_rename_halves_adjacent(from: SplitRenameMeta, to: SplitRenameMeta) -> bool {
    match (from.sequence, to.sequence) {
        (Some(from_seq), Some(to_seq)) => to_seq == from_seq.saturating_add(1),
        _ => true,
    }
}

fn same_parent_dir(old_path: &Path, new_path: &Path) -> bool {
    match (old_path.parent(), new_path.parent()) {
        (Some(old_parent), Some(new_parent)) => {
            normalize_path_for_key(old_parent) == normalize_path_for_key(new_parent)
        }
        (None, None) => true,
        _ => false,
    }
}

fn pair_split_rename_changes(changes: Vec<FolderWatcherChange>) -> SplitRenamePairing {
    let mut paired = Vec::new();
    let mut pending_untracked_from: Option<(SplitRenameMeta, FolderWatcherChange)> = None;
    let mut pending_tracked_from = HashMap::<usize, (usize, FolderWatcherChange)>::new();
    let mut requires_full_refresh = false;

    for (arrival_index, change) in changes.into_iter().enumerate() {
        match change.split_rename {
            Some(meta) if meta.side == SplitRenameSide::From => {
                if let Some(tracker) = meta.tracker {
                    if let Some((_, previous_from)) =
                        pending_tracked_from.insert(tracker, (arrival_index, change))
                    {
                        paired.push(clear_split_rename_meta(previous_from));
                        requires_full_refresh = true;
                    }
                } else if let Some((previous_meta, previous_from)) = pending_untracked_from.take() {
                    if are_untracked_rename_halves_adjacent(previous_meta, meta) {
                        paired.push(clear_split_rename_meta(previous_from));
                        paired.push(clear_split_rename_meta(change));
                        requires_full_refresh = true;
                    } else {
                        // Separate raw events intervened; previous From was a standalone removal.
                        paired.push(clear_split_rename_meta(previous_from));
                        pending_untracked_from = Some((meta, change));
                    }
                } else {
                    pending_untracked_from = Some((meta, change));
                }
            }
            Some(meta) if meta.side == SplitRenameSide::To => {
                let matched_from = if let Some(tracker) = meta.tracker {
                    pending_tracked_from.remove(&tracker).map(|(_, from)| from)
                } else if let Some((from_meta, from_change)) = pending_untracked_from.take() {
                    if are_untracked_rename_halves_adjacent(from_meta, meta) {
                        Some(from_change)
                    } else {
                        paired.push(clear_split_rename_meta(from_change));
                        None
                    }
                } else {
                    None
                };

                if let Some(from_change) = matched_from {
                    let old_path = Path::new(&from_change.path);
                    let new_path = Path::new(&change.path);
                    if normalize_path_for_key(old_path) == normalize_path_for_key(new_path) {
                        paired.push(FolderWatcherChange {
                            kind: FolderWatcherChangeKind::Modified,
                            path: change.path,
                            old_path: None,
                            image: change.image,
                            split_rename: None,
                        });
                    } else if same_parent_dir(old_path, new_path) && !old_path.exists() {
                        paired.push(FolderWatcherChange {
                            kind: FolderWatcherChangeKind::Renamed,
                            path: change.path,
                            old_path: Some(from_change.path),
                            image: change.image,
                            split_rename: None,
                        });
                    } else {
                        if old_path.exists() {
                            requires_full_refresh = true;
                        }
                        paired.push(clear_split_rename_meta(from_change));
                        paired.push(clear_split_rename_meta(change));
                    }
                } else {
                    paired.push(clear_split_rename_meta(change));
                }
            }
            _ => {
                if let Some((_, from_change)) = pending_untracked_from.take() {
                    paired.push(clear_split_rename_meta(from_change));
                }
                paired.push(change);
            }
        }
    }

    if let Some((_, from_change)) = pending_untracked_from {
        paired.push(clear_split_rename_meta(from_change));
    }

    if !pending_tracked_from.is_empty() {
        let mut remaining: Vec<_> = pending_tracked_from.into_values().collect();
        remaining.sort_by_key(|(arrival_index, _)| *arrival_index);
        for (_, from_change) in remaining {
            paired.push(clear_split_rename_meta(from_change));
        }
    }

    SplitRenamePairing { changes: paired, requires_full_refresh }
}

fn clear_split_rename_meta(mut change: FolderWatcherChange) -> FolderWatcherChange {
    change.split_rename = None;
    change
}

fn coalesce_repeated_changes(changes: Vec<FolderWatcherChange>) -> Vec<FolderWatcherChange> {
    let mut coalesced = Vec::new();
    let mut positions_by_key = HashMap::<String, usize>::new();

    for change in changes {
        let key = coalesce_key(&change);
        if let Some(index) = positions_by_key.get(&key).copied() {
            coalesced[index] = change;
        } else {
            positions_by_key.insert(key, coalesced.len());
            coalesced.push(change);
        }
    }

    coalesced
}

fn coalesce_key(change: &FolderWatcherChange) -> String {
    format!(
        "{:?}|{}|{}",
        change.kind,
        normalize_path_for_key(Path::new(&change.path)),
        change
            .old_path
            .as_deref()
            .map(|path| normalize_path_for_key(Path::new(path)))
            .unwrap_or_default()
    )
}

fn path_string(path: &Path) -> String {
    path.to_string_lossy().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn worker_publishes_final_overflow_without_later_events_and_stops_when_saturated() {
        let (sender, receiver) = mpsc::sync_channel(2);
        let overflow = Arc::new(AtomicBool::new(false));
        let shutdown = Arc::new(AtomicBool::new(false));
        // Saturate before starting the actual production worker loop.
        for _ in 0..3 {
            enqueue_event(&sender, &overflow, Ok(Event::new(EventKind::Any)));
        }
        let (published_tx, published_rx) = mpsc::channel();
        let (done_tx, done_rx) = mpsc::channel();
        let worker_overflow = overflow.clone();
        let worker_shutdown = shutdown.clone();
        let worker = std::thread::spawn(move || {
            run_watcher_loop(receiver, &worker_overflow, &worker_shutdown, |results, force| {
                if let Some(payload) = watcher_payload(Path::new("synthetic-root"), results, force)
                {
                    published_tx.send(payload).unwrap();
                }
            });
            done_tx.send(()).unwrap();
        });
        let first = published_rx.recv_timeout(Duration::from_secs(3)).unwrap();
        assert!(first.requires_full_refresh && first.changes.is_empty());
        // Oversized final event sets only overflow; no channel event wakes the
        // worker. Its timeout must still publish an actual final refresh hint.
        let mut final_event = Event::new(EventKind::Any);
        final_event.paths = vec![PathBuf::from("final.jpg"); RAW_EVENT_FULL_REFRESH_THRESHOLD + 1];
        enqueue_event(&sender, &overflow, Ok(final_event));
        let final_payload = published_rx.recv_timeout(Duration::from_secs(3)).unwrap();
        assert!(final_payload.requires_full_refresh && final_payload.changes.is_empty());
        for _ in 0..3 {
            enqueue_event(&sender, &overflow, Ok(Event::new(EventKind::Any)));
        }
        shutdown.store(true, Ordering::Release);
        drop(sender); // Production shutdown drops the watcher/sole producer.
        done_rx.recv_timeout(Duration::from_secs(1)).unwrap();
        worker.join().unwrap();
    }

    #[test]
    fn overflow_payload_omits_changes_even_for_existing_images() {
        let root = tempdir().unwrap();
        let path = root.path().join("image.jpg");
        std::fs::write(&path, b"synthetic").unwrap();
        let raw = vec![Ok(event(EventKind::Create(CreateKind::File), vec![path]))];
        let payload = watcher_payload(root.path(), raw, true).unwrap();
        assert!(payload.requires_full_refresh);
        assert!(payload.changes.is_empty());
    }

    #[test]
    fn saturated_ingress_retains_final_overflow_and_shutdown_independently() {
        let (sender, receiver) = mpsc::sync_channel(2);
        let overflow = AtomicBool::new(false);
        for _ in 0..1000 {
            enqueue_event(&sender, &overflow, Ok(Event::new(EventKind::Any)));
        }
        assert!(overflow.swap(false, Ordering::AcqRel));
        assert_eq!(receiver.try_iter().count(), 2);
        // An overflow arriving after the last drained event still requests a
        // final authoritative refresh; no later native event is necessary.
        let mut huge_event = Event::new(EventKind::Any);
        huge_event.paths = vec![PathBuf::from("synthetic.jpg"); 129];
        enqueue_event(&sender, &overflow, Ok(huge_event));
        assert!(overflow.swap(false, Ordering::AcqRel));
        assert!(matches!(receiver.try_recv(), Ok(WatcherMessage::Overflow)));
        let shutdown = AtomicBool::new(false);
        for _ in 0..3 {
            enqueue_event(&sender, &overflow, Ok(Event::new(EventKind::Any)));
        }
        shutdown.store(true, Ordering::Release);
        assert!(shutdown.load(Ordering::Acquire));
    }

    #[test]
    fn stale_session_teardown_preserves_the_replacement_watcher() {
        let watcher = RecommendedWatcher::new(|_| {}, Config::default()).unwrap();
        let shutdown = Arc::new(AtomicBool::new(false));
        {
            let mut active = active_watcher().lock().unwrap();
            assert!(active.is_none());
            *active = Some(FolderWatcherSession {
                _watcher: watcher,
                shutdown,
                worker: None,
                watch_id: "replacement-watch".into(),
                session_id: "replacement-session".into(),
            });
        }
        unwatch_folder_session("discarded-session");
        assert_eq!(
            active_watcher().lock().unwrap().as_ref().unwrap().session_id,
            "replacement-session"
        );
        unwatch_folder_session("replacement-session");
        assert!(active_watcher().lock().unwrap().is_none());
    }
    use notify::event::{CreateKind, DataChange, MetadataKind, RemoveKind};
    use tempfile::tempdir;

    fn event(kind: EventKind, paths: Vec<PathBuf>) -> Event {
        Event { kind, paths, attrs: Default::default() }
    }

    #[test]
    fn classifies_created_supported_images_as_added() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("new.jpg");
        std::fs::write(&image_path, b"image").unwrap();

        let classification =
            classify_notify_event(&event(EventKind::Create(CreateKind::File), vec![image_path]));

        assert!(!classification.requires_full_refresh);
        assert_eq!(classification.changes.len(), 1);
        assert_eq!(classification.changes[0].kind, FolderWatcherChangeKind::Added);
        assert_eq!(classification.changes[0].image.as_ref().unwrap().file_name, "new.jpg");
    }

    #[test]
    fn classifies_removed_supported_images_even_when_file_is_gone() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("removed.png");

        let classification =
            classify_notify_event(&event(EventKind::Remove(RemoveKind::File), vec![image_path]));

        assert!(!classification.requires_full_refresh);
        assert_eq!(classification.changes.len(), 1);
        assert_eq!(classification.changes[0].kind, FolderWatcherChangeKind::Removed);
        assert!(classification.changes[0].image.is_none());
    }

    #[test]
    fn classifies_renamed_images_with_old_and_new_paths() {
        let dir = tempdir().unwrap();
        let old_path = dir.path().join("old.jpg");
        let new_path = dir.path().join("new.jpg");
        std::fs::write(&new_path, b"image").unwrap();

        let classification = classify_notify_event(&event(
            EventKind::Modify(ModifyKind::Name(RenameMode::Both)),
            vec![old_path.clone(), new_path.clone()],
        ));

        assert!(!classification.requires_full_refresh);
        assert_eq!(classification.changes.len(), 1);
        assert_eq!(classification.changes[0].kind, FolderWatcherChangeKind::Renamed);
        let expected_old_path = path_string(&old_path);
        assert_eq!(classification.changes[0].old_path.as_deref(), Some(expected_old_path.as_str()));
        assert_eq!(classification.changes[0].path, path_string(&new_path));
    }

    #[test]
    fn pairs_split_rename_events_with_old_and_new_paths() {
        let dir = tempdir().unwrap();
        let old_path = dir.path().join("old.jpg");
        let new_path = dir.path().join("new.jpg");
        std::fs::write(&new_path, b"image").unwrap();

        let from = classify_notify_event(&event(
            EventKind::Modify(ModifyKind::Name(RenameMode::From)),
            vec![old_path.clone()],
        ));
        let to = classify_notify_event(&event(
            EventKind::Modify(ModifyKind::Name(RenameMode::To)),
            vec![new_path.clone()],
        ));
        let paired =
            pair_split_rename_changes(from.changes.into_iter().chain(to.changes).collect());

        assert!(!paired.requires_full_refresh);
        assert_eq!(paired.changes.len(), 1);
        assert_eq!(paired.changes[0].kind, FolderWatcherChangeKind::Renamed);
        let expected_old_path = path_string(&old_path);
        assert_eq!(paired.changes[0].old_path.as_deref(), Some(expected_old_path.as_str()));
        assert_eq!(paired.changes[0].path, path_string(&new_path));
    }

    #[test]
    fn falls_back_for_ambiguous_split_rename_events() {
        let dir = tempdir().unwrap();
        let old_a_path = dir.path().join("old-a.jpg");
        let old_b_path = dir.path().join("old-b.jpg");
        let new_a_path = dir.path().join("new-a.jpg");
        let new_b_path = dir.path().join("new-b.jpg");
        std::fs::write(&new_a_path, b"image").unwrap();
        std::fs::write(&new_b_path, b"image").unwrap();

        let old_a = classify_notify_event(&event(
            EventKind::Modify(ModifyKind::Name(RenameMode::From)),
            vec![old_a_path],
        ));
        let old_b = classify_notify_event(&event(
            EventKind::Modify(ModifyKind::Name(RenameMode::From)),
            vec![old_b_path],
        ));
        let new_a = classify_notify_event(&event(
            EventKind::Modify(ModifyKind::Name(RenameMode::To)),
            vec![new_a_path],
        ));
        let new_b = classify_notify_event(&event(
            EventKind::Modify(ModifyKind::Name(RenameMode::To)),
            vec![new_b_path],
        ));

        let paired = pair_split_rename_changes(
            old_a
                .changes
                .into_iter()
                .chain(old_b.changes)
                .chain(new_a.changes)
                .chain(new_b.changes)
                .collect(),
        );

        assert!(paired.requires_full_refresh);
    }

    #[test]
    fn ignores_unsupported_files() {
        let dir = tempdir().unwrap();
        let text_path = dir.path().join("notes.txt");
        std::fs::write(&text_path, b"not an image").unwrap();

        let classification =
            classify_notify_event(&event(EventKind::Create(CreateKind::File), vec![text_path]));

        assert!(!classification.requires_full_refresh);
        assert!(classification.changes.is_empty());
    }

    #[test]
    fn coalesces_repeated_modified_events_for_the_same_path() {
        let dir = tempdir().unwrap();
        let image_path = dir.path().join("photo.jpg");
        std::fs::write(&image_path, b"first").unwrap();

        let first = classify_notify_event(&event(
            EventKind::Modify(ModifyKind::Data(DataChange::Content)),
            vec![image_path.clone()],
        ));
        std::fs::write(&image_path, b"second").unwrap();
        let second = classify_notify_event(&event(
            EventKind::Modify(ModifyKind::Metadata(MetadataKind::WriteTime)),
            vec![image_path],
        ));

        let coalesced =
            coalesce_repeated_changes(first.changes.into_iter().chain(second.changes).collect());

        assert_eq!(coalesced.len(), 1);
        assert_eq!(coalesced[0].kind, FolderWatcherChangeKind::Modified);
        assert_eq!(coalesced[0].image.as_ref().unwrap().size_bytes, 6);
    }

    #[test]
    fn signal_unwatch_active_folder_returns_without_blocking_on_worker_join() {
        let watcher = RecommendedWatcher::new(|_| {}, Config::default()).unwrap();
        let shutdown = Arc::new(AtomicBool::new(false));
        let (release_tx, release_rx) = mpsc::channel::<()>();
        let (exited_tx, exited_rx) = mpsc::channel::<()>();
        let worker_shutdown = shutdown.clone();
        let worker = thread::spawn(move || {
            let _ = release_rx.recv();
            assert!(worker_shutdown.load(Ordering::Acquire));
            let _ = exited_tx.send(());
        });

        {
            let mut active = active_watcher().lock().unwrap();
            *active = Some(FolderWatcherSession {
                _watcher: watcher,
                shutdown: shutdown.clone(),
                worker: Some(worker),
                watch_id: "nonblocking-watch".into(),
                session_id: "nonblocking-session".into(),
            });
        }

        // Must return immediately while the worker thread is still blocked.
        signal_unwatch_active_folder();
        assert!(shutdown.load(Ordering::Acquire));
        assert!(active_watcher().lock().unwrap().is_none());

        release_tx.send(()).unwrap();
        exited_rx.recv_timeout(Duration::from_secs(2)).unwrap();
    }

    #[test]
    fn overflow_wakeup_cannot_be_missed_when_channel_drains_between_full_and_mark() {
        let (sender, receiver) = mpsc::sync_channel(1);
        let overflow = Arc::new(AtomicBool::new(false));
        let shutdown = Arc::new(AtomicBool::new(false));
        let (published_tx, published_rx) = mpsc::channel();
        let worker_overflow = overflow.clone();
        let worker_shutdown = shutdown.clone();
        let worker = thread::spawn(move || {
            run_watcher_loop_with_timing(
                receiver,
                &worker_overflow,
                &worker_shutdown,
                Duration::from_millis(20),
                Duration::from_millis(80),
                Duration::from_millis(40),
                |results, force| {
                    published_tx.send((results.len(), force)).unwrap();
                },
            );
        });

        // Push one event, wait for the worker to drain and go idle in recv().
        let dir = tempdir().unwrap();
        let photo = dir.path().join("photo.jpg");
        std::fs::write(&photo, b"img").unwrap();
        enqueue_event(
            &sender,
            &overflow,
            Ok(event(EventKind::Create(CreateKind::File), vec![photo])),
        );
        let (count, force) = published_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(count, 1);
        assert!(!force);

        // Give the worker a brief moment to settle in blocking receiver.recv().
        thread::sleep(Duration::from_millis(30));

        // Simulate the producer's Full-branch recovery executing after the channel
        // already drained: mark_overflow_and_wake must wake recv() immediately.
        mark_overflow_and_wake(&sender, &overflow);
        let (_, force) = published_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(force);

        shutdown.store(true, Ordering::Release);
        drop(sender);
        worker.join().unwrap();
    }

    #[test]
    fn continuous_writes_hit_max_debounce_ceiling_instead_of_starving_refresh() {
        let (sender, receiver) = mpsc::sync_channel(RAW_EVENT_FULL_REFRESH_THRESHOLD);
        let overflow = Arc::new(AtomicBool::new(false));
        let shutdown = Arc::new(AtomicBool::new(false));
        let (published_tx, published_rx) = mpsc::channel();
        let worker_overflow = overflow.clone();
        let worker_shutdown = shutdown.clone();
        let worker = thread::spawn(move || {
            run_watcher_loop_with_timing(
                receiver,
                &worker_overflow,
                &worker_shutdown,
                Duration::from_millis(120),
                Duration::from_millis(220),
                Duration::from_millis(100),
                |results, force| {
                    published_tx.send((results.len(), force, Instant::now())).unwrap();
                },
            );
        });

        let dir = tempdir().unwrap();
        let photo = dir.path().join("stream.jpg");
        std::fs::write(&photo, b"img").unwrap();
        let started = Instant::now();
        // Send events every 40ms (faster than the 120ms debounce interval) for 480ms.
        // Without a max-debounce ceiling, no batch would publish until all sends stop.
        for _ in 0..12 {
            enqueue_event(
                &sender,
                &overflow,
                Ok(event(
                    EventKind::Modify(ModifyKind::Data(DataChange::Content)),
                    vec![photo.clone()],
                )),
            );
            thread::sleep(Duration::from_millis(40));
        }

        let (count, force, first_published_at) =
            published_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(count > 0 && count < 12, "expected mid-stream flush, got {count} events");
        assert!(!force);
        assert!(
            first_published_at.saturating_duration_since(started) < Duration::from_millis(450),
            "batch starved past max debounce ceiling"
        );

        shutdown.store(true, Ordering::Release);
        drop(sender);
        worker.join().unwrap();
    }

    #[test]
    fn ignores_non_image_modify_any_and_atomic_sidecar_renames_without_full_refresh() {
        let dir = tempdir().unwrap();
        let xmp = dir.path().join("photo.xmp");
        let caption = dir.path().join("photo.caption");
        let txt = dir.path().join("notes.txt");
        let tmp = dir.path().join("photo.xmp.lightframe-tmp-123");
        std::fs::write(&xmp, b"<x:xmpmeta/>").unwrap();
        std::fs::write(&caption, b"sunset").unwrap();
        std::fs::write(&txt, b"hello").unwrap();
        std::fs::write(&tmp, b"tmp").unwrap();

        let raw = vec![
            Ok(event(EventKind::Modify(ModifyKind::Any), vec![xmp.clone()])),
            Ok(event(EventKind::Modify(ModifyKind::Any), vec![caption])),
            Ok(event(EventKind::Modify(ModifyKind::Any), vec![txt])),
            Ok(event(EventKind::Modify(ModifyKind::Any), vec![tmp])),
            Ok(event(EventKind::Modify(ModifyKind::Name(RenameMode::Any)), vec![xmp])),
        ];

        assert!(watcher_payload(dir.path(), raw, false).is_none());

        // A supported image Modify(Any) still produces a refreshable payload.
        let jpg = dir.path().join("photo.jpg");
        std::fs::write(&jpg, b"jpeg").unwrap();
        let image_payload = watcher_payload(
            dir.path(),
            vec![Ok(event(EventKind::Modify(ModifyKind::Any), vec![jpg]))],
            false,
        )
        .unwrap();
        assert!(image_payload.requires_full_refresh);
        assert_eq!(image_payload.changes.len(), 1);
        assert_eq!(image_payload.changes[0].kind, FolderWatcherChangeKind::Modified);
    }

    #[test]
    fn does_not_falsely_pair_unrelated_split_rename_events() {
        let dir = tempdir().unwrap();
        let moved_out = dir.path().join("moved-out.jpg");
        let bak_target = dir.path().join("moved-out.jpg.bak");
        let tmp_source = dir.path().join("download.tmp");
        let new_file = dir.path().join("unrelated-new.jpg");
        let other = dir.path().join("other.jpg");
        std::fs::write(&new_file, b"new-image").unwrap();
        std::fs::write(&other, b"other-image").unwrap();

        // Case 1: Intervening non-image rename events separate From(moved-out.jpg)
        // from To(unrelated-new.jpg) in the raw event stream.
        let raw_with_non_image_gap = vec![
            Ok(event(
                EventKind::Modify(ModifyKind::Name(RenameMode::From)),
                vec![moved_out.clone()],
            )),
            Ok(event(EventKind::Modify(ModifyKind::Name(RenameMode::To)), vec![bak_target])),
            Ok(event(EventKind::Modify(ModifyKind::Name(RenameMode::From)), vec![tmp_source])),
            Ok(event(EventKind::Modify(ModifyKind::Name(RenameMode::To)), vec![new_file.clone()])),
        ];
        let payload = watcher_payload(dir.path(), raw_with_non_image_gap, false).unwrap();
        assert!(!payload.requires_full_refresh);
        assert_eq!(payload.changes.len(), 2);
        assert!(payload.changes.iter().any(|c| {
            c.kind == FolderWatcherChangeKind::Removed && c.path == path_string(&moved_out)
        }));
        assert!(payload.changes.iter().any(|c| {
            c.kind == FolderWatcherChangeKind::Added && c.path == path_string(&new_file)
        }));

        // Case 2: Intervening non-rename image event breaks untrackered pairing.
        let raw_with_intervening_modify = vec![
            Ok(event(
                EventKind::Modify(ModifyKind::Name(RenameMode::From)),
                vec![moved_out.clone()],
            )),
            Ok(event(
                EventKind::Modify(ModifyKind::Data(DataChange::Content)),
                vec![other.clone()],
            )),
            Ok(event(EventKind::Modify(ModifyKind::Name(RenameMode::To)), vec![new_file.clone()])),
        ];
        let payload = watcher_payload(dir.path(), raw_with_intervening_modify, false).unwrap();
        assert!(!payload.requires_full_refresh);
        assert!(payload.changes.iter().all(|c| c.kind != FolderWatcherChangeKind::Renamed));

        // Case 3: Mismatched OS rename trackers never pair even when adjacent.
        let mut from_tracked =
            event(EventKind::Modify(ModifyKind::Name(RenameMode::From)), vec![moved_out.clone()]);
        from_tracked.attrs.set_tracker(101);
        let mut to_other_tracker =
            event(EventKind::Modify(ModifyKind::Name(RenameMode::To)), vec![new_file.clone()]);
        to_other_tracker.attrs.set_tracker(202);
        let payload =
            watcher_payload(dir.path(), vec![Ok(from_tracked), Ok(to_other_tracker)], false)
                .unwrap();
        assert!(!payload.requires_full_refresh);
        assert_eq!(payload.changes.len(), 2);
        assert!(payload.changes.iter().any(|c| {
            c.kind == FolderWatcherChangeKind::Removed && c.path == path_string(&moved_out)
        }));
        assert!(payload.changes.iter().any(|c| {
            c.kind == FolderWatcherChangeKind::Added && c.path == path_string(&new_file)
        }));

        // Case 4: Matching OS rename trackers pair cleanly even across intervening events.
        let mut from_match =
            event(EventKind::Modify(ModifyKind::Name(RenameMode::From)), vec![moved_out.clone()]);
        from_match.attrs.set_tracker(303);
        let mut to_match =
            event(EventKind::Modify(ModifyKind::Name(RenameMode::To)), vec![new_file.clone()]);
        to_match.attrs.set_tracker(303);
        let payload = watcher_payload(
            dir.path(),
            vec![
                Ok(from_match),
                Ok(event(EventKind::Modify(ModifyKind::Data(DataChange::Content)), vec![other])),
                Ok(to_match),
            ],
            false,
        )
        .unwrap();
        assert!(!payload.requires_full_refresh);
        assert!(payload.changes.iter().any(|c| {
            c.kind == FolderWatcherChangeKind::Renamed
                && c.old_path.as_deref() == Some(path_string(&moved_out).as_str())
                && c.path == path_string(&new_file)
        }));
    }
}
