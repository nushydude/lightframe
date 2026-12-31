use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

pub(crate) type RetainedCache = (usize, u64);
type Cleanup = fn(&Path) -> Option<RetainedCache>;

pub(crate) const MAX_CACHE_ENTRIES: usize = 2_000;
pub(crate) const MAX_CACHE_BYTES: u64 = 256 * 1024 * 1024;

static CACHE_MAINTENANCE: OnceLock<Mutex<CacheMaintenanceRegistry>> = OnceLock::new();
static SWEEP_SEQUENCE: AtomicU64 = AtomicU64::new(0);

#[derive(Default)]
struct CacheMaintenanceRegistry {
    scheduled: HashSet<PathBuf>,
    reconciled: HashSet<PathBuf>,
    estimated: HashMap<PathBuf, (usize, u64)>,
    write_revisions: HashMap<PathBuf, u64>,
    retry_after: HashMap<PathBuf, Instant>,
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
    let root = cache_root.to_path_buf();
    {
        let mut registry = cache_maintenance_registry().lock().unwrap_or_else(|e| e.into_inner());
        if registry.reconciled.contains(&root)
            || registry.scheduled.contains(&root)
            || registry.retry_after.get(&root).is_some_and(|deadline| *deadline > Instant::now())
        {
            return;
        }
        registry.scheduled.insert(root.clone());
    }
    let scheduled_root = root.clone();
    // The registry owns logical root deduplication. A completed closure can release
    // that root before the executor physically retires its keyed job, so each
    // admitted sweep needs a unique physical identity in the executor as well.
    let sweep = SWEEP_SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let accepted = enqueue(
        format!("cache:{}:{sweep}", root.display()),
        Box::new(move || {
            // A bounded second pass handles writes racing the first scan without
            // queuing the same executor key from within its still-running job.
            for attempt in 0..2 {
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
                    registry.scheduled.remove(&root);
                    return;
                }
                registry.reconciled.remove(&root);
                if attempt == 1 || retained.is_none() {
                    registry.scheduled.remove(&root);
                    registry
                        .retry_after
                        .insert(root.clone(), Instant::now() + Duration::from_secs(1));
                    return;
                }
            }
        }),
    );
    if !accepted {
        let mut registry = cache_maintenance_registry().lock().unwrap_or_else(|e| e.into_inner());
        registry.scheduled.remove(&scheduled_root);
        registry.retry_after.insert(scheduled_root, Instant::now() + Duration::from_secs(1));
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
            assert!(!registry.scheduled.contains(root.path()));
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
        assert!(cache_maintenance_registry().lock().unwrap().scheduled.contains(root.path()));
        retire_first.send(()).unwrap();
        wait_second.recv_timeout(timeout).unwrap();
        let registry = cache_maintenance_registry().lock().unwrap();
        assert!(!registry.scheduled.contains(root.path()));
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
}
