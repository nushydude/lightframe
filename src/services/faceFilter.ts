import type { ImageFile } from '../types/image';
import { normalizeContactSheetPath } from './contactSheetSearch';
import type { ImageFaceAnalysis } from './tauriCommands';

export type FaceFilterMode = 'all' | 'withFaces' | 'sharpFaces' | 'softFaces';

export const DEFAULT_FACE_SHARP_THRESHOLD = 80.0;

export interface FaceFilterCounts {
  all: number;
  withFaces: number;
  sharpFaces: number;
  softFaces: number;
  softFacePaths: string[];
}

/**
 * Classifies a face-bearing image analysis as sharp when its best detected face
 * Laplacian variance meets or exceeds `threshold`.
 */
export function isFaceAnalysisSharp(
  analysis: ImageFaceAnalysis,
  threshold: number = DEFAULT_FACE_SHARP_THRESHOLD
): boolean {
  if (analysis.faceCount <= 0) {
    return false;
  }
  const effectiveThreshold = Number.isFinite(threshold) ? threshold : DEFAULT_FACE_SHARP_THRESHOLD;
  return (
    Number.isFinite(analysis.bestFaceSharpness) && analysis.bestFaceSharpness >= effectiveThreshold
  );
}

/**
 * Builds a lookup map from normalized image path to its ImageFaceAnalysis.
 * First occurrence wins when duplicate paths appear.
 */
export function buildFaceLookup(
  results: readonly ImageFaceAnalysis[]
): Map<string, ImageFaceAnalysis> {
  const map = new Map<string, ImageFaceAnalysis>();
  for (const entry of results) {
    const key = normalizeContactSheetPath(entry.path);
    if (!map.has(key)) {
      map.set(key, entry);
    }
  }
  return map;
}

/**
 * Computes counts for each FaceFilterMode and collects paths of photos with
 * soft (out-of-focus) faces for one-click portrait culling.
 */
export function computeFaceFilterCounts(
  images: readonly ImageFile[],
  results: readonly ImageFaceAnalysis[],
  threshold: number = DEFAULT_FACE_SHARP_THRESHOLD
): FaceFilterCounts {
  const lookup = buildFaceLookup(results);
  let withFaces = 0;
  let sharpFaces = 0;
  let softFaces = 0;
  const softFacePaths: string[] = [];

  for (const image of images) {
    const analysis = lookup.get(normalizeContactSheetPath(image.path));
    if (!analysis || analysis.faceCount <= 0) {
      continue;
    }
    withFaces += 1;
    if (isFaceAnalysisSharp(analysis, threshold)) {
      sharpFaces += 1;
    } else {
      softFaces += 1;
      softFacePaths.push(image.path);
    }
  }

  return {
    all: images.length,
    withFaces,
    sharpFaces,
    softFaces,
    softFacePaths,
  };
}

/**
 * Filters and orders images according to `filter`:
 * - `'all'` preserves all images in their original order.
 * - `'withFaces'`, `'sharpFaces'`, and `'softFaces'` filter to matching photos
 *   and sort descending by `bestFaceSharpness` with deterministic original-index tie-break.
 */
export function filterFaceImages(
  images: readonly ImageFile[],
  results: readonly ImageFaceAnalysis[],
  filter: FaceFilterMode,
  threshold: number = DEFAULT_FACE_SHARP_THRESHOLD
): ImageFile[] {
  if (images.length === 0) {
    return [];
  }
  if (filter === 'all') {
    return [...images];
  }

  const lookup = buildFaceLookup(results);
  const matched: Array<{ image: ImageFile; sharpness: number; originalIndex: number }> = [];

  for (let index = 0; index < images.length; index += 1) {
    const image = images[index];
    const analysis = lookup.get(normalizeContactSheetPath(image.path));
    if (!analysis || analysis.faceCount <= 0) {
      continue;
    }
    const sharp = isFaceAnalysisSharp(analysis, threshold);
    if (
      filter === 'withFaces' ||
      (filter === 'sharpFaces' && sharp) ||
      (filter === 'softFaces' && !sharp)
    ) {
      const sharpness = Number.isFinite(analysis.bestFaceSharpness)
        ? analysis.bestFaceSharpness
        : 0;
      matched.push({ image, sharpness, originalIndex: index });
    }
  }

  matched.sort(
    (left, right) => right.sharpness - left.sharpness || left.originalIndex - right.originalIndex
  );

  return matched.map((entry) => entry.image);
}

/**
 * Formats a compact Contact Sheet tile badge label for an image with detected faces.
 * Returns an empty string when no faces were detected.
 */
export function formatFaceBadgeLabel(
  analysis: ImageFaceAnalysis,
  threshold: number = DEFAULT_FACE_SHARP_THRESHOLD
): string {
  if (analysis.faceCount <= 0) {
    return '';
  }
  const faceWord = analysis.faceCount === 1 ? 'face' : 'faces';
  const focusLabel = isFaceAnalysisSharp(analysis, threshold) ? 'Sharp' : 'Soft';
  return `${analysis.faceCount} ${faceWord} · ${focusLabel}`;
}
