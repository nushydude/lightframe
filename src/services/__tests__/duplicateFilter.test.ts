import { describe, expect, it } from 'vitest';
import type { ImageFile } from '../../types/image';
import type { DuplicateCluster } from '../tauriCommands';
import { applyDuplicateClusterFilter, formatDuplicateBadgeLabel } from '../duplicateFilter';

function makeImage(name: string): ImageFile {
  return {
    path: `C:\\Photos\\${name}`,
    file_name: name,
    size_bytes: 1024,
    modified_at: '2026-01-01T00:00:00Z',
    extension: 'jpg',
  };
}

describe('duplicateFilter', () => {
  it('orders images by cluster and member order, collects non-best duplicatePaths, and ignores missing files', () => {
    const images = [
      makeImage('solo.jpg'),
      makeImage('b2.jpg'),
      makeImage('a3.jpg'),
      makeImage('a1.jpg'),
      makeImage('b1.jpg'),
      makeImage('a2.jpg'),
    ];

    const clusters: DuplicateCluster[] = [
      {
        clusterId: 1,
        bestPath: 'C:\\Photos\\a2.jpg',
        members: [
          {
            path: 'C:\\Photos\\a2.jpg',
            sharpnessScore: 420,
            similarityToBest: 1,
            isBest: true,
          },
          {
            path: 'C:\\Photos\\a1.jpg',
            sharpnessScore: 210,
            similarityToBest: 0.96,
            isBest: false,
          },
          {
            path: 'C:\\Photos\\a3.jpg',
            sharpnessScore: 150,
            similarityToBest: 0.91,
            isBest: false,
          },
          {
            path: 'C:\\Photos\\deleted.jpg',
            sharpnessScore: 100,
            similarityToBest: 0.9,
            isBest: false,
          },
        ],
      },
      {
        clusterId: 2,
        bestPath: 'C:\\Photos\\b1.jpg',
        members: [
          {
            path: 'C:\\Photos\\b1.jpg',
            sharpnessScore: 300,
            similarityToBest: 1,
            isBest: true,
          },
          {
            path: 'C:\\Photos\\b2.jpg',
            sharpnessScore: 120,
            similarityToBest: 0.94,
            isBest: false,
          },
        ],
      },
    ];

    const result = applyDuplicateClusterFilter(images, clusters);

    expect(result.clusterCount).toBe(2);
    expect(result.images.map((img) => img.file_name)).toEqual([
      'a2.jpg',
      'a1.jpg',
      'a3.jpg',
      'b1.jpg',
      'b2.jpg',
    ]);
    expect(result.duplicatePaths).toEqual([
      'C:\\Photos\\a1.jpg',
      'C:\\Photos\\a3.jpg',
      'C:\\Photos\\b2.jpg',
    ]);
    expect(result.clusterByPath['C:\\Photos\\a2.jpg']).toEqual({
      clusterId: 1,
      isBest: true,
      similarityToBest: 1,
      sharpnessScore: 420,
      clusterSize: 3,
    });
    expect(result.clusterByPath['C:\\Photos\\b2.jpg']).toEqual({
      clusterId: 2,
      isBest: false,
      similarityToBest: 0.94,
      sharpnessScore: 120,
      clusterSize: 2,
    });
  });

  it('formats best and duplicate tile badges cleanly', () => {
    expect(
      formatDuplicateBadgeLabel({
        clusterId: 1,
        isBest: true,
        similarityToBest: 1,
        sharpnessScore: 300,
        clusterSize: 3,
      })
    ).toBe('#1 Best');

    expect(
      formatDuplicateBadgeLabel({
        clusterId: 2,
        isBest: false,
        similarityToBest: 0.944,
        sharpnessScore: 120,
        clusterSize: 2,
      })
    ).toBe('#2 · 94%');
  });
});
