import type { ContactSheetSearchResult } from './contactSheetSearch';
import { normalizeContactSheetPath } from './contactSheetSearch';
import type { SimilarityMatch } from './tauriCommands';

export interface SimilarityFilteredResults {
  results: ContactSheetSearchResult[];
  scoreByPath: ReadonlyMap<string, number>;
}

/**
 * Filters and ranks Contact Sheet results by cosine similarity score descending.
 * Always keeps results whose normalized path appears in `matches` with `score >= minScore`.
 */
export function applySimilarityFilter(
  searchResults: ContactSheetSearchResult[],
  matches: SimilarityMatch[],
  minScore: number
): SimilarityFilteredResults {
  const scoreByNormalizedPath = new Map<string, number>();
  const rankByNormalizedPath = new Map<string, number>();

  for (let index = 0; index < matches.length; index += 1) {
    const match = matches[index];
    if (match.score < minScore) {
      continue;
    }
    const key = normalizeContactSheetPath(match.path);
    if (!scoreByNormalizedPath.has(key)) {
      scoreByNormalizedPath.set(key, match.score);
      rankByNormalizedPath.set(key, index);
    }
  }

  const scoreByPath = new Map<string, number>();
  const filtered: ContactSheetSearchResult[] = [];
  for (const entry of searchResults) {
    const key = normalizeContactSheetPath(entry.image.path);
    const score = scoreByNormalizedPath.get(key);
    if (score !== undefined) {
      filtered.push(entry);
      scoreByPath.set(entry.image.path, score);
    }
  }

  filtered.sort((left, right) => {
    const leftRank =
      rankByNormalizedPath.get(normalizeContactSheetPath(left.image.path)) ??
      Number.MAX_SAFE_INTEGER;
    const rightRank =
      rankByNormalizedPath.get(normalizeContactSheetPath(right.image.path)) ??
      Number.MAX_SAFE_INTEGER;
    return leftRank - rightRank;
  });

  return { results: filtered, scoreByPath };
}

export function formatSimilarityPercent(score: number): string {
  const clamped = Math.max(0, Math.min(1, score));
  return `${Math.round(clamped * 100)}%`;
}
