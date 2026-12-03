import type { ImageFile } from '../types/image';
import type { ThumbnailMetricsResult } from './tauriCommands';

const HEX_POPCOUNT = [0, 1, 1, 2, 1, 2, 2, 3, 1, 2, 2, 3, 2, 3, 3, 4] as const;

const DEFAULT_MAX_BURST_HAMMING_DISTANCE = 10;
const DEFAULT_MIN_BURST_GROUP_SIZE = 2;

export interface BurstGroup {
  id: string;
  paths: string[];
  sharpestPath: string;
  bestSharpnessScore: number;
}

export interface BurstGroupingOptions {
  maxHammingDistance?: number;
  minGroupSize?: number;
}

export interface BurstGroupingResult {
  groups: BurstGroup[];
  groupByPath: Record<string, BurstGroup>;
  sharpestPaths: Set<string>;
}

function parseHexNibble(code: number): number {
  if (code >= 48 && code <= 57) return code - 48;
  if (code >= 97 && code <= 102) return code - 87;
  if (code >= 65 && code <= 70) return code - 55;
  return -1;
}

/** Computes the Hamming distance between two 16-char (64-bit) hexadecimal dHashes. */
export function hammingDistanceHex64(a: string, b: string): number {
  if (a.length !== 16 || b.length !== 16) return 64;
  let distance = 0;
  for (let i = 0; i < 16; i += 1) {
    const na = parseHexNibble(a.charCodeAt(i));
    const nb = parseHexNibble(b.charCodeAt(i));
    if (na < 0 || nb < 0) return 64;
    distance += HEX_POPCOUNT[na ^ nb];
  }
  return distance;
}

function finalizeBurstGroup(
  index: number,
  paths: string[],
  metricsByPath: Record<string, ThumbnailMetricsResult>
): BurstGroup {
  let sharpestPath = paths[0];
  let bestSharpnessScore = metricsByPath[sharpestPath]?.sharpnessScore ?? -1;

  for (let i = 1; i < paths.length; i += 1) {
    const path = paths[i];
    const score = metricsByPath[path]?.sharpnessScore ?? -1;
    if (score > bestSharpnessScore) {
      bestSharpnessScore = score;
      sharpestPath = path;
    }
  }

  return {
    id: `burst-${index + 1}`,
    paths,
    sharpestPath,
    bestSharpnessScore: Math.max(0, bestSharpnessScore),
  };
}

/**
 * Groups visually similar consecutive shots by perceptual dHash distance and identifies
 * the sharpest frame in each burst.
 */
export function groupBurstImages(
  images: ReadonlyArray<Pick<ImageFile, 'path'>>,
  metricsByPath: Record<string, ThumbnailMetricsResult>,
  options: BurstGroupingOptions = {}
): BurstGroupingResult {
  const maxDistance = options.maxHammingDistance ?? DEFAULT_MAX_BURST_HAMMING_DISTANCE;
  const minGroupSize = Math.max(2, options.minGroupSize ?? DEFAULT_MIN_BURST_GROUP_SIZE);

  const rawGroups: string[][] = [];
  let currentPaths: string[] = [];
  let previousHash: string | null = null;

  const flushGroup = () => {
    if (currentPaths.length >= minGroupSize) {
      rawGroups.push(currentPaths);
    }
    currentPaths = [];
    previousHash = null;
  };

  for (const image of images) {
    const metrics = metricsByPath[image.path];
    if (!metrics || metrics.dhash.length !== 16) {
      flushGroup();
      continue;
    }
    if (previousHash !== null && hammingDistanceHex64(previousHash, metrics.dhash) <= maxDistance) {
      currentPaths.push(image.path);
      previousHash = metrics.dhash;
    } else {
      flushGroup();
      currentPaths = [image.path];
      previousHash = metrics.dhash;
    }
  }
  flushGroup();

  const groups: BurstGroup[] = [];
  const groupByPath: Record<string, BurstGroup> = {};
  const sharpestPaths = new Set<string>();

  for (let i = 0; i < rawGroups.length; i += 1) {
    const group = finalizeBurstGroup(i, rawGroups[i], metricsByPath);
    groups.push(group);
    sharpestPaths.add(group.sharpestPath);
    for (const path of group.paths) {
      groupByPath[path] = group;
    }
  }

  return { groups, groupByPath, sharpestPaths };
}

/**
 * Returns the non-sharpest image paths from either the burst containing `activePath`
 * or across all bursts if `activePath` is not provided.
 */
export function getNonSharpestBurstPaths(
  groups: ReadonlyArray<BurstGroup>,
  activePath?: string | null
): string[] {
  if (activePath) {
    const activeGroup = groups.find((group) => group.paths.includes(activePath));
    if (!activeGroup) return [];
    return activeGroup.paths.filter((path) => path !== activeGroup.sharpestPath);
  }
  return groups.flatMap((group) => group.paths.filter((path) => path !== group.sharpestPath));
}
