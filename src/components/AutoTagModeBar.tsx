import type { AutoTagCount } from '../services/autoTagFilter';
import { useAiStore } from '../state/aiStore';

interface AutoTagModeBarProps {
  tagCounts: AutoTagCount[];
  totalCount: number;
}

export function AutoTagModeBar({ tagCounts, totalCount }: AutoTagModeBarProps) {
  const autoTagMode = useAiStore((state) => state.autoTagMode);
  const selectAutoTag = useAiStore((state) => state.selectAutoTag);
  const exitAutoTagMode = useAiStore((state) => state.exitAutoTagMode);

  if (!autoTagMode.isActive) return null;

  return (
    <div
      className="contact-sheet-similarity-bar contact-sheet-autotag-bar"
      role="region"
      aria-label="AI auto-tag category filter"
    >
      <div className="similarity-bar-summary">
        <span className="similarity-bar-badge">AI Tags</span>
        {tagCounts.length === 0 && (
          <span className="similarity-bar-count">No matching categories</span>
        )}
      </div>

      <div className="autotag-chip-list" role="group" aria-label="Category tags">
        <button
          type="button"
          className={`autotag-chip ${autoTagMode.selectedTag === null ? 'active' : ''}`}
          aria-pressed={autoTagMode.selectedTag === null}
          onClick={() => selectAutoTag(null)}
        >
          All ({totalCount})
        </button>
        {tagCounts.map(({ label, count }) => {
          const isSelected = autoTagMode.selectedTag === label;
          return (
            <button
              key={label}
              type="button"
              className={`autotag-chip ${isSelected ? 'active' : ''}`}
              aria-pressed={isSelected}
              onClick={() => selectAutoTag(isSelected ? null : label)}
            >
              {label} ({count})
            </button>
          );
        })}
      </div>

      <div className="duplicate-bar-actions">
        <button type="button" className="top-bar-menu-item" onClick={exitAutoTagMode}>
          Exit tags
        </button>
      </div>
    </div>
  );
}
