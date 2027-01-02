import { useEffect, useRef, useState } from 'react';
import { useAiStore } from '../state/aiStore';

interface DuplicateModeBarProps {
  clusterCount: number;
  duplicatePaths: string[];
  totalClusteredCount: number;
  onSelectDuplicates: (paths: string[]) => void;
}

function formatDuplicateSummary(clusterCount: number, totalClusteredCount: number): string {
  if (clusterCount === 0 || totalClusteredCount === 0) {
    return 'No duplicates found';
  }
  const clusterLabel = clusterCount === 1 ? 'cluster' : 'clusters';
  const photoLabel = totalClusteredCount === 1 ? 'photo' : 'photos';
  return `${clusterCount} ${clusterLabel} · ${totalClusteredCount} ${photoLabel}`;
}

function hasPendingDuplicateRescan(state: ReturnType<typeof useAiStore.getState>): boolean {
  return (
    state.pendingDuplicateThreshold !== null ||
    state.activeJob?.kind === 'findDuplicates' ||
    state.trackedActiveJobs.some((job) => job.kind === 'findDuplicates') ||
    state.pendingSearchRequest?.kind === 'findDuplicates' ||
    state.downloadPromptRequest?.kind === 'findDuplicates' ||
    state.resumeRequestAfterDownload?.kind === 'findDuplicates'
  );
}

export function DuplicateModeBar({
  clusterCount,
  duplicatePaths,
  totalClusteredCount,
  onSelectDuplicates,
}: DuplicateModeBarProps) {
  const duplicateMode = useAiStore((state) => state.duplicateMode);
  const rescanPending = useAiStore(hasPendingDuplicateRescan);
  const latestTerminalJobKey = useAiStore((state) => {
    const job = state.jobs.find((entry) => entry.kind === 'findDuplicates');
    if (!job || (job.status !== 'cancelled' && job.status !== 'failed')) {
      return null;
    }
    return `${job.jobId}:${job.status}`;
  });
  const requestFindDuplicates = useAiStore((state) => state.requestFindDuplicates);
  const exitDuplicateMode = useAiStore((state) => state.exitDuplicateMode);

  const syncedPercent = Math.round(duplicateMode.minSimilarity * 100);
  const [draftPercent, setDraftPercent] = useState(syncedPercent);
  const wasRescanPendingRef = useRef(rescanPending);
  const lastHandledTerminalJobKeyRef = useRef<string | null>(latestTerminalJobKey);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setDraftPercent(syncedPercent);
  }, [syncedPercent, duplicateMode.isActive]);

  useEffect(() => {
    const wasPending = wasRescanPendingRef.current;
    wasRescanPendingRef.current = rescanPending;
    if (wasPending && !rescanPending) {
      setDraftPercent(syncedPercent);
    }
  }, [rescanPending, syncedPercent]);

  useEffect(() => {
    if (
      latestTerminalJobKey !== null &&
      latestTerminalJobKey !== lastHandledTerminalJobKeyRef.current
    ) {
      lastHandledTerminalJobKeyRef.current = latestTerminalJobKey;
      if (!rescanPending) {
        setDraftPercent(syncedPercent);
      }
    }
  }, [latestTerminalJobKey, rescanPending, syncedPercent]);

  const handleRescan = async () => {
    try {
      await requestFindDuplicates(draftPercent / 100);
    } catch {
      if (isMountedRef.current) {
        setDraftPercent(Math.round(useAiStore.getState().duplicateMode.minSimilarity * 100));
      }
      return;
    }

    if (!isMountedRef.current) return;
    const currentState = useAiStore.getState();
    if (!hasPendingDuplicateRescan(currentState)) {
      setDraftPercent(Math.round(currentState.duplicateMode.minSimilarity * 100));
    }
  };

  if (!duplicateMode.isActive) return null;

  return (
    <div
      className="contact-sheet-similarity-bar contact-sheet-duplicate-bar"
      role="region"
      aria-label="Near-duplicate clusters filter"
    >
      <div className="similarity-bar-summary">
        <span className="similarity-bar-badge">Duplicates</span>
        <span className="similarity-bar-count">
          {formatDuplicateSummary(clusterCount, totalClusteredCount)}
        </span>
      </div>

      <div className="duplicate-bar-controls">
        <label className="similarity-bar-slider-label">
          <span>Threshold: {draftPercent}%</span>
          <input
            type="range"
            min={70}
            max={99}
            step={1}
            value={draftPercent}
            aria-label="Duplicate similarity threshold"
            onChange={(event) => setDraftPercent(Number(event.target.value))}
          />
        </label>
        <button type="button" className="top-bar-menu-item" onClick={() => void handleRescan()}>
          Rescan
        </button>
      </div>

      <div className="duplicate-bar-actions">
        <button
          type="button"
          className="top-bar-menu-item"
          disabled={duplicatePaths.length === 0}
          onClick={() => onSelectDuplicates(duplicatePaths)}
        >
          Select duplicates ({duplicatePaths.length})
        </button>
        <button type="button" className="top-bar-menu-item" onClick={exitDuplicateMode}>
          Exit duplicates
        </button>
      </div>
    </div>
  );
}
