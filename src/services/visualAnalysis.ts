import type { LookAdjustments } from '../state/viewerAnalysisStore';

const DEFAULT_FOCUS_PEAKING_THRESHOLD = 48;
const SHADOW_CLIP_MAX = 3;
const HIGHLIGHT_CLIP_MIN = 252;

function toLumaBuffer(rgba: Uint8ClampedArray, pixelCount: number): Float32Array {
  const luma = new Float32Array(pixelCount);
  for (let i = 0; i < pixelCount; i += 1) {
    const offset = i * 4;
    luma[i] = 0.2126 * rgba[offset] + 0.7152 * rgba[offset + 1] + 0.0722 * rgba[offset + 2];
  }
  return luma;
}

export function computeFocusPeakingMask(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  threshold = DEFAULT_FOCUS_PEAKING_THRESHOLD
): Uint8ClampedArray {
  const mask = new Uint8ClampedArray(Math.max(0, width * height * 4));
  if (width < 3 || height < 3 || rgba.length < width * height * 4) {
    return mask;
  }

  const luma = toLumaBuffer(rgba, width * height);
  const safeThreshold = Math.max(1, threshold);

  for (let y = 1; y < height - 1; y += 1) {
    const row = y * width;
    const prevRow = row - width;
    const nextRow = row + width;

    for (let x = 1; x < width - 1; x += 1) {
      const gx =
        -luma[prevRow + x - 1] +
        luma[prevRow + x + 1] -
        2 * luma[row + x - 1] +
        2 * luma[row + x + 1] -
        luma[nextRow + x - 1] +
        luma[nextRow + x + 1];

      const gy =
        -luma[prevRow + x - 1] -
        2 * luma[prevRow + x] -
        luma[prevRow + x + 1] +
        luma[nextRow + x - 1] +
        2 * luma[nextRow + x] +
        luma[nextRow + x + 1];

      const magnitude = Math.hypot(gx, gy) / 4;
      if (magnitude >= safeThreshold) {
        const out = (row + x) * 4;
        mask[out] = 0;
        mask[out + 1] = 245;
        mask[out + 2] = 212;
        mask[out + 3] = 210;
      }
    }
  }

  return mask;
}

export function computeClippingMask(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): Uint8ClampedArray {
  const pixelCount =
    width > 0 && height > 0 ? Math.min(width * height, Math.floor(rgba.length / 4)) : 0;
  const mask = new Uint8ClampedArray(Math.max(0, width * height * 4));

  for (let i = 0; i < pixelCount; i += 1) {
    const offset = i * 4;
    const r = rgba[offset];
    const g = rgba[offset + 1];
    const b = rgba[offset + 2];

    if (r >= HIGHLIGHT_CLIP_MIN && g >= HIGHLIGHT_CLIP_MIN && b >= HIGHLIGHT_CLIP_MIN) {
      mask[offset] = 255;
      mask[offset + 1] = 59;
      mask[offset + 2] = 48;
      mask[offset + 3] = 200;
    } else if (r <= SHADOW_CLIP_MAX && g <= SHADOW_CLIP_MAX && b <= SHADOW_CLIP_MAX) {
      mask[offset] = 45;
      mask[offset + 1] = 136;
      mask[offset + 2] = 255;
      mask[offset + 3] = 200;
    }
  }

  return mask;
}

export function buildLookPreviewFilter(adjustments: LookAdjustments): string {
  const { exposure, contrast, saturation, temperature } = adjustments;
  if (exposure === 0 && contrast === 0 && saturation === 0 && temperature === 0) {
    return '';
  }

  const parts: string[] = [];
  if (exposure !== 0) {
    const brightness = Math.max(0.2, Math.min(2, 1 + exposure / 100));
    parts.push(`brightness(${brightness.toFixed(2)})`);
  }
  if (contrast !== 0) {
    const contrastVal = Math.max(0.2, Math.min(2, 1 + contrast / 100));
    parts.push(`contrast(${contrastVal.toFixed(2)})`);
  }
  if (saturation !== 0) {
    const satVal = Math.max(0, Math.min(2, 1 + saturation / 100));
    parts.push(`saturate(${satVal.toFixed(2)})`);
  }
  if (temperature > 0) {
    const sepia = Math.min(0.6, (temperature / 100) * 0.45);
    const hue = Math.round(-(temperature / 100) * 14);
    parts.push(`sepia(${sepia.toFixed(2)})`);
    if (hue !== 0) parts.push(`hue-rotate(${hue}deg)`);
  } else if (temperature < 0) {
    const hue = Math.round((-temperature / 100) * 24);
    if (hue !== 0) parts.push(`hue-rotate(${hue}deg)`);
  }

  return parts.join(' ');
}
