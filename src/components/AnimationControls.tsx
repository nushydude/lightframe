interface AnimationControlsProps {
  frameCount: number;
  currentFrame: number;
  isPlaying: boolean;
  isLoadingFrame?: boolean;
  onTogglePlayPause: () => void;
  onStepPrev: () => void;
  onStepNext: () => void;
  onSeekFrame: (frameIndex: number) => void;
}

/**
 * Minimal floating playback and frame-stepping pill shown only for animated images.
 */
export function AnimationControls({
  frameCount,
  currentFrame,
  isPlaying,
  isLoadingFrame = false,
  onTogglePlayPause,
  onStepPrev,
  onStepNext,
  onSeekFrame,
}: AnimationControlsProps) {
  if (frameCount <= 1) return null;

  return (
    <div
      className="animation-controls"
      role="toolbar"
      aria-label="Animation playback controls"
      onMouseDown={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
    >
      <button
        type="button"
        className="animation-control-btn"
        onClick={onStepPrev}
        title="Previous frame (,)"
        aria-label="Previous frame"
      >
        ‹
      </button>
      <button
        type="button"
        className="animation-control-btn primary"
        onClick={onTogglePlayPause}
        title={isPlaying ? 'Pause animation' : 'Play animation'}
        aria-label={isPlaying ? 'Pause animation' : 'Play animation'}
      >
        {isPlaying ? 'Pause' : 'Play'}
      </button>
      <button
        type="button"
        className="animation-control-btn"
        onClick={onStepNext}
        title="Next frame (.)"
        aria-label="Next frame"
      >
        ›
      </button>
      <input
        type="range"
        className="animation-scrubber"
        min={0}
        max={frameCount - 1}
        value={currentFrame}
        onChange={(event) => onSeekFrame(Number(event.target.value))}
        aria-label="Animation frame scrubber"
      />
      <span className="animation-frame-counter" aria-live="polite">
        Frame {currentFrame + 1} / {frameCount}
        {isLoadingFrame ? '…' : ''}
      </span>
    </div>
  );
}
