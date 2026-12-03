export interface FocusPoint {
  x: number;
  y: number;
}

const DEFAULT_FOCUS_POINT: FocusPoint = { x: 0.5, y: 0.5 };
const GRID_SIZE = 8;

function computeLumaBuffer(rgba: Uint8ClampedArray, pixelCount: number): Float32Array {
  const luma = new Float32Array(pixelCount);
  for (let i = 0; i < pixelCount; i += 1) {
    const offset = i * 4;
    luma[i] = 0.2126 * rgba[offset] + 0.7152 * rgba[offset + 1] + 0.0722 * rgba[offset + 2];
  }
  return luma;
}

function accumulateLaplacianGrid(
  luma: Float32Array,
  width: number,
  height: number,
  cols: number,
  rows: number
): { cellScores: Float64Array; cellCounts: Uint32Array } {
  const cellScores = new Float64Array(cols * rows);
  const cellCounts = new Uint32Array(cols * rows);

  for (let y = 1; y < height - 1; y += 1) {
    const rowOffset = y * width;
    const cellY = Math.min(rows - 1, Math.floor((y / height) * rows));
    for (let x = 1; x < width - 1; x += 1) {
      const idx = rowOffset + x;
      const laplacian = Math.abs(
        4 * luma[idx] - luma[idx - 1] - luma[idx + 1] - luma[idx - width] - luma[idx + width]
      );
      const cellX = Math.min(cols - 1, Math.floor((x / width) * cols));
      const cellIndex = cellY * cols + cellX;
      cellScores[cellIndex] += laplacian;
      cellCounts[cellIndex] += 1;
    }
  }

  return { cellScores, cellCounts };
}

function selectBestGridCell(
  cellScores: Float64Array,
  cellCounts: Uint32Array,
  cols: number,
  rows: number
): FocusPoint {
  let bestScore = 0;
  let bestX = DEFAULT_FOCUS_POINT.x;
  let bestY = DEFAULT_FOCUS_POINT.y;

  for (let cy = 0; cy < rows; cy += 1) {
    for (let cx = 0; cx < cols; cx += 1) {
      const cellIndex = cy * cols + cx;
      const count = cellCounts[cellIndex];
      if (count === 0) continue;

      const normX = (cx + 0.5) / cols;
      const normY = (cy + 0.5) / rows;
      const distFromCenter = Math.hypot(normX - 0.5, normY - 0.5) / Math.SQRT1_2;
      const centerWeight = 1 - 0.35 * Math.min(1, distFromCenter);
      const weightedMean = (cellScores[cellIndex] / count) * centerWeight;

      if (weightedMean > bestScore) {
        bestScore = weightedMean;
        bestX = normX;
        bestY = normY;
      }
    }
  }

  return bestScore > 0 ? { x: bestX, y: bestY } : { ...DEFAULT_FOCUS_POINT };
}

export function detectSharpestFocusPoint(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): FocusPoint {
  if (width < 4 || height < 4 || rgba.length < width * height * 4) {
    return { ...DEFAULT_FOCUS_POINT };
  }

  const luma = computeLumaBuffer(rgba, width * height);
  const cols = Math.min(GRID_SIZE, Math.max(1, width - 2));
  const rows = Math.min(GRID_SIZE, Math.max(1, height - 2));
  const { cellScores, cellCounts } = accumulateLaplacianGrid(luma, width, height, cols, rows);

  return selectBestGridCell(cellScores, cellCounts, cols, rows);
}
