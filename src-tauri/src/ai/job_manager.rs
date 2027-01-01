//! Bounded, cancellable CPU AI job manager isolated from `MediaExecutor`.
//! Enforces a single active AI compute/download job, derives ONNX Runtime thread
//! counts from LightFrame's `PerformanceMode`, lowers Windows worker thread priority,
//! and supports two-level cancellation (cooperative flag + active ORT termination hook).

use super::{
    AiJobKind, AiJobSnapshot, AiJobStatus, BestShotScore, DuplicateCluster, ImageAutoTags,
    ImageFaceAnalysis, SimilarityMatch, SmartCropSuggestion, AI_JOB_UPDATE_EVENT,
};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter};

const MAX_RETAINED_JOBS: usize = 20;
const PROGRESS_EMIT_MIN_INTERVAL: Duration = Duration::from_millis(80);

pub type TerminateHook = Box<dyn Fn() + Send + Sync>;

/// Compute ONNX Runtime `intra_op_num_threads` from LightFrame's `PerformanceMode`.
/// Bounded for batch=1 ViT-B/32 CPU inference to avoid thread-pool spin/sync overhead.
pub fn intra_op_threads_for_mode(performance_mode: &str, available_cores: usize) -> usize {
    let cores = available_cores.max(1);
    match performance_mode {
        "lowMemory" => cores.clamp(1, 2),
        "fast" => cores.saturating_sub(2).clamp(2, 6).min(cores),
        _ => (cores / 2).clamp(1, 4),
    }
}

/// Detect available logical CPU cores and apply `intra_op_threads_for_mode`.
pub fn recommended_intra_op_threads(performance_mode: &str) -> usize {
    let cores = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(2);
    intra_op_threads_for_mode(performance_mode, cores)
}

/// Lower the current OS worker thread priority on Windows so interactive viewer work stays responsive.
pub fn set_current_thread_below_normal() {
    #[cfg(windows)]
    {
        use windows::Win32::System::Threading::{
            GetCurrentThread, SetThreadPriority, THREAD_PRIORITY_BELOW_NORMAL,
        };
        // SAFETY: `GetCurrentThread()` returns a valid pseudo-handle for the calling thread.
        unsafe {
            let _ = SetThreadPriority(GetCurrentThread(), THREAD_PRIORITY_BELOW_NORMAL);
        }
    }
}

struct ActiveJobControl {
    job_id: String,
    cancel_flag: Arc<AtomicBool>,
    terminate_hook: Arc<Mutex<Option<TerminateHook>>>,
}

#[derive(Default)]
struct ManagerState {
    active: Option<ActiveJobControl>,
    maintenance_active: bool,
    history: VecDeque<AiJobSnapshot>,
    next_revision: u64,
}

#[derive(Clone, Default)]
pub struct AiJobManager {
    inner: Arc<Mutex<ManagerState>>,
}

/// Exclusive maintenance guard preventing concurrent AI job starts while destructive
/// operations (model deletion, embedding cache clearing) are running.
/// Automatically releases the maintenance lock when dropped.
pub struct AiMaintenanceGuard {
    manager: AiJobManager,
}

impl Drop for AiMaintenanceGuard {
    fn drop(&mut self) {
        if let Ok(mut state) = self.manager.inner.lock() {
            state.maintenance_active = false;
        }
    }
}

struct ProgressThrottleState {
    last_emit: Option<Instant>,
    last_phase: String,
}

/// Execution handle owned by a running AI worker thread.
/// Automatically releases the active job slot when dropped.
pub struct AiJobHandle {
    manager: AiJobManager,
    job_id: String,
    cancel_flag: Arc<AtomicBool>,
    terminate_hook: Arc<Mutex<Option<TerminateHook>>>,
    progress_throttle: Mutex<ProgressThrottleState>,
    app: Option<AppHandle>,
    finished: bool,
}

impl AiJobHandle {
    pub fn job_id(&self) -> &str {
        &self.job_id
    }

