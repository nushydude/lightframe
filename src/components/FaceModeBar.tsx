import type { FaceFilterCounts, FaceFilterMode } from '../services/faceFilter';
import { useAiStore } from '../state/aiStore';

interface FaceModeBarProps {
  counts: FaceFilterCounts;
  onSelectSoftFaces: (paths: string[]) => void;
}

export function FaceModeBar({ counts, onSelectSoftFaces }: FaceModeBarProps) {
  const faceMode = useAiStore((state) => state.faceMode);
  const setFaceFilter = useAiStore((state) => state.setFaceFilter);
  const exitFaceMode = useAiStore((state) => state.exitFaceMode);

  if (!faceMode.isActive) return null;

  const filterOptions: ReadonlyArray<{ filter: FaceFilterMode; label: string }> = [
    { filter: 'all', label: `All (${counts.all})` },
    { filter: 'withFaces', label: `With Faces (${counts.withFaces})` },
    { filter: 'sharpFaces', label: `Sharp Faces (${counts.sharpFaces})` },
    { filter: 'softFaces', label: `Soft Faces (${counts.softFaces})` },
  ];

  const countLabel =
    counts.withFaces === 0
      ? 'No faces detected'
      : `${counts.withFaces} ${counts.withFaces === 1 ? 'photo' : 'photos'} with faces`;

  return (
    <div
      className="contact-sheet-similarity-bar contact-sheet-face-bar"
      role="region"
      aria-label="AI face detection filter"
    >
      <div className="similarity-bar-summary">
        <span className="similarity-bar-badge">Faces</span>
        <span className="similarity-bar-count">{countLabel}</span>
      </div>

      <div className="autotag-chip-list" role="group" aria-label="Face sharpness filter">
        {filterOptions.map(({ filter, label }) => {
          const isSelected = faceMode.filter === filter;
          return (
            <button
              key={filter}
              type="button"
              className={`autotag-chip ${isSelected ? 'active' : ''}`}
              aria-pressed={isSelected}
              onClick={() => setFaceFilter(filter)}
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
          disabled={counts.softFacePaths.length === 0}
          onClick={() => onSelectSoftFaces(counts.softFacePaths)}
        >
          Select soft faces ({counts.softFacePaths.length})
        </button>
        <button type="button" className="top-bar-menu-item" onClick={exitFaceMode}>
          Exit faces
        </button>
      </div>
    </div>
  );
}
