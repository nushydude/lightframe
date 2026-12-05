import { describe, expect, it } from 'vitest';
import type { ImageFile } from '../../types/image';
import type { ImageAutoTags } from '../tauriCommands';
import { applyAutoTagFilter, buildAutoTagCounts, formatAutoTagBadgeLabel } from '../autoTagFilter';

function makeImage(name: string): ImageFile {
  return {
    path: `C:\\Photos\\${name}`,
    file_name: name,
    size_bytes: 1024,
    modified_at: '2026-01-01T00:00:00Z',
    extension: 'jpg',
  };
}

describe('autoTagFilter', () => {
  const images = [
    makeImage('beach.jpg'),
    makeImage('portrait.jpg'),
    makeImage('forest.jpg'),
    makeImage('untagged.jpg'),
  ];

  const results: ImageAutoTags[] = [
    {
      path: 'C:\\Photos\\beach.jpg',
      tags: [
        { label: 'Beach & Water', score: 0.34 },
        { label: 'Nature', score: 0.28 },
      ],
    },
    {
      path: 'C:\\Photos\\portrait.jpg',
      tags: [
        { label: 'People', score: 0.31 },
        { label: 'Portraits', score: 0.31 },
      ],
    },
    {
      path: 'C:\\Photos\\forest.jpg',
      tags: [{ label: 'Nature', score: 0.42 }],
    },
    {
      path: 'C:\\Photos\\deleted.jpg',
      tags: [{ label: 'Vehicles', score: 0.5 }],
    },
  ];

  it('builds sorted category counts for current-folder images only', () => {
    const counts = buildAutoTagCounts(images, results);
    expect(counts).toEqual([
      { label: 'Nature', count: 2 },
      { label: 'Beach & Water', count: 1 },
      { label: 'People', count: 1 },
      { label: 'Portraits', count: 1 },
    ]);
  });

  it('preserves image order and maps top tags when selectedTag is null', () => {
    const filtered = applyAutoTagFilter(images, results, null);
    expect(filtered.images.map((img) => img.file_name)).toEqual([
      'beach.jpg',
      'portrait.jpg',
      'forest.jpg',
      'untagged.jpg',
    ]);
    expect(filtered.topTagByPath['C:\\Photos\\beach.jpg']).toEqual({
      label: 'Beach & Water',
      score: 0.34,
    });
    expect(filtered.topTagByPath['C:\\Photos\\portrait.jpg']).toEqual({
      label: 'People',
      score: 0.31,
    });
    expect(filtered.topTagByPath['C:\\Photos\\forest.jpg']).toEqual({
      label: 'Nature',
      score: 0.42,
    });
    expect(filtered.topTagByPath['C:\\Photos\\untagged.jpg']).toBeUndefined();
  });

  it('filters to matching tag sorted by score descending with original-order tie-break', () => {
    const tiedResults: ImageAutoTags[] = [
      { path: 'C:\\Photos\\beach.jpg', tags: [{ label: 'Nature', score: 0.28 }] },
      { path: 'C:\\Photos\\portrait.jpg', tags: [{ label: 'Nature', score: 0.28 }] },
      { path: 'C:\\Photos\\forest.jpg', tags: [{ label: 'Nature', score: 0.42 }] },
    ];

    const filtered = applyAutoTagFilter(images, tiedResults, 'Nature');
    expect(filtered.images.map((img) => img.file_name)).toEqual([
      'forest.jpg',
      'beach.jpg',
      'portrait.jpg',
    ]);
    expect(filtered.topTagByPath['C:\\Photos\\forest.jpg']).toEqual({
      label: 'Nature',
      score: 0.42,
    });
    expect(filtered.topTagByPath['C:\\Photos\\beach.jpg']).toEqual({
      label: 'Nature',
      score: 0.28,
    });
  });

  it('formats auto-tag tile badges cleanly', () => {
    expect(formatAutoTagBadgeLabel({ label: 'Nature', score: 0.294 })).toBe('Nature · 29%');
    expect(formatAutoTagBadgeLabel({ label: 'People', score: 0.316 })).toBe('People · 32%');
  });
});