    pub fn cancel_flag(&self) -> Arc<AtomicBool> {
        Arc::clone(&self.cancel_flag)
    }

    pub fn is_cancelled(&self) -> bool {
        self.cancel_flag.load(Ordering::SeqCst)
    }

    /// Registers a mid-inference termination hook (e.g., `ort::session::RunOptions::terminate()`).
    /// If cancellation has already been requested, invokes the hook immediately.
    pub fn set_terminate_hook(&self, hook: TerminateHook) {
        if self.is_cancelled() {
            hook();
            return;
        }
        if let Ok(mut slot) = self.terminate_hook.lock() {
            *slot = Some(hook);
        }
        if self.is_cancelled() {
            self.trigger_terminate_hook();
        }
    }

    /// Clears the active mid-inference termination hook once the inference call returns.
    pub fn clear_terminate_hook(&self) {
        if let Ok(mut slot) = self.terminate_hook.lock() {
            *slot = None;
        }
    }

    fn trigger_terminate_hook(&self) {
        if let Ok(guard) = self.terminate_hook.lock() {
            if let Some(hook) = guard.as_ref() {
                hook();
            }
        }
    }

    fn should_emit_progress(&self, phase: &str, completed: usize, total: usize) -> bool {
        let now = Instant::now();
        let Ok(mut throttle) = self.progress_throttle.lock() else {
            return true;
        };
        let phase_changed = throttle.last_phase != phase;
        let reached_end = completed >= total;
        let interval_elapsed = throttle
            .last_emit
            .is_none_or(|prev| now.duration_since(prev) >= PROGRESS_EMIT_MIN_INTERVAL);
        if phase_changed || reached_end || interval_elapsed {
            throttle.last_emit = Some(now);
            throttle.last_phase.clear();
            throttle.last_phase.push_str(phase);
            true
        } else {
            false
        }
    }

    pub fn update_progress(
        &self,
        phase: impl Into<String>,
        completed: usize,
        total: usize,
        message: Option<String>,
    ) {
        let phase = phase.into();
        let should_emit = self.should_emit_progress(&phase, completed, total);
        let snapshot = self.manager.mutate_job(&self.job_id, |job| {
            if matches!(
                job.status,
                AiJobStatus::Completed | AiJobStatus::Cancelled | AiJobStatus::Failed
            ) {
                return;
            }
            job.status = AiJobStatus::Running;
            job.phase = phase;
            job.completed = completed;
            job.total = total;
            job.message = message;
        });
        if should_emit {
            if let Some(snapshot) = snapshot {
                self.emit(&snapshot);
            }
        }
    }

    pub fn finish_completed(
        mut self,
        phase: impl Into<String>,
        completed: usize,
        total: usize,
        message: Option<String>,
        results: Option<Vec<SimilarityMatch>>,
    ) {
        self.finished = true;
        self.clear_terminate_hook();
        let phase = phase.into();
        let snapshot = self.manager.finish_job(&self.job_id, |job| {
            job.status = AiJobStatus::Completed;
            job.phase = phase;
            job.completed = completed;
            job.total = total;
            job.message = message;
            job.error = None;
            job.results = results;
        });
        if let Some(snapshot) = snapshot {
            self.emit(&snapshot);
        }
    }

    #[cfg_attr(not(windows), allow(dead_code))]
    pub fn complete_with_text(mut self, message: impl Into<String>, extracted_text: String) {
        self.finished = true;
        self.clear_terminate_hook();
        let message_text = message.into();
        let snapshot = self.manager.finish_job(&self.job_id, |job| {
            job.status = AiJobStatus::Completed;
            job.phase = "Complete".to_string();
            job.completed = job.total.max(1);
            job.total = job.total.max(1);
            job.message = Some(message_text);
            job.error = None;
            job.extracted_text = Some(extracted_text);
        });
        if let Some(snapshot) = snapshot {
            self.emit(&snapshot);
        }
    }

