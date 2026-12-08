import type { ImageFile } from '../types/image';
import { normalizeContactSheetPath } from './contactSheetSearch';
import { formatSimilarityPercent } from './similarityFilter';
import type { BestShotScore } from './tauriCommands';

export type BestShotSlice = 'all' | 'top10' | 'top25' | 'top50';

const SLICE_RATIO: Record<BestShotSlice, number> = {
  all: 1,
  top10: 0.1,
  top25: 0.25,
  top50: 0.5,
};

/**
 * Builds a lookup map from normalized image path to its BestShotScore.
 * First occurrence wins when duplicate paths appear.
 */
export function buildBestShotLookup(results: readonly BestShotScore[]): Map<string, BestShotScore> {
  const map = new Map<string, BestShotScore>();
  for (const entry of results) {
    const key = normalizeContactSheetPath(entry.path);
    if (!map.has(key)) {
      map.set(key, entry);
    }
  }
  return map;
}

/**
 * Returns folder images ranked best-first according to `results` and sliced to
 * the requested top percentage (`all`, `top10`, `top25`, `top50`).
 * Always retains at least 1 image whenever at least one input image matches `results`.
 */
export function filterBestShotImages(
  images: readonly ImageFile[],
  results: readonly BestShotScore[],
  slice: BestShotSlice
): ImageFile[] {
  if (images.length === 0 || results.length === 0) {
    return [];
  }

  const lookup = buildBestShotLookup(results);
  const matched: Array<{ image: ImageFile; score: BestShotScore; originalIndex: number }> = [];

  for (let index = 0; index < images.length; index += 1) {
    const image = images[index];
    const score = lookup.get(normalizeContactSheetPath(image.path));
    if (score) {
      matched.push({ image, score, originalIndex: index });
    }
  }

  if (matched.length === 0) {
    return [];
  }

  matched.sort(
    (left, right) =>
      left.score.rank - right.score.rank ||
      right.score.overallScore - left.score.overallScore ||
      left.originalIndex - right.originalIndex
  );

  if (slice === 'all') {
    return matched.map((entry) => entry.image);
  }

  const limit = Math.max(1, Math.ceil(matched.length * SLICE_RATIO[slice]));
  return matched.slice(0, limit).map((entry) => entry.image);
}

export function formatBestShotBadgeLabel(score: BestShotScore): string {
  return `#${score.rank} · ${formatSimilarityPercent(score.overallScore)}`;
}
