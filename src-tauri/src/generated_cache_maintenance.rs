use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

pub(crate) type RetainedCache = (usize, u64);
type Cleanup = fn(&Path) -> Option<RetainedCache>;

pub(crate) const MAX_CACHE_ENTRIES: usize = 2_000;
pub(crate) const MAX_CACHE_BYTES: u64 = 256 * 1024 * 1024;
const RESCHEDULE_COOLDOWN: Duration = Duration::from_secs(1);

static CACHE_MAINTENANCE: OnceLock<Mutex<CacheMaintenanceRegistry>> = OnceLock::new();
static SWEEP_SEQUENCE: AtomicU64 = AtomicU64::new(0);

#[derive(Default)]
struct CacheMaintenanceRegistry {
    scheduled: HashMap<PathBuf, u64>,
    reconciled: HashSet<PathBuf>,
    estimated: HashMap<PathBuf, (usize, u64)>,
    write_revisions: HashMap<PathBuf, u64>,
    retry_after: HashMap<PathBuf, Instant>,
}

struct ScheduledSweepGuard {
    root: PathBuf,
    sweep: u64,
    armed: bool,
}

impl ScheduledSweepGuard {
    fn new(root: PathBuf, sweep: u64) -> Self {
        Self { root, sweep, armed: true }
    }

    fn finish(mut self, registry: &mut CacheMaintenanceRegistry) {
        self.armed = false;
        if registry.scheduled.get(&self.root) == Some(&self.sweep) {
            registry.scheduled.remove(&self.root);
        }
    }
}

impl Drop for ScheduledSweepGuard {
    fn drop(&mut self) {
        if !self.armed {
            return;
        }
        let mut registry =
            cache_maintenance_registry().lock().unwrap_or_else(|error| error.into_inner());
        if registry.scheduled.get(&self.root) == Some(&self.sweep) {
            registry.scheduled.remove(&self.root);
            registry.reconciled.remove(&self.root);
        }
    }
}

impl CacheMaintenanceRegistry {
    fn accept_reconciliation(
        &mut self,
        root: &Path,
        revision: u64,
        retained: Option<RetainedCache>,
    ) -> bool {
        if should_reschedule_after_reconciliation(
            revision,
            self.write_revisions.get(root).copied().unwrap_or(0),
        ) {
            return false;
        }
        let Some(totals) = retained else {
            return false;
        };
        self.estimated.insert(root.to_path_buf(), totals);
        if totals.0 > MAX_CACHE_ENTRIES || totals.1 > MAX_CACHE_BYTES {
            return false;
        }
        self.reconciled.insert(root.to_path_buf());
        self.retry_after.remove(root);
        true
    }
}

fn cache_maintenance_registry() -> &'static Mutex<CacheMaintenanceRegistry> {
    CACHE_MAINTENANCE.get_or_init(|| Mutex::new(CacheMaintenanceRegistry::default()))
}

/// Ensures a generated-cache root exists and schedules at most one background reconciliation.
pub(crate) fn ensure_cache_root(cache_root: &Path, cleanup: Cleanup) -> bool {
    match std::fs::create_dir_all(cache_root) {
        Ok(_) => {
            schedule_cache_reconciliation(cache_root, cleanup);
            true
        }
        Err(error) => {
            crate::logging::warn!(
                "cache_maintenance",
                "Generated image cache unavailable at '{}': {}",
                crate::logging::redact_path(cache_root),
                error
            );
            false
        }
    }
}

/// Accounts for a generated file and schedules maintenance when the estimate is not reconciled.
pub(crate) fn record_cache_write(cache_root: &Path, bytes: u64, cleanup: Cleanup) {
    let root = cache_root.to_path_buf();
    let should_schedule = {
        let mut registry =
            cache_maintenance_registry().lock().unwrap_or_else(|error| error.into_inner());
        let revision = registry.write_revisions.entry(root.clone()).or_default();
        *revision = revision.saturating_add(1);
        let (entry_count, total_bytes) = {
            let estimate = registry.estimated.entry(root.clone()).or_default();
            estimate.0 = estimate.0.saturating_add(1);
            estimate.1 = estimate.1.saturating_add(bytes);
            *estimate
        };
        if entry_count > MAX_CACHE_ENTRIES || total_bytes > MAX_CACHE_BYTES {
            registry.reconciled.remove(&root);
        }
        !registry.reconciled.contains(&root)
    };
    if should_schedule {
        schedule_cache_reconciliation(&root, cleanup);
    }
}

