import { useEffect, useState } from 'react';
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

export function DuplicateModeBar({
  clusterCount,
  duplicatePaths,
  totalClusteredCount,
  onSelectDuplicates,
}: DuplicateModeBarProps) {
  const duplicateMode = useAiStore((state) => state.duplicateMode);
  const requestFindDuplicates = useAiStore((state) => state.requestFindDuplicates);
  const exitDuplicateMode = useAiStore((state) => state.exitDuplicateMode);

  const syncedPercent = Math.round(duplicateMode.minSimilarity * 100);
  const [draftPercent, setDraftPercent] = useState(syncedPercent);

  useEffect(() => {
    setDraftPercent(syncedPercent);
  }, [syncedPercent]);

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
        <button
          type="button"
          className="top-bar-menu-item"
          onClick={() => void requestFindDuplicates(draftPercent / 100)}
        >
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
