import type { NormalizedCropRect } from '../services/cropMath';

export type CropPreviewLayout = {
  elementWidth: number;
  elementHeight: number;
  offsetLeftInElement: number;
  offsetTopInElement: number;
  renderedWidth: number;
  renderedHeight: number;
};

function clamp01(value: number): number {
  return Math.min(1, Math.max(0, value));
}

function formatPercent(ratio: number): string {
  return `${Number((clamp01(ratio) * 100).toFixed(4))}%`;
}

export function getPreviewClipPath(
  rect: NormalizedCropRect,
  layout?: CropPreviewLayout | null
): string {
  if (
    !layout ||
    layout.elementWidth <= 0 ||
    layout.elementHeight <= 0 ||
    layout.renderedWidth <= 0 ||
    layout.renderedHeight <= 0
  ) {
    const top = formatPercent(rect.y);
    const right = formatPercent(1 - (rect.x + rect.width));
    const bottom = formatPercent(1 - (rect.y + rect.height));
    const left = formatPercent(rect.x);
    return `inset(${top} ${right} ${bottom} ${left})`;
  }

  const left = formatPercent(
    (layout.offsetLeftInElement + rect.x * layout.renderedWidth) / layout.elementWidth
  );
  const top = formatPercent(
    (layout.offsetTopInElement + rect.y * layout.renderedHeight) / layout.elementHeight
  );
  const right = formatPercent(
    1 -
      (layout.offsetLeftInElement + (rect.x + rect.width) * layout.renderedWidth) /
        layout.elementWidth
  );
  const bottom = formatPercent(
    1 -
      (layout.offsetTopInElement + (rect.y + rect.height) * layout.renderedHeight) /
        layout.elementHeight
  );
  return `inset(${top} ${right} ${bottom} ${left})`;
}