    pub fn complete_with_duplicates(
        mut self,
        message: impl Into<String>,
        duplicate_clusters: Vec<DuplicateCluster>,
    ) {
        self.finished = true;
        self.clear_terminate_hook();
        let message_text = message.into();
        let snapshot = self.manager.finish_job(&self.job_id, |job| {
            job.status = AiJobStatus::Completed;
            job.phase = "Complete".to_string();
            job.completed = job.total.max(1);
            job.total = job.total.max(1);
            job.message = Some(message_text);
            job.error = None;
            job.duplicate_clusters = Some(duplicate_clusters);
        });
        if let Some(snapshot) = snapshot {
            self.emit(&snapshot);
        }
    }

    pub fn complete_with_auto_tags(
        mut self,
        message: impl Into<String>,
        auto_tags: Vec<ImageAutoTags>,
    ) {
        self.finished = true;
        self.clear_terminate_hook();
        let message_text = message.into();
        let snapshot = self.manager.finish_job(&self.job_id, |job| {
            job.status = AiJobStatus::Completed;
            job.phase = "Complete".to_string();
            job.completed = job.total.max(1);
            job.total = job.total.max(1);
            job.message = Some(message_text);
            job.error = None;
            job.auto_tags = Some(auto_tags);
        });
        if let Some(snapshot) = snapshot {
            self.emit(&snapshot);
        }
    }

    pub fn finish_completed_best_shots(
        mut self,
        scores: Vec<BestShotScore>,
        message: Option<String>,
    ) {
        self.finished = true;
        self.clear_terminate_hook();
        let snapshot = self.manager.finish_job(&self.job_id, |job| {
            job.status = AiJobStatus::Completed;
            job.phase = "Complete".to_string();
            job.completed = job.total.max(1);
            job.total = job.total.max(1);
            job.message = message;
            job.error = None;
            job.best_shot_scores = Some(scores);
        });
        if let Some(snapshot) = snapshot {
            self.emit(&snapshot);
        }
    }

    pub fn finish_completed_faces(
        mut self,
        analyses: Vec<ImageFaceAnalysis>,
        message: Option<String>,
    ) {
        self.finished = true;
        self.clear_terminate_hook();
        let snapshot = self.manager.finish_job(&self.job_id, |job| {
            job.status = AiJobStatus::Completed;
            job.phase = "Complete".to_string();
            job.completed = job.total.max(1);
            job.total = job.total.max(1);
            job.message = message;
            job.error = None;
            job.face_analyses = Some(analyses);
        });
        if let Some(snapshot) = snapshot {
            self.emit(&snapshot);
        }
    }

    pub fn finish_completed_smart_crops(
        mut self,
        suggestions: Vec<SmartCropSuggestion>,
        message: Option<String>,
    ) {
        self.finished = true;
        self.clear_terminate_hook();
        let snapshot = self.manager.finish_job(&self.job_id, |job| {
            job.status = AiJobStatus::Completed;
            job.phase = "Complete".to_string();
            job.completed = job.total.max(1);
            job.total = job.total.max(1);
            job.message = message;
            job.error = None;
            job.smart_crop_suggestions = Some(suggestions);
        });
        if let Some(snapshot) = snapshot {
            self.emit(&snapshot);
        }
    }

    pub fn finish_completed_cutout(mut self, cutout_path: String, message: Option<String>) {
        self.finished = true;
        self.clear_terminate_hook();
        let snapshot = self.manager.finish_job(&self.job_id, |job| {
            job.status = AiJobStatus::Completed;
            job.phase = "Complete".to_string();
            job.completed = job.total.max(1);
            job.total = job.total.max(1);
            job.message = message;
            job.error = None;
            job.cutout_path = Some(cutout_path);
        });
        if let Some(snapshot) = snapshot {
            self.emit(&snapshot);
        }
    }

    pub fn finish_cancelled(mut self, message: Option<String>) {
        self.finished = true;
        self.clear_terminate_hook();
        let snapshot = self.manager.finish_job(&self.job_id, |job| {
            job.status = AiJobStatus::Cancelled;
            job.phase = "Cancelled".to_string();
            job.message = message.or_else(|| Some("AI job cancelled".to_string()));
            job.error = None;
        });
        if let Some(snapshot) = snapshot {
            self.emit(&snapshot);
        }
    }

