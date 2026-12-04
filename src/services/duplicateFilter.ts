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

function collectClusterMatches(
  cluster: DuplicateCluster,
  imageByNormalizedPath: ReadonlyMap<string, ImageFile>,
  seenNormalizedPaths: Set<string>
): Array<{ image: ImageFile; member: DuplicateCluster['members'][number] }> {
  const matched: Array<{ image: ImageFile; member: DuplicateCluster['members'][number] }> = [];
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
    if (matchedEntries.length === 0) {
      continue;
    }

    clusterCount += 1;
    const clusterSize = matchedEntries.length;
    for (const { image, member } of matchedEntries) {
      orderedImages.push(image);
      clusterByPath[image.path] = {
        clusterId: cluster.clusterId,
        isBest: member.isBest,
        similarityToBest: member.similarityToBest,
        sharpnessScore: member.sharpnessScore,
        clusterSize,
      };
      if (!member.isBest) {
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
