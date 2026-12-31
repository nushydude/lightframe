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

function normalizeQuarterTurnRotation(rotation: number): 0 | 90 | 180 | 270 {
  const normalized = (((Math.round(rotation / 90) * 90) % 360) + 360) % 360;
  if (normalized === 90 || normalized === 180 || normalized === 270) {
    return normalized;
  }
  return 0;
}

function inverseRotateCropRect(rect: NormalizedCropRect, rotation: number): NormalizedCropRect {
  switch (normalizeQuarterTurnRotation(rotation)) {
    case 90:
      return {
        x: rect.y,
        y: 1 - (rect.x + rect.width),
        width: rect.height,
        height: rect.width,
      };
    case 180:
      return {
        x: 1 - (rect.x + rect.width),
        y: 1 - (rect.y + rect.height),
        width: rect.width,
        height: rect.height,
      };
    case 270:
      return {
        x: 1 - (rect.y + rect.height),
        y: rect.x,
        width: rect.height,
        height: rect.width,
      };
    case 0:
      return rect;
  }
}

export function getPreviewClipPath(
  rect: NormalizedCropRect,
  layout?: CropPreviewLayout | null,
  rotation = 0
): string {
  const localRect = inverseRotateCropRect(rect, rotation);
  if (
    !layout ||
    layout.elementWidth <= 0 ||
    layout.elementHeight <= 0 ||
    layout.renderedWidth <= 0 ||
    layout.renderedHeight <= 0
  ) {
    const top = formatPercent(localRect.y);
    const right = formatPercent(1 - (localRect.x + localRect.width));
    const bottom = formatPercent(1 - (localRect.y + localRect.height));
    const left = formatPercent(localRect.x);
    return `inset(${top} ${right} ${bottom} ${left})`;
  }

  const left = formatPercent(
    (layout.offsetLeftInElement + localRect.x * layout.renderedWidth) / layout.elementWidth
  );
  const top = formatPercent(
    (layout.offsetTopInElement + localRect.y * layout.renderedHeight) / layout.elementHeight
  );
  const right = formatPercent(
    1 -
      (layout.offsetLeftInElement + (localRect.x + localRect.width) * layout.renderedWidth) /
        layout.elementWidth
  );
  const bottom = formatPercent(
    1 -
      (layout.offsetTopInElement + (localRect.y + localRect.height) * layout.renderedHeight) /
        layout.elementHeight
  );
  return `inset(${top} ${right} ${bottom} ${left})`;
}