    pub fn finish_failed(mut self, error: impl Into<String>) {
        self.finished = true;
        self.clear_terminate_hook();
        let error_text = error.into();
        let snapshot = self.manager.finish_job(&self.job_id, |job| {
            job.status = AiJobStatus::Failed;
            job.phase = "Failed".to_string();
            job.message = Some(error_text.clone());
            job.error = Some(error_text);
        });
        if let Some(snapshot) = snapshot {
            self.emit(&snapshot);
        }
    }

    fn emit(&self, snapshot: &AiJobSnapshot) {
        if let Some(app) = &self.app {
            let _ = app.emit(AI_JOB_UPDATE_EVENT, snapshot);
        }
    }
}

impl Drop for AiJobHandle {
    fn drop(&mut self) {
        self.clear_terminate_hook();
        if !self.finished {
            let cancelled = self.is_cancelled();
            let snapshot = self.manager.finish_job(&self.job_id, |job| {
                if cancelled {
                    job.status = AiJobStatus::Cancelled;
                    job.phase = "Cancelled".to_string();
                    job.message = Some("AI job cancelled".to_string());
                } else {
                    job.status = AiJobStatus::Failed;
                    job.phase = "Failed".to_string();
                    job.error = Some("AI worker terminated unexpectedly".to_string());
                    job.message = Some("AI worker terminated unexpectedly".to_string());
                }
            });
            if let Some(snapshot) = snapshot {
                self.emit(&snapshot);
            }
        }
    }
}

impl AiJobManager {
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn has_active_job(&self) -> bool {
        self.inner.lock().map(|state| state.active.is_some()).unwrap_or(false)
    }

