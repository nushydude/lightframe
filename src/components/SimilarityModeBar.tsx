import { getFileName } from '../services/tauriCommands';
import { useAiStore } from '../state/aiStore';

interface SimilarityModeBarProps {
  matchCount: number;
}

function getSimilarityBarCopy(
  mode: 'similar' | 'semantic',
  targetPath: string | null,
  query: string | null
) {
  if (mode === 'semantic') {
    return {
      regionLabel: 'AI search results filter',
      badge: 'AI Search',
      summaryLabel: `“${query ?? ''}”`,
      summaryTitle: query ?? undefined,
      sliderPrefix: 'Min match',
      sliderAriaLabel: 'Minimum AI match threshold',
      exitLabel: 'Exit AI search',
    };
  }
  return {
    regionLabel: 'Similar images filter',
    badge: 'Similar',
    summaryLabel: targetPath ? getFileName(targetPath) : 'selected image',
    summaryTitle: targetPath ?? undefined,
    sliderPrefix: 'Min similarity',
    sliderAriaLabel: 'Minimum similarity threshold',
    exitLabel: 'Exit similar view',
  };
}

export function SimilarityModeBar({ matchCount }: SimilarityModeBarProps) {
  const similarityMode = useAiStore((state) => state.similarityMode);
  const setSimilarityMinScore = useAiStore((state) => state.setSimilarityMinScore);
  const exitSimilarityMode = useAiStore((state) => state.exitSimilarityMode);

  if (!similarityMode.isActive) return null;

  const copy = getSimilarityBarCopy(
    similarityMode.mode,
    similarityMode.targetPath,
    similarityMode.query
  );
  const minPercent = Math.round(similarityMode.minScore * 100);

  return (
    <div className="contact-sheet-similarity-bar" role="region" aria-label={copy.regionLabel}>
      <div className="similarity-bar-summary">
        <span className="similarity-bar-badge">{copy.badge}</span>
        <span className="similarity-bar-target" title={copy.summaryTitle}>
          {copy.summaryLabel}
        </span>
        <span className="similarity-bar-count">
          {matchCount} {matchCount === 1 ? 'match' : 'matches'}
        </span>
      </div>

      <label className="similarity-bar-slider-label">
        <span>
          {copy.sliderPrefix}: {minPercent}%
        </span>
        <input
          type="range"
          min={0}
          max={100}
          step={1}
          value={minPercent}
          aria-label={copy.sliderAriaLabel}
          onChange={(event) => setSimilarityMinScore(Number(event.target.value) / 100)}
        />
      </label>

      <button type="button" className="top-bar-menu-item" onClick={exitSimilarityMode}>
        {copy.exitLabel}
      </button>
    </div>
  );
}
