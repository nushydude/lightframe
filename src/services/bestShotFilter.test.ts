import { describe, expect, it } from 'vitest';
import type { ImageFile } from '../types/image';
import type { BestShotScore } from './tauriCommands';
import {
  buildBestShotLookup,
  filterBestShotImages,
  formatBestShotBadgeLabel,
} from './bestShotFilter';

function makeImage(path: string): ImageFile {
  const fileName = path.split(/[\\/]/).pop() ?? path;
  return {
    path,
    file_name: fileName,
    extension: 'jpg',
    size_bytes: 1024,
    modified_at: '2026-01-01T00:00:00Z',
  };
}

function makeScore(path: string, rank: number, overallScore: number): BestShotScore {
  return {
    path,
    rank,
    overallScore,
    aestheticScore: overallScore,
    sharpnessScore: overallScore,
  };
}

describe('bestShotFilter', () => {
  const images = [
    makeImage('C:\\Photos\\d.jpg'),
    makeImage('C:\\Photos\\a.jpg'),
    makeImage('C:\\Photos\\c.jpg'),
    makeImage('C:\\Photos\\b.jpg'),
    makeImage('C:\\Photos\\e.jpg'),
    makeImage('C:\\Photos\\f.jpg'),
    makeImage('C:\\Photos\\g.jpg'),
    makeImage('C:\\Photos\\h.jpg'),
    makeImage('C:\\Photos\\i.jpg'),
    makeImage('C:\\Photos\\j.jpg'),
  ];

  const scores: BestShotScore[] = [
    makeScore('C:\\Photos\\a.jpg', 1, 0.92),
    makeScore('C:\\Photos\\b.jpg', 2, 0.85),
    makeScore('C:\\Photos\\c.jpg', 3, 0.78),
    makeScore('C:\\Photos\\d.jpg', 4, 0.71),
    makeScore('C:\\Photos\\e.jpg', 5, 0.64),
    makeScore('C:\\Photos\\f.jpg', 6, 0.57),
    makeScore('C:\\Photos\\g.jpg', 7, 0.5),
    makeScore('C:\\Photos\\h.jpg', 8, 0.43),
    makeScore('C:\\Photos\\i.jpg', 9, 0.36),
    makeScore('C:\\Photos\\j.jpg', 10, 0.29),
  ];

  it('builds a path lookup keeping the first entry on duplicate paths', () => {
    const lookup = buildBestShotLookup([
      makeScore('C:\\Photos\\a.jpg', 1, 0.88),
      makeScore('C:\\Photos\\a.jpg', 2, 0.42),
    ]);
    expect(lookup.get('C:\\Photos\\a.jpg')?.rank).toBe(1);
    expect(lookup.get('C:\\Photos\\a.jpg')?.overallScore).toBe(0.88);
  });

  it('orders images best-first and applies top percentage slices', () => {
    const all = filterBestShotImages(images, scores, 'all');
    expect(all.map((img) => img.file_name)).toEqual([
      'a.jpg',
      'b.jpg',
      'c.jpg',
      'd.jpg',
      'e.jpg',
      'f.jpg',
      'g.jpg',
      'h.jpg',
      'i.jpg',
      'j.jpg',
    ]);

    expect(filterBestShotImages(images, scores, 'top10').map((img) => img.file_name)).toEqual([
      'a.jpg',
    ]);
    expect(filterBestShotImages(images, scores, 'top25').map((img) => img.file_name)).toEqual([
      'a.jpg',
      'b.jpg',
      'c.jpg',
    ]);
    expect(filterBestShotImages(images, scores, 'top50').map((img) => img.file_name)).toEqual([
      'a.jpg',
      'b.jpg',
      'c.jpg',
      'd.jpg',
      'e.jpg',
    ]);
  });

  it('keeps at least 1 image for small non-empty batches and returns empty when no match', () => {
    const tinyImages = [makeImage('C:\\Photos\\only.jpg')];
    const tinyScores = [makeScore('C:\\Photos\\only.jpg', 1, 0.77)];
    expect(filterBestShotImages(tinyImages, tinyScores, 'top10')).toHaveLength(1);
    expect(filterBestShotImages(tinyImages, [], 'all')).toEqual([]);
    expect(filterBestShotImages([], tinyScores, 'all')).toEqual([]);
  });

  it('formats rank and percentage score pill cleanly', () => {
    expect(formatBestShotBadgeLabel(makeScore('C:\\Photos\\a.jpg', 1, 0.842))).toBe('#1 · 84%');
  });
});
