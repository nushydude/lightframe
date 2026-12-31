import type { LongPressFeedbackState } from '../hooks/useLongPressContextMenu';

interface LongPressIndicatorProps {
  feedback: LongPressFeedbackState | null;
}

export function LongPressIndicator({ feedback }: LongPressIndicatorProps) {
  if (!feedback) {
    return null;
  }

  return (
    <div
      className="long-press-indicator"
      aria-hidden="true"
      style={{ left: feedback.x, top: feedback.y }}
    >
      <svg className="long-press-indicator-ring" viewBox="0 0 44 44">
        <circle className="long-press-indicator-track" cx="22" cy="22" r="18" />
        <circle className="long-press-indicator-progress" cx="22" cy="22" r="18" />
      </svg>
    </div>
  );
}
