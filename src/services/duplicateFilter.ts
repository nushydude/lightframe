import type { ImageFile } from '../types/image';
import { normalizeContactSheetPath } from './contactSheetSearch';
import { formatSimilarityPercent } from './similarityFilter';
import type { DuplicateCluster } from './tauriCommands';

export interface DuplicateClusterTileInfo {
  clusterId: number;
  isBest: boolean;
  similarityToBest: number;
  sharpnessScore: number;
  clusterSize: number;
}

interface DuplicateClusterFilterResult {
  images: ImageFile[];
  clusterByPath: Record<string, DuplicateClusterTileInfo>;
  duplicatePaths: string[];
  clusterCount: number;
}

function buildImageLookup(images: readonly ImageFile[]): Map<string, ImageFile> {
  const lookup = new Map<string, ImageFile>();
  for (const image of images) {
    const key = normalizeContactSheetPath(image.path);
    if (!lookup.has(key)) {
      lookup.set(key, image);
    }
  }
  return lookup;
}

type ClusterEntry = { image: ImageFile; member: DuplicateCluster['members'][number] };

function collectClusterMatches(
  cluster: DuplicateCluster,
  imageByNormalizedPath: ReadonlyMap<string, ImageFile>,
  seenNormalizedPaths: Set<string>
): ClusterEntry[] {
  const matched: ClusterEntry[] = [];
  for (const member of cluster.members) {
    const key = normalizeContactSheetPath(member.path);
    if (seenNormalizedPaths.has(key)) {
      continue;
    }
    const image = imageByNormalizedPath.get(key);
    if (!image) {
      continue;
    }
    seenNormalizedPaths.add(key);
    matched.push({ image, member });
  }
  return matched;
}

function normalizeSharpnessScore(score: number | undefined): number {
  return typeof score === 'number' && Number.isFinite(score) ? score : -Infinity;
}

function resolveBestClusterEntryIndex(entries: readonly ClusterEntry[]): number {
  const explicitBestIndex = entries.findIndex(({ member }) => member.isBest);
  if (explicitBestIndex !== -1) {
    return explicitBestIndex;
  }

  let bestIndex = 0;
  let bestScore = normalizeSharpnessScore(entries[0]?.member.sharpnessScore);
  for (let i = 1; i < entries.length; i += 1) {
    const score = normalizeSharpnessScore(entries[i].member.sharpnessScore);
    if (score > bestScore) {
      bestIndex = i;
      bestScore = score;
    }
  }
  return bestIndex;
}

function orderClusterEntries(entries: readonly ClusterEntry[], bestIndex: number): ClusterEntry[] {
  if (bestIndex === 0) {
    return [...entries];
  }
  const bestEntry = entries[bestIndex];
  return [bestEntry, ...entries.filter((_, index) => index !== bestIndex)];
}

/**
 * Filters and orders folder images according to near-duplicate clusters.
 * Preserves cluster order (`clusterId` ascending) and member order (best first).
 */
export function applyDuplicateClusterFilter(
  images: readonly ImageFile[],
  clusters: readonly DuplicateCluster[]
): DuplicateClusterFilterResult {
  const imageByNormalizedPath = buildImageLookup(images);
  const orderedImages: ImageFile[] = [];
  const clusterByPath: Record<string, DuplicateClusterTileInfo> = {};
  const duplicatePaths: string[] = [];
  const seenNormalizedPaths = new Set<string>();
  let clusterCount = 0;

  for (const cluster of clusters) {
    const matchedEntries = collectClusterMatches(
      cluster,
      imageByNormalizedPath,
      seenNormalizedPaths
    );
    if (matchedEntries.length < 2) {
      continue;
    }

    const bestIndex = resolveBestClusterEntryIndex(matchedEntries);
    const bestEntry = matchedEntries[bestIndex];
    const orderedEntries = orderClusterEntries(matchedEntries, bestIndex);

    clusterCount += 1;
    const clusterSize = orderedEntries.length;
    for (const entry of orderedEntries) {
      const { image, member } = entry;
      const isBest = entry === bestEntry;
      orderedImages.push(image);
      clusterByPath[image.path] = {
        clusterId: cluster.clusterId,
        isBest,
        similarityToBest: isBest && !member.isBest ? 1 : member.similarityToBest,
        sharpnessScore: member.sharpnessScore,
        clusterSize,
      };
      if (!isBest) {
        duplicatePaths.push(image.path);
      }
    }
  }

  return {
    images: orderedImages,
    clusterByPath,
    duplicatePaths,
    clusterCount,
  };
}

export function formatDuplicateBadgeLabel(info: DuplicateClusterTileInfo): string {
  if (info.isBest) {
    return `#${info.clusterId} Best`;
  }
  return `#${info.clusterId} · ${formatSimilarityPercent(info.similarityToBest)}`;
}