fn schedule_cache_reconciliation(cache_root: &Path, cleanup: Cleanup) {
    schedule_cache_reconciliation_with(
        cache_root,
        cleanup,
        crate::media_executor::schedule_maintenance,
    );
}

fn schedule_cache_reconciliation_with(
    cache_root: &Path,
    cleanup: Cleanup,
    enqueue: impl FnOnce(String, Box<dyn FnOnce() + Send>) -> bool,
) {
    schedule_cache_reconciliation_with_cooldown(cache_root, cleanup, RESCHEDULE_COOLDOWN, enqueue);
}

fn schedule_cache_reconciliation_with_cooldown(
    cache_root: &Path,
    cleanup: Cleanup,
    cooldown: Duration,
    enqueue: impl FnOnce(String, Box<dyn FnOnce() + Send>) -> bool,
) {
    let root = cache_root.to_path_buf();
    // The registry owns logical root deduplication. A completed closure can release
    // that root before the executor physically retires its keyed job, so each
    // admitted sweep needs a unique physical identity in the executor as well.
    let sweep = SWEEP_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    {
        let mut registry = cache_maintenance_registry().lock().unwrap_or_else(|e| e.into_inner());
        if registry.reconciled.contains(&root)
            || registry.scheduled.contains_key(&root)
            || registry.retry_after.get(&root).is_some_and(|deadline| *deadline > Instant::now())
        {
            return;
        }
        registry.scheduled.insert(root.clone(), sweep);
    }
    let scheduled_root = root.clone();
    let guard = ScheduledSweepGuard::new(root.clone(), sweep);
    let accepted = enqueue(
        format!("cache:{}:{sweep}", root.display()),
        Box::new(move || {
            let guard = guard;
            let revision = cache_maintenance_registry()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .write_revisions
                .get(&root)
                .copied()
                .unwrap_or(0);
            let retained = cleanup(&root);
            let mut registry =
                cache_maintenance_registry().lock().unwrap_or_else(|e| e.into_inner());
            if registry.accept_reconciliation(&root, revision, retained) {
                guard.finish(&mut registry);
                return;
            }
            registry.reconciled.remove(&root);
            if !cooldown.is_zero() {
                registry.retry_after.insert(root.clone(), Instant::now() + cooldown);
            }
            guard.finish(&mut registry);
        }),
    );
    if !accepted {
        let mut registry = cache_maintenance_registry().lock().unwrap_or_else(|e| e.into_inner());
        if registry.scheduled.get(&scheduled_root) == Some(&sweep) {
            registry.scheduled.remove(&scheduled_root);
        }
        if !cooldown.is_zero() {
            registry.retry_after.insert(scheduled_root, Instant::now() + cooldown);
        }
    }
}

/// Invalidate a pending sweep's observation when an explicit namespace clear finishes.
pub(crate) fn invalidate_cache_accounting(root: &Path) {
    let mut registry = cache_maintenance_registry().lock().unwrap_or_else(|e| e.into_inner());
    let revision = registry.write_revisions.entry(root.to_path_buf()).or_default();
    *revision = revision.saturating_add(1);
    registry.reconciled.remove(root);
    registry.estimated.remove(root);
    registry.retry_after.remove(root);
}

