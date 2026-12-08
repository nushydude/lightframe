import type { BestShotSlice } from '../services/bestShotFilter';
import { useAiStore } from '../state/aiStore';

interface BestShotModeBarProps {
  rankedCount: number;
  visiblePaths: string[];
  onSelectTop: (paths: string[]) => void;
}

const SLICE_OPTIONS: ReadonlyArray<{ slice: BestShotSlice; label: string }> = [
  { slice: 'all', label: 'All' },
  { slice: 'top10', label: 'Top 10%' },
  { slice: 'top25', label: 'Top 25%' },
  { slice: 'top50', label: 'Top 50%' },
];

export function BestShotModeBar({ rankedCount, visiblePaths, onSelectTop }: BestShotModeBarProps) {
  const bestShotMode = useAiStore((state) => state.bestShotMode);
  const setBestShotSlice = useAiStore((state) => state.setBestShotSlice);
  const exitBestShotMode = useAiStore((state) => state.exitBestShotMode);

  if (!bestShotMode.isActive) return null;

  const countLabel =
    rankedCount === 0
      ? 'No ranked photos'
      : visiblePaths.length < rankedCount
        ? `Showing ${visiblePaths.length} of ${rankedCount} ranked`
        : `${rankedCount} ${rankedCount === 1 ? 'photo' : 'photos'} ranked`;

  return (
    <div
      className="contact-sheet-similarity-bar contact-sheet-bestshot-bar"
      role="region"
      aria-label="AI best shots ranking"
    >
      <div className="similarity-bar-summary">
        <span className="similarity-bar-badge">Best Shots</span>
        <span className="similarity-bar-count">{countLabel}</span>
      </div>

      <div className="autotag-chip-list" role="group" aria-label="Best shot slice">
        {SLICE_OPTIONS.map(({ slice, label }) => {
          const isSelected = bestShotMode.slice === slice;
          return (
            <button
              key={slice}
              type="button"
              className={`autotag-chip ${isSelected ? 'active' : ''}`}
              aria-pressed={isSelected}
              onClick={() => setBestShotSlice(slice)}
            >
              {label}
            </button>
          );
        })}
      </div>

      <div className="duplicate-bar-actions">
        <button
          type="button"
          className="top-bar-menu-item"
          disabled={visiblePaths.length === 0}
          onClick={() => onSelectTop(visiblePaths)}
        >
          Select top ({visiblePaths.length})
        </button>
        <button type="button" className="top-bar-menu-item" onClick={exitBestShotMode}>
          Exit ranking
        </button>
      </div>
    </div>
  );
}
