import { describe, expect, it } from 'vitest';
import { applySimilarityFilter, formatSimilarityPercent } from '../similarityFilter';
import type { ContactSheetSearchResult } from '../contactSheetSearch';

function makeResult(path: string, index: number): ContactSheetSearchResult {
  const fileName = path.split(/[\\/]/).pop() ?? path;
  return {
    image: {
      path,
      file_name: fileName,
      extension: 'jpg',
      size_bytes: 1000,
      modified_at: null,
      created_at: null,
    },
    sourceIndex: index,
  };
}

describe('similarityFilter', () => {
  it('filters by minimum threshold and preserves similarity rank order', () => {
    const base = [
      makeResult('C:\\Photos\\alpha.jpg', 0),
      makeResult('C:\\Photos\\beta.jpg', 1),
      makeResult('C:\\Photos\\gamma.jpg', 2),
    ];

    const { results, scoreByPath } = applySimilarityFilter(
      base,
      [
        { path: 'C:\\Photos\\gamma.jpg', score: 0.96 },
        { path: 'C:\\Photos\\alpha.jpg', score: 0.72 },
        { path: 'C:\\Photos\\beta.jpg', score: 0.35 },
      ],
      0.5
    );

    expect(results.map((r) => r.image.file_name)).toEqual(['gamma.jpg', 'alpha.jpg']);
    expect(scoreByPath.get('C:\\Photos\\gamma.jpg')).toBeCloseTo(0.96);
    expect(scoreByPath.get('C:\\Photos\\alpha.jpg')).toBeCloseTo(0.72);
    expect(scoreByPath.has('C:\\Photos\\beta.jpg')).toBe(false);
  });

  it('formats similarity scores as clamped percentages', () => {
    expect(formatSimilarityPercent(0.874)).toBe('87%');
    expect(formatSimilarityPercent(1.2)).toBe('100%');
    expect(formatSimilarityPercent(-0.1)).toBe('0%');
  });
});