fn should_reschedule_after_reconciliation(start_revision: u64, current_revision: u64) -> bool {
    start_revision != current_revision
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cache_sweep_readmission_survives_previous_executor_job_retirement() {
        fn empty_cache(_: &Path) -> Option<RetainedCache> {
            Some((0, 0))
        }

        let root = tempfile::tempdir().unwrap();
        let executor = crate::media_executor::MediaExecutor::new(2);
        let (first_finished, wait_first) = std::sync::mpsc::channel();
        let (retire_first, wait_retire) = std::sync::mpsc::channel();
        let timeout = Duration::from_secs(5);
        schedule_cache_reconciliation_with(root.path(), empty_cache, |key, work| {
            executor.schedule_maintenance(key, move || {
                work();
                // The registry has settled, but this real keyed executor job is
                // deliberately still physically present until the test releases it.
                first_finished.send(()).unwrap();
                wait_retire.recv_timeout(timeout).unwrap();
            })
        });
        wait_first.recv_timeout(timeout).unwrap();
        {
            let registry = cache_maintenance_registry().lock().unwrap();
            assert!(registry.reconciled.contains(root.path()));
            assert!(!registry.scheduled.contains_key(root.path()));
        }

        // A clear/write can make the same root eligible during that interval.
        invalidate_cache_accounting(root.path());
        let (second_finished, wait_second) = std::sync::mpsc::channel();
        schedule_cache_reconciliation_with(root.path(), empty_cache, |key, work| {
            executor.schedule_maintenance(key, move || {
                work();
                second_finished.send(()).unwrap();
            })
        });
        // Background class capacity keeps the second sweep queued while the old
        // job remains present; it must not coalesce against the finishing job.
        assert_eq!(executor.stats().queue_depth, 1);
        assert!(cache_maintenance_registry().lock().unwrap().scheduled.contains_key(root.path()));
        retire_first.send(()).unwrap();
        wait_second.recv_timeout(timeout).unwrap();
        let registry = cache_maintenance_registry().lock().unwrap();
        assert!(!registry.scheduled.contains_key(root.path()));
        assert!(registry.reconciled.contains(root.path()));
        assert_eq!(registry.estimated[root.path()], (0, 0));
        executor.shutdown();
    }

    #[test]
    fn retained_totals_survive_a_successful_scan_and_raced_or_failed_scans_are_rejected() {
        let root = Path::new("fixture-cache");
        let mut registry = CacheMaintenanceRegistry::default();
        registry.write_revisions.insert(root.into(), 7);
        assert!(registry.accept_reconciliation(root, 7, Some((1_900, 200_000_000))));
        assert_eq!(registry.estimated[root], (1_900, 200_000_000));
        registry.write_revisions.insert(root.into(), 8);
        assert!(!registry.accept_reconciliation(root, 7, Some((0, 0))));
        assert!(!registry.accept_reconciliation(root, 8, None));
        assert_eq!(registry.estimated[root], (1_900, 200_000_000));
        assert!(!registry.accept_reconciliation(root, 8, Some((2_001, 200_000_000))));
    }

    #[test]
    fn clear_invalidates_retained_accounting_and_pending_scan_revision() {
        let root = tempfile::tempdir().unwrap();
        let revision = {
            let mut registry = cache_maintenance_registry().lock().unwrap();
            registry.accept_reconciliation(root.path(), 0, Some((1_000, 123)));
            registry.write_revisions.get(root.path()).copied().unwrap_or(0)
        };
        invalidate_cache_accounting(root.path());
        let mut registry = cache_maintenance_registry().lock().unwrap();
        assert!(!registry.reconciled.contains(root.path()));
        assert!(!registry.estimated.contains_key(root.path()));
        assert!(!registry.accept_reconciliation(root.path(), revision, Some((1_000, 123))));
    }

    #[test]
    fn reconciliation_only_reschedules_when_writes_land_during_scan() {
        assert!(!should_reschedule_after_reconciliation(7, 7));
        assert!(should_reschedule_after_reconciliation(7, 8));
    }

    #[test]
    fn panicking_maintenance_sweep_releases_scheduled_guard_and_allows_subsequent_sweep() {
        fn panicking_cleanup(_: &Path) -> Option<RetainedCache> {
            panic!("simulated maintenance sweep panic");
        }
        fn healthy_cleanup(_: &Path) -> Option<RetainedCache> {
            Some((12, 4_096))
        }

        let root = tempfile::tempdir().unwrap();
        let executor = crate::media_executor::MediaExecutor::new(2);
        let (panic_done_tx, panic_done_rx) = std::sync::mpsc::channel();
        let timeout = Duration::from_secs(5);

        schedule_cache_reconciliation_with(root.path(), panicking_cleanup, |key, work| {
            executor.schedule_maintenance(key, move || {
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(work));
                assert!(result.is_err());
                panic_done_tx.send(()).unwrap();
            })
        });
        panic_done_rx.recv_timeout(timeout).unwrap();

        {
            let registry = cache_maintenance_registry().lock().unwrap();
            assert!(!registry.scheduled.contains_key(root.path()));
            assert!(!registry.reconciled.contains(root.path()));
        }

        let (recovery_done_tx, recovery_done_rx) = std::sync::mpsc::channel();
        schedule_cache_reconciliation_with(root.path(), healthy_cleanup, |key, work| {
            executor.schedule_maintenance(key, move || {
                work();
                recovery_done_tx.send(()).unwrap();
            })
        });
        recovery_done_rx.recv_timeout(timeout).unwrap();

        let registry = cache_maintenance_registry().lock().unwrap();
        assert!(!registry.scheduled.contains_key(root.path()));
        assert!(registry.reconciled.contains(root.path()));
        assert_eq!(registry.estimated[root.path()], (12, 4_096));
        executor.shutdown();
    }

    #[test]
    fn dropped_queued_sweep_releases_scheduled_guard() {
        fn healthy_cleanup(_: &Path) -> Option<RetainedCache> {
            Some((3, 512))
        }

        let root = tempfile::tempdir().unwrap();
        schedule_cache_reconciliation_with(root.path(), healthy_cleanup, |_key, work| {
            // Simulate an executor accepting and then dropping the task on shutdown.
            drop(work);
            true
        });

        let registry = cache_maintenance_registry().lock().unwrap();
        assert!(!registry.scheduled.contains_key(root.path()));
        assert!(!registry.reconciled.contains(root.path()));
    }

    #[test]
    fn write_burst_during_scan_avoids_double_scan_thrashing_and_reconciles_after_cooldown() {
        static SCAN_COUNT: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

        fn racing_once_cleanup(root: &Path) -> Option<RetainedCache> {
            let count = SCAN_COUNT.fetch_add(1, Ordering::SeqCst);
            if count == 0 {
                // Simulate concurrent cache writes arriving while the first sweep is scanning.
                let mut registry =
                    cache_maintenance_registry().lock().unwrap_or_else(|e| e.into_inner());
                let revision = registry.write_revisions.entry(root.to_path_buf()).or_default();
                *revision = revision.saturating_add(1);
            }
            Some((5, 1_024))
        }

        SCAN_COUNT.store(0, Ordering::SeqCst);
        let root = tempfile::tempdir().unwrap();
        let cooldown = Duration::from_millis(40);

        schedule_cache_reconciliation_with_cooldown(
            root.path(),
            racing_once_cleanup,
            cooldown,
            |_key, work| {
                work();
                true
            },
        );
        // Must execute only a single scan per sweep (no immediate double-scan loop).
        assert_eq!(SCAN_COUNT.load(Ordering::SeqCst), 1);
        {
            let registry = cache_maintenance_registry().lock().unwrap();
            assert!(!registry.scheduled.contains_key(root.path()));
            assert!(!registry.reconciled.contains(root.path()));
        }

        // Additional writes within the cooldown window are coalesced without thrashing.
        for _ in 0..5 {
            schedule_cache_reconciliation_with_cooldown(
                root.path(),
                racing_once_cleanup,
                cooldown,
                |_key, work| {
                    work();
                    true
                },
            );
        }
        assert_eq!(SCAN_COUNT.load(Ordering::SeqCst), 1);

        // Once the cooldown elapses, the next write runs cleanup and reconciles without starvation.
        std::thread::sleep(cooldown + Duration::from_millis(20));
        schedule_cache_reconciliation_with_cooldown(
            root.path(),
            racing_once_cleanup,
            cooldown,
            |_key, work| {
                work();
                true
            },
        );
        assert_eq!(SCAN_COUNT.load(Ordering::SeqCst), 2);
        let registry = cache_maintenance_registry().lock().unwrap();
        assert!(registry.reconciled.contains(root.path()));
        assert_eq!(registry.estimated[root.path()], (5, 1_024));
    }
}