    /// Acquires an exclusive maintenance lock if no AI job or maintenance operation is running.
    /// While the returned guard is held, `try_start_job` and other maintenance calls are rejected.
    pub fn try_begin_maintenance(&self, busy_error: &str) -> Result<AiMaintenanceGuard, String> {
        let mut state = self.inner.lock().map_err(|_| "AI job manager lock poisoned")?;
        if state.active.is_some() {
            return Err(busy_error.to_string());
        }
        if state.maintenance_active {
            return Err("Another AI maintenance operation is already in progress.".to_string());
        }
        state.maintenance_active = true;
        Ok(AiMaintenanceGuard { manager: self.clone() })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn try_start_job(
        &self,
        kind: AiJobKind,
        initial_phase: impl Into<String>,
        total: usize,
        session_id: Option<String>,
        target_path: Option<String>,
        query: Option<String>,
        app: Option<AppHandle>,
    ) -> Result<AiJobHandle, String> {
        let job_id = uuid::Uuid::new_v4().to_string();
        let cancel_flag = Arc::new(AtomicBool::new(false));
        let terminate_hook = Arc::new(Mutex::new(None));

        let snapshot = {
            let mut state = self.inner.lock().map_err(|_| "AI job manager lock poisoned")?;
            if state.maintenance_active {
                return Err(
                    "AI models or cache are currently being updated. Please try again shortly."
                        .to_string(),
                );
            }
            if state.active.is_some() {
                return Err(
                    "Another AI job is already running. Cancel it or wait for it to finish."
                        .to_string(),
                );
            }
            state.next_revision = state.next_revision.saturating_add(1);
            let snapshot = AiJobSnapshot {
                job_id: job_id.clone(),
                session_id,
                revision: state.next_revision,
                kind,
                status: AiJobStatus::Queued,
                phase: initial_phase.into(),
                completed: 0,
                total,
                message: None,
                error: None,
                target_path,
                query,
                results: None,
                extracted_text: None,
                duplicate_clusters: None,
                auto_tags: None,
                best_shot_scores: None,
                face_analyses: None,
                smart_crop_suggestions: None,
                cutout_path: None,
            };
            state.active = Some(ActiveJobControl {
                job_id: job_id.clone(),
                cancel_flag: Arc::clone(&cancel_flag),
                terminate_hook: Arc::clone(&terminate_hook),
            });
            state.history.push_front(snapshot.clone());
            while state.history.len() > MAX_RETAINED_JOBS {
                state.history.pop_back();
            }
            prune_older_history_payloads(&mut state.history);
            snapshot
        };

        if let Some(app_handle) = &app {
            let _ = app_handle.emit(AI_JOB_UPDATE_EVENT, &snapshot);
        }

        Ok(AiJobHandle {
            manager: self.clone(),
            job_id,
            cancel_flag,
            terminate_hook,
            progress_throttle: Mutex::new(ProgressThrottleState {
                last_emit: None,
                last_phase: String::new(),
            }),
            app,
            finished: false,
        })
    }

    pub fn cancel_job(&self, job_id: &str) -> bool {
        let hook_to_call = {
            let Ok(state) = self.inner.lock() else {
                return false;
            };
            let Some(active) = &state.active else {
                return false;
            };
            if active.job_id != job_id {
                return false;
            }
            active.cancel_flag.store(true, Ordering::SeqCst);
            Arc::clone(&active.terminate_hook)
        };

        if let Ok(guard) = hook_to_call.lock() {
            if let Some(hook) = guard.as_ref() {
                hook();
            }
        }
        true
    }

    pub fn cancel_all_jobs(&self) {
        let hook_to_call = {
            let Ok(state) = self.inner.lock() else {
                return;
            };
            let Some(active) = &state.active else {
                return;
            };
            active.cancel_flag.store(true, Ordering::SeqCst);
            Arc::clone(&active.terminate_hook)
        };

        if let Ok(guard) = hook_to_call.lock() {
            if let Some(hook) = guard.as_ref() {
                hook();
            }
        };
    }

    pub fn list_jobs(&self) -> Vec<AiJobSnapshot> {
        self.inner.lock().map(|state| state.history.iter().cloned().collect()).unwrap_or_default()
    }

    fn mutate_job(
        &self,
        job_id: &str,
        update: impl FnOnce(&mut AiJobSnapshot),
    ) -> Option<AiJobSnapshot> {
        let mut state = self.inner.lock().ok()?;
        let next_revision = state.next_revision.saturating_add(1);
        let job = state.history.iter_mut().find(|entry| entry.job_id == job_id)?;
        update(job);
        job.revision = next_revision;
        let snapshot = job.clone();
        state.next_revision = next_revision;
        Some(snapshot)
    }

    fn finish_job(
        &self,
        job_id: &str,
        update: impl FnOnce(&mut AiJobSnapshot),
    ) -> Option<AiJobSnapshot> {
        let mut state = self.inner.lock().ok()?;
        if state.active.as_ref().is_some_and(|active| active.job_id == job_id) {
            state.active = None;
        }
        let next_revision = state.next_revision.saturating_add(1);
        let snapshot = {
            let job = state.history.iter_mut().find(|entry| entry.job_id == job_id)?;
            update(job);
            job.revision = next_revision;
            job.clone()
        };
        state.next_revision = next_revision;
        prune_older_history_payloads(&mut state.history);
        Some(snapshot)
    }
}

fn strip_heavy_payloads(job: &mut AiJobSnapshot) {
    job.results = None;
    job.duplicate_clusters = None;
    job.auto_tags = None;
    job.best_shot_scores = None;
    job.face_analyses = None;
    job.smart_crop_suggestions = None;
    job.extracted_text = None;
    job.cutout_path = None;
}

fn prune_older_history_payloads(history: &mut VecDeque<AiJobSnapshot>) {
    let mut kept_completed = false;
    for job in history.iter_mut() {
        if job.status == AiJobStatus::Completed {
            if kept_completed {
                strip_heavy_payloads(job);
            } else {
                kept_completed = true;
            }
        } else if matches!(job.status, AiJobStatus::Cancelled | AiJobStatus::Failed) {
            strip_heavy_payloads(job);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    #[test]
    fn thread_counts_follow_performance_mode() {
        assert_eq!(intra_op_threads_for_mode("lowMemory", 16), 2);
        assert_eq!(intra_op_threads_for_mode("lowMemory", 1), 1);
        assert_eq!(intra_op_threads_for_mode("balanced", 16), 4);
        assert_eq!(intra_op_threads_for_mode("balanced", 8), 4);
        assert_eq!(intra_op_threads_for_mode("balanced", 4), 2);
        assert_eq!(intra_op_threads_for_mode("balanced", 1), 1);
        assert_eq!(intra_op_threads_for_mode("fast", 16), 6);
        assert_eq!(intra_op_threads_for_mode("fast", 6), 4);
        assert_eq!(intra_op_threads_for_mode("fast", 4), 2);
        assert_eq!(intra_op_threads_for_mode("fast", 2), 2);
        assert_eq!(intra_op_threads_for_mode("fast", 1), 1);
    }

    #[test]
    fn enforces_single_active_job_concurrency() {
        let manager = AiJobManager::default();
        let handle = manager
            .try_start_job(
                AiJobKind::FindSimilar,
                "Starting",
                10,
                Some("sess-1".into()),
                None,
                None,
                None,
            )
            .expect("first job should start");

        assert!(manager.has_active_job());
        let second = manager.try_start_job(
            AiJobKind::DownloadModel,
            "Downloading",
            100,
            None,
            None,
            None,
            None,
        );
        assert!(second.is_err());

        handle.finish_completed("Done", 10, 10, None, None);
        assert!(!manager.has_active_job());

        let next = manager
            .try_start_job(AiJobKind::DownloadModel, "Downloading", 100, None, None, None, None)
            .expect("second job should start after first completes");
        next.finish_cancelled(None);
        assert!(!manager.has_active_job());
    }

    #[test]
    fn tracks_session_id_and_monotonic_revisions() {
        let manager = AiJobManager::default();
        let handle = manager
            .try_start_job(
                AiJobKind::FindSimilar,
                "Starting",
                10,
                Some("session-abc".into()),
                None,
                None,
                None,
            )
            .expect("job should start");
        let r1 = manager.list_jobs()[0].revision;
        assert_eq!(manager.list_jobs()[0].session_id.as_deref(), Some("session-abc"));
        assert!(r1 >= 1);

        handle.update_progress("Scanning", 3, 10, None);
        let r2 = manager.list_jobs()[0].revision;
        assert!(r2 > r1);

        handle.finish_completed("Done", 10, 10, None, None);
        let r3 = manager.list_jobs()[0].revision;
        assert!(r3 > r2);
    }

    #[test]
    fn cancel_triggers_flag_and_terminate_hook() {
        let manager = AiJobManager::default();
        let handle = manager
            .try_start_job(AiJobKind::FindSimilar, "Embedding", 5, None, None, None, None)
            .expect("job should start");
        let job_id = handle.job_id().to_string();

        let terminate_calls = Arc::new(AtomicUsize::new(0));
        let terminate_calls_clone = Arc::clone(&terminate_calls);
        handle.set_terminate_hook(Box::new(move || {
            terminate_calls_clone.fetch_add(1, Ordering::SeqCst);
        }));

        assert!(manager.cancel_job(&job_id));
        assert!(handle.is_cancelled());
        assert_eq!(terminate_calls.load(Ordering::SeqCst), 1);

        handle.finish_cancelled(Some("Cancelled by user".into()));
        let jobs = manager.list_jobs();
        assert_eq!(jobs.len(), 1);
        assert_eq!(jobs[0].status, AiJobStatus::Cancelled);
        assert_eq!(jobs[0].message.as_deref(), Some("Cancelled by user"));
    }

    #[test]
    fn dropping_unfinished_handle_releases_slot() {
        let manager = AiJobManager::default();
        {
            let _handle = manager
                .try_start_job(AiJobKind::FindSimilar, "Running", 3, None, None, None, None)
                .expect("job should start");
            assert!(manager.has_active_job());
        }
        assert!(!manager.has_active_job());
        let jobs = manager.list_jobs();
        assert_eq!(jobs[0].status, AiJobStatus::Failed);
    }

    #[test]
    fn progress_throttles_rapid_same_phase_emits_while_updating_snapshot() {
        let manager = AiJobManager::default();
        let handle = manager
            .try_start_job(AiJobKind::FindSimilar, "Starting", 10, None, None, None, None)
            .expect("job should start");

        assert!(handle.should_emit_progress("Scanning folder", 1, 10));
        assert!(!handle.should_emit_progress("Scanning folder", 2, 10));
        // Phase transition and completion bypass throttle immediately.
        assert!(handle.should_emit_progress("Ranking", 2, 10));
        assert!(!handle.should_emit_progress("Ranking", 3, 10));
        assert!(handle.should_emit_progress("Ranking", 10, 10));

        // In-memory history always reflects the latest progress even when throttled.
        handle.update_progress("Scanning folder", 4, 10, Some("4/10".into()));
        handle.update_progress("Scanning folder", 5, 10, Some("5/10".into()));
        let jobs = manager.list_jobs();
        assert_eq!(jobs[0].completed, 5);
        assert_eq!(jobs[0].message.as_deref(), Some("5/10"));
        handle.finish_cancelled(None);
    }

    #[test]
    fn history_keeps_heavy_payload_only_for_most_recent_completed_job() {
        let manager = AiJobManager::default();

        let first = manager
            .try_start_job(AiJobKind::FindSimilar, "Scanning", 2, None, None, None, None)
            .expect("first job should start");
        first.finish_completed(
            "Complete",
            2,
            2,
            Some("First done".into()),
            Some(vec![SimilarityMatch { path: "a.jpg".into(), score: 0.99 }]),
        );
        assert!(manager.list_jobs()[0].results.is_some());

        let second = manager
            .try_start_job(AiJobKind::FindDuplicates, "Indexing", 2, None, None, None, None)
            .expect("second job should start");
        // While second job is running, first completed job retains its payload.
        assert!(manager.list_jobs()[1].results.is_some());

        second.complete_with_duplicates(
            "Found 1 cluster",
            vec![DuplicateCluster {
                cluster_id: 1,
                best_path: "a.jpg".into(),
                members: Vec::new(),
            }],
        );

        let jobs = manager.list_jobs();
        assert_eq!(jobs.len(), 2);
        // Most recent completed job keeps its payload.
        assert!(jobs[0].duplicate_clusters.is_some());
        // Older completed job has its heavy payload stripped while keeping metadata.
        assert!(jobs[1].results.is_none());
        assert_eq!(jobs[1].status, AiJobStatus::Completed);
        assert_eq!(jobs[1].message.as_deref(), Some("First done"));
    }

    #[test]
    fn maintenance_guard_excludes_jobs_and_concurrent_maintenance() {
        let manager = AiJobManager::default();

        // Active job blocks maintenance.
        let job = manager
            .try_start_job(AiJobKind::FindSimilar, "Running", 5, None, None, None, None)
            .expect("job should start");
        let err = manager
            .try_begin_maintenance("Cannot delete while running")
            .err()
            .expect("maintenance must fail while job is active");
        assert_eq!(err, "Cannot delete while running");
        job.finish_completed("Done", 5, 5, None, None);

        // Active maintenance blocks both job starts and second maintenance.
        let guard = manager
            .try_begin_maintenance("Cannot delete while running")
            .expect("maintenance should acquire when idle");
        assert!(manager
            .try_start_job(AiJobKind::FindSimilar, "Running", 5, None, None, None, None)
            .is_err());
        assert!(manager.try_begin_maintenance("busy").is_err());

        // Dropping the guard releases the lock cleanly.
        drop(guard);
        let next = manager
            .try_start_job(AiJobKind::FindSimilar, "Running", 5, None, None, None, None)
            .expect("job should start after maintenance completes");
        next.finish_cancelled(None);
    }
}
