import { getFileName } from '../services/tauriCommands';
import { useAiStore } from '../state/aiStore';

interface SimilarityModeBarProps {
  matchCount: number;
}

export function SimilarityModeBar({ matchCount }: SimilarityModeBarProps) {
  const similarityMode = useAiStore((state) => state.similarityMode);
  const setSimilarityMinScore = useAiStore((state) => state.setSimilarityMinScore);
  const exitSimilarityMode = useAiStore((state) => state.exitSimilarityMode);

  if (!similarityMode.isActive) return null;

  const targetName = similarityMode.targetPath
    ? getFileName(similarityMode.targetPath)
    : 'selected image';
  const minPercent = Math.round(similarityMode.minScore * 100);

  return (
    <div className="contact-sheet-similarity-bar" role="region" aria-label="Similar images filter">
      <div className="similarity-bar-summary">
        <span className="similarity-bar-badge">Similar</span>
        <span className="similarity-bar-target" title={similarityMode.targetPath ?? undefined}>
          {targetName}
        </span>
        <span className="similarity-bar-count">
          {matchCount} {matchCount === 1 ? 'match' : 'matches'}
        </span>
      </div>

      <label className="similarity-bar-slider-label">
        <span>Min similarity: {minPercent}%</span>
        <input
          type="range"
          min={0}
          max={100}
          step={1}
          value={minPercent}
          aria-label="Minimum similarity threshold"
          onChange={(event) => setSimilarityMinScore(Number(event.target.value) / 100)}
        />
      </label>

      <button type="button" className="top-bar-menu-item" onClick={exitSimilarityMode}>
        Exit similar view
      </button>
    </div>
  );
}
