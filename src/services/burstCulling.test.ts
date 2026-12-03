import { describe, expect, it } from 'vitest';
import { getNonSharpestBurstPaths, groupBurstImages, hammingDistanceHex64 } from './burstCulling';
import type { ThumbnailMetricsResult } from './tauriCommands';

describe('burstCulling', () => {
  it('computes exact 64-bit Hamming distance for hex dHashes', () => {
    expect(hammingDistanceHex64('0000000000000000', '0000000000000000')).toBe(0);
    expect(hammingDistanceHex64('0000000000000000', 'ffffffffffffffff')).toBe(64);
    expect(hammingDistanceHex64('000000000000000f', '0000000000000000')).toBe(4);
    expect(hammingDistanceHex64('a5a5a5a5a5a5a5a5', '5a5a5a5a5a5a5a5a')).toBe(64);
    expect(hammingDistanceHex64('invalid', '0000000000000000')).toBe(64);
  });

  it('groups visually similar consecutive shots and identifies the sharpest frame', () => {
    const images = [
      { path: 'a.jpg' },
      { path: 'b.jpg' },
      { path: 'c.jpg' },
      { path: 'd.jpg' },
      { path: 'e.jpg' },
    ];
    const metrics: Record<string, ThumbnailMetricsResult> = {
      'a.jpg': { path: 'a.jpg', sharpnessScore: 120, dhash: '0000000000000000' },
      'b.jpg': { path: 'b.jpg', sharpnessScore: 480, dhash: '0000000000000003' }, // dist 2
      'c.jpg': { path: 'c.jpg', sharpnessScore: 210, dhash: '0000000000000007' }, // dist 1 from b
      'd.jpg': { path: 'd.jpg', sharpnessScore: 900, dhash: 'ffffffffffffffff' }, // distinct shot
      'e.jpg': { path: 'e.jpg', sharpnessScore: 300, dhash: '0f0f0f0f0f0f0f0f' }, // distinct shot
    };

    const result = groupBurstImages(images, metrics);
    expect(result.groups).toHaveLength(1);
    expect(result.groups[0].paths).toEqual(['a.jpg', 'b.jpg', 'c.jpg']);
    expect(result.groups[0].sharpestPath).toBe('b.jpg');
    expect(result.groups[0].bestSharpnessScore).toBe(480);
    expect(result.sharpestPaths.has('b.jpg')).toBe(true);
    expect(result.groupByPath['a.jpg']?.id).toBe('burst-1');
    expect(result.groupByPath['d.jpg']).toBeUndefined();
  });

  it('returns non-sharpest paths for active burst or all bursts', () => {
    const images = [{ path: '1.jpg' }, { path: '2.jpg' }, { path: '3.jpg' }, { path: '4.jpg' }];
    const metrics: Record<string, ThumbnailMetricsResult> = {
      '1.jpg': { path: '1.jpg', sharpnessScore: 50, dhash: '1111111111111111' },
      '2.jpg': { path: '2.jpg', sharpnessScore: 200, dhash: '1111111111111113' },
      '3.jpg': { path: '3.jpg', sharpnessScore: 400, dhash: 'eeeeeeeeeeeeeeee' },
      '4.jpg': { path: '4.jpg', sharpnessScore: 150, dhash: 'eeeeeeeeeeeeeeef' },
    };

    const { groups } = groupBurstImages(images, metrics);
    expect(groups).toHaveLength(2);
    expect(getNonSharpestBurstPaths(groups, '1.jpg')).toEqual(['1.jpg']);
    expect(getNonSharpestBurstPaths(groups, '3.jpg')).toEqual(['4.jpg']);
    expect(getNonSharpestBurstPaths(groups, 'missing.jpg')).toEqual([]);
    expect(getNonSharpestBurstPaths(groups)).toEqual(['1.jpg', '4.jpg']);
  });
});
