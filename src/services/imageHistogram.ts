export interface HistogramData {
  r: Uint32Array;
  g: Uint32Array;
  b: Uint32Array;
  luma: Uint32Array;
  maxCount: number;
  pixelCount: number;
  clippedShadowsPct: number;
  clippedHighlightsPct: number;
}

export interface SampledRgba {
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

const SHADOW_CLIP_THRESHOLD = 3;
const HIGHLIGHT_CLIP_THRESHOLD = 252;
const HARD_MAX_SAMPLE_DIM = 256;

function findMaxBinCount(
  r: Uint32Array,
  g: Uint32Array,
  b: Uint32Array,
  luma: Uint32Array
): number {
  let maxCount = 1;
  for (let bin = 0; bin < 256; bin += 1) {
    maxCount = Math.max(maxCount, r[bin], g[bin], b[bin], luma[bin]);
  }
  return maxCount;
}

export function computeHistogramFromRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): HistogramData {
  const r = new Uint32Array(256);
  const g = new Uint32Array(256);
  const b = new Uint32Array(256);
  const luma = new Uint32Array(256);

  const expectedPixels =
    width > 0 && height > 0 ? Math.min(width * height, Math.floor(rgba.length / 4)) : 0;

  if (expectedPixels === 0) {
    return {
      r,
      g,
      b,
      luma,
      maxCount: 1,
      pixelCount: 0,
      clippedShadowsPct: 0,
      clippedHighlightsPct: 0,
    };
  }

  let shadowCount = 0;
  let highlightCount = 0;

  for (let i = 0; i < expectedPixels; i += 1) {
    const offset = i * 4;
    const rv = rgba[offset];
    const gv = rgba[offset + 1];
    const bv = rgba[offset + 2];
    const lv = Math.min(255, Math.max(0, Math.round(0.2126 * rv + 0.7152 * gv + 0.0722 * bv)));

    r[rv] += 1;
    g[gv] += 1;
    b[bv] += 1;
    luma[lv] += 1;

    if (lv <= SHADOW_CLIP_THRESHOLD) shadowCount += 1;
    if (lv >= HIGHLIGHT_CLIP_THRESHOLD) highlightCount += 1;
  }

  return {
    r,
    g,
    b,
    luma,
    maxCount: findMaxBinCount(r, g, b, luma),
    pixelCount: expectedPixels,
    clippedShadowsPct: (shadowCount / expectedPixels) * 100,
    clippedHighlightsPct: (highlightCount / expectedPixels) * 100,
  };
}

let scratchSampleCanvas: HTMLCanvasElement | null = null;

function getScratchSampleCanvas(): HTMLCanvasElement {
  if (!scratchSampleCanvas) {
    scratchSampleCanvas = document.createElement('canvas');
  }
  return scratchSampleCanvas;
}

export function sampleImageRgbaBounded(
  img: HTMLImageElement,
  maxDim = HARD_MAX_SAMPLE_DIM
): SampledRgba | null {
  const naturalWidth = img.naturalWidth;
  const naturalHeight = img.naturalHeight;
  if (!naturalWidth || !naturalHeight) return null;

  const boundedMax = Math.max(1, Math.min(HARD_MAX_SAMPLE_DIM, Math.round(maxDim)));
  const scale = Math.min(1, boundedMax / Math.max(naturalWidth, naturalHeight));
  const width = Math.max(1, Math.round(naturalWidth * scale));
  const height = Math.max(1, Math.round(naturalHeight * scale));

  const canvas = getScratchSampleCanvas();
  try {
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0, width, height);
    const imageData = ctx.getImageData(0, 0, width, height);
    return { data: imageData.data, width, height };
  } catch {
    return null;
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}
