import { describe, expect, it } from 'vitest';
import type { ImageFile } from '../types/image';
import type { ImageFaceAnalysis } from './tauriCommands';
import {
  buildFaceLookup,
  computeFaceFilterCounts,
  DEFAULT_FACE_SHARP_THRESHOLD,
  filterFaceImages,
  formatFaceBadgeLabel,
  isFaceAnalysisSharp,
} from './faceFilter';

function makeImage(path: string, fileName: string): ImageFile {
  return {
    path,
    file_name: fileName,
    extension: 'jpg',
    size_bytes: 1024,
    modified_at: '2026-01-01T00:00:00Z',
  };
}

function makeAnalysis(
  path: string,
  faceCount: number,
  bestFaceSharpness: number,
  overallSharpness = 100
): ImageFaceAnalysis {
  return {
    path,
    faceCount,
    faces: Array.from({ length: faceCount }, (_, index) => ({
      x: 0.1 + index * 0.2,
      y: 0.1,
      width: 0.2,
      height: 0.2,
      confidence: 0.9,
      sharpnessScore: bestFaceSharpness,
    })),
    bestFaceSharpness,
    overallSharpness,
  };
}

describe('faceFilter', () => {
  const images: ImageFile[] = [
    makeImage('C:\\Photos\\landscape.jpg', 'landscape.jpg'),
    makeImage('C:\\Photos\\soft_portrait.jpg', 'soft_portrait.jpg'),
    makeImage('C:\\Photos\\sharp_portrait.jpg', 'sharp_portrait.jpg'),
    makeImage('C:\\Photos\\group_sharp.jpg', 'group_sharp.jpg'),
  ];

  const analyses: ImageFaceAnalysis[] = [
    makeAnalysis('C:\\Photos\\landscape.jpg', 0, 0, 200),
    makeAnalysis('C:\\Photos\\soft_portrait.jpg', 1, 35.0, 110),
    makeAnalysis('C:\\Photos\\sharp_portrait.jpg', 1, 145.0, 120),
    makeAnalysis('C:\\Photos\\group_sharp.jpg', 3, 210.0, 130),
  ];

  it('classifies sharp vs soft face analyses deterministically using threshold', () => {
    expect(isFaceAnalysisSharp(makeAnalysis('a.jpg', 0, 500))).toBe(false);
    expect(isFaceAnalysisSharp(makeAnalysis('a.jpg', 1, DEFAULT_FACE_SHARP_THRESHOLD - 0.1))).toBe(
      false
    );
    expect(isFaceAnalysisSharp(makeAnalysis('a.jpg', 1, DEFAULT_FACE_SHARP_THRESHOLD))).toBe(true);
    expect(isFaceAnalysisSharp(makeAnalysis('a.jpg', 2, Number.NaN))).toBe(false);
  });

  it('builds a normalized path lookup where first occurrence wins', () => {
    const lookup = buildFaceLookup([
      makeAnalysis('C:\\Photos\\a.jpg', 2, 180),
      makeAnalysis('C:\\Photos\\a.jpg', 1, 20),
    ]);
    expect(lookup.size).toBe(1);
    expect(lookup.get('C:\\Photos\\a.jpg')?.faceCount).toBe(2);
  });

  it('computes counts and soft face paths for culling', () => {
    const counts = computeFaceFilterCounts(images, analyses);
    expect(counts).toEqual({
      all: 4,
      withFaces: 3,
      sharpFaces: 2,
      softFaces: 1,
      softFacePaths: ['C:\\Photos\\soft_portrait.jpg'],
    });
  });

  it('filters and sorts face-filtered modes by bestFaceSharpness descending', () => {
    expect(filterFaceImages(images, analyses, 'all').map((img) => img.file_name)).toEqual([
      'landscape.jpg',
      'soft_portrait.jpg',
      'sharp_portrait.jpg',
      'group_sharp.jpg',
    ]);

    expect(filterFaceImages(images, analyses, 'withFaces').map((img) => img.file_name)).toEqual([
      'group_sharp.jpg',
      'sharp_portrait.jpg',
      'soft_portrait.jpg',
    ]);

    expect(filterFaceImages(images, analyses, 'sharpFaces').map((img) => img.file_name)).toEqual([
      'group_sharp.jpg',
      'sharp_portrait.jpg',
    ]);

    expect(filterFaceImages(images, analyses, 'softFaces').map((img) => img.file_name)).toEqual([
      'soft_portrait.jpg',
    ]);
  });

  it('formats compact face badges for singular, plural, sharp, soft, and zero faces', () => {
    expect(formatFaceBadgeLabel(makeAnalysis('a.jpg', 0, 0))).toBe('');
    expect(formatFaceBadgeLabel(makeAnalysis('a.jpg', 1, 145))).toBe('1 face · Sharp');
    expect(formatFaceBadgeLabel(makeAnalysis('a.jpg', 1, 42))).toBe('1 face · Soft');
    expect(formatFaceBadgeLabel(makeAnalysis('a.jpg', 3, 210))).toBe('3 faces · Sharp');
    expect(formatFaceBadgeLabel(makeAnalysis('a.jpg', 2, 20))).toBe('2 faces · Soft');
  });
});
