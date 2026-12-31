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

  it('promotes the sharpest survivor when the original best image is missing', () => {
    const images = [makeImage('s1.jpg'), makeImage('s2.jpg')];
    const clusters: DuplicateCluster[] = [
      {
        clusterId: 1,
        bestPath: 'C:\\Photos\\deleted-best.jpg',
        members: [
          {
            path: 'C:\\Photos\\deleted-best.jpg',
            sharpnessScore: 500,
            similarityToBest: 1,
            isBest: true,
          },
          {
            path: 'C:\\Photos\\s1.jpg',
            sharpnessScore: 180,
            similarityToBest: 0.93,
            isBest: false,
          },
          {
            path: 'C:\\Photos\\s2.jpg',
            sharpnessScore: 340,
            similarityToBest: 0.96,
            isBest: false,
          },
        ],
      },
    ];

    const result = applyDuplicateClusterFilter(images, clusters);

    expect(result.clusterCount).toBe(1);
    expect(result.images.map((img) => img.file_name)).toEqual(['s2.jpg', 's1.jpg']);
    expect(result.duplicatePaths).toEqual(['C:\\Photos\\s1.jpg']);
    expect(result.clusterByPath['C:\\Photos\\s2.jpg']).toEqual({
      clusterId: 1,
      isBest: true,
      similarityToBest: 1,
      sharpnessScore: 340,
      clusterSize: 2,
    });
    expect(result.clusterByPath['C:\\Photos\\s1.jpg']).toEqual({
      clusterId: 1,
      isBest: false,
      similarityToBest: 0.93,
      sharpnessScore: 180,
      clusterSize: 2,
    });
  });

  it('breaks sharpness ties by lowest surviving cluster index when promoting best', () => {
    const images = [makeImage('first.jpg'), makeImage('second.jpg')];
    const clusters: DuplicateCluster[] = [
      {
        clusterId: 1,
        bestPath: 'C:\\Photos\\deleted-best.jpg',
        members: [
          {
            path: 'C:\\Photos\\deleted-best.jpg',
            sharpnessScore: 500,
            similarityToBest: 1,
            isBest: true,
          },
          {
            path: 'C:\\Photos\\first.jpg',
            sharpnessScore: 250,
            similarityToBest: 0.95,
            isBest: false,
          },
          {
            path: 'C:\\Photos\\second.jpg',
            sharpnessScore: 250,
            similarityToBest: 0.94,
            isBest: false,
          },
        ],
      },
    ];

    const result = applyDuplicateClusterFilter(images, clusters);

    expect(result.images.map((img) => img.file_name)).toEqual(['first.jpg', 'second.jpg']);
    expect(result.duplicatePaths).toEqual(['C:\\Photos\\second.jpg']);
    expect(result.clusterByPath['C:\\Photos\\first.jpg'].isBest).toBe(true);
    expect(result.clusterByPath['C:\\Photos\\second.jpg'].isBest).toBe(false);
  });

  it('skips clusters with fewer than 2 surviving members', () => {
    const images = [makeImage('only-best.jpg'), makeImage('only-dup.jpg')];
    const clusters: DuplicateCluster[] = [
      {
        clusterId: 1,
        bestPath: 'C:\\Photos\\only-best.jpg',
        members: [
          {
            path: 'C:\\Photos\\only-best.jpg',
            sharpnessScore: 400,
            similarityToBest: 1,
            isBest: true,
          },
          {
            path: 'C:\\Photos\\missing-1.jpg',
            sharpnessScore: 100,
            similarityToBest: 0.9,
            isBest: false,
          },
        ],
      },
      {
        clusterId: 2,
        bestPath: 'C:\\Photos\\missing-2.jpg',
        members: [
          {
            path: 'C:\\Photos\\missing-2.jpg',
            sharpnessScore: 400,
            similarityToBest: 1,
            isBest: true,
          },
          {
            path: 'C:\\Photos\\only-dup.jpg',
            sharpnessScore: 100,
            similarityToBest: 0.9,
            isBest: false,
          },
        ],
      },
    ];

    const result = applyDuplicateClusterFilter(images, clusters);

    expect(result.clusterCount).toBe(0);
    expect(result.images).toEqual([]);
    expect(result.duplicatePaths).toEqual([]);
    expect(result.clusterByPath).toEqual({});
  });

  it('ignores non-finite sharpnessScore values when promoting the best survivor', () => {
    const images = [makeImage('nan-first.jpg'), makeImage('finite-second.jpg')];
    const clusters: DuplicateCluster[] = [
      {
        clusterId: 1,
        bestPath: 'C:\\Photos\\deleted-best.jpg',
        members: [
          {
            path: 'C:\\Photos\\deleted-best.jpg',
            sharpnessScore: 500,
            similarityToBest: 1,
            isBest: true,
          },
          {
            path: 'C:\\Photos\\nan-first.jpg',
            sharpnessScore: Number.NaN,
            similarityToBest: 0.95,
            isBest: false,
          },
          {
            path: 'C:\\Photos\\finite-second.jpg',
            sharpnessScore: 120,
            similarityToBest: 0.92,
            isBest: false,
          },
        ],
      },
    ];

    const result = applyDuplicateClusterFilter(images, clusters);

    expect(result.images.map((img) => img.file_name)).toEqual([
      'finite-second.jpg',
      'nan-first.jpg',
    ]);
    expect(result.clusterByPath['C:\\Photos\\finite-second.jpg'].isBest).toBe(true);
    expect(result.clusterByPath['C:\\Photos\\nan-first.jpg'].isBest).toBe(false);
  });
});
