import { describe, expect, it } from 'vitest';
import { clampWipePercent, resolveQuadCompareIndices } from './compareModes';

describe('resolveQuadCompareIndices', () => {
  it('selects primary, secondary, and next two distinct neighbors', () => {
    expect(resolveQuadCompareIndices(0, 1, 6)).toEqual([0, 1, 2, 3]);
    expect(resolveQuadCompareIndices(2, 4, 6)).toEqual([2, 4, 5, 0]);
  });

  it('caps selection at totalCount when fewer than 4 images exist', () => {
    expect(resolveQuadCompareIndices(0, 1, 2)).toEqual([0, 1]);
    expect(resolveQuadCompareIndices(1, 2, 3)).toEqual([1, 2, 0]);
    expect(resolveQuadCompareIndices(0, 1, 0)).toEqual([]);
  });

  it('deduplicates when primary and secondary indices coincide', () => {
    expect(resolveQuadCompareIndices(1, 1, 5)).toEqual([1, 2, 3, 4]);
  });
});

describe('clampWipePercent', () => {
  it('clamps numeric values to 0..100 and falls back to 50 for non-finite values', () => {
    expect(clampWipePercent(-15)).toBe(0);
    expect(clampWipePercent(145)).toBe(100);
    expect(clampWipePercent(37.5)).toBe(37.5);
    expect(clampWipePercent(Number.NaN)).toBe(50);
  });
});
