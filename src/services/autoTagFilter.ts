import type { ImageFile } from '../types/image';
import { normalizeContactSheetPath } from './contactSheetSearch';
import { formatSimilarityPercent } from './similarityFilter';
import type { AutoTagScore, ImageAutoTags } from './tauriCommands';

export interface AutoTagCount {
  label: string;
  count: number;
}

interface AutoTagFilterResult {
  images: ImageFile[];
  topTagByPath: Record<string, AutoTagScore>;
}

function buildTagsByNormalizedPath(results: readonly ImageAutoTags[]): Map<string, AutoTagScore[]> {
  const map = new Map<string, AutoTagScore[]>();
  for (const entry of results) {
    const key = normalizeContactSheetPath(entry.path);
    if (!map.has(key)) {
      map.set(key, entry.tags);
    }
  }
  return map;
}

function pickTopTag(tags: readonly AutoTagScore[]): AutoTagScore | undefined {
  let best: AutoTagScore | undefined;
  for (const tag of tags) {
    if (
      !best ||
      tag.score > best.score ||
      (tag.score === best.score && tag.label.localeCompare(best.label) < 0)
    ) {
      best = tag;
    }
  }
  return best;
}

/**
 * Counts how many images in the current folder carry each zero-shot tag.
 * Sorted by count descending, then label ascending.
 */
export function buildAutoTagCounts(
  images: readonly ImageFile[],
  results: readonly ImageAutoTags[]
): AutoTagCount[] {
  const tagsByPath = buildTagsByNormalizedPath(results);
  const counts = new Map<string, number>();

  for (const image of images) {
    const tags = tagsByPath.get(normalizeContactSheetPath(image.path));
    if (!tags || tags.length === 0) {
      continue;
    }
    const seenLabels = new Set<string>();
    for (const tag of tags) {
      if (seenLabels.has(tag.label)) {
        continue;
      }
      seenLabels.add(tag.label);
      counts.set(tag.label, (counts.get(tag.label) ?? 0) + 1);
    }
  }

  return Array.from(counts.entries())
    .map(([label, count]) => ({ label, count }))
    .sort((left, right) => right.count - left.count || left.label.localeCompare(right.label));
}

function applyUnfilteredAutoTags(
  images: readonly ImageFile[],
  tagsByPath: ReadonlyMap<string, AutoTagScore[]>
): AutoTagFilterResult {
  const topTagByPath: Record<string, AutoTagScore> = {};
  for (const image of images) {
    const tags = tagsByPath.get(normalizeContactSheetPath(image.path));
    const top = tags ? pickTopTag(tags) : undefined;
    if (top) {
      topTagByPath[image.path] = top;
    }
  }
  return {
    images: [...images],
    topTagByPath,
  };
}

function applySelectedAutoTag(
  images: readonly ImageFile[],
  tagsByPath: ReadonlyMap<string, AutoTagScore[]>,
  selectedTag: string
): AutoTagFilterResult {
  const matched: Array<{ image: ImageFile; tag: AutoTagScore; originalIndex: number }> = [];
  for (let index = 0; index < images.length; index += 1) {
    const image = images[index];
    const tags = tagsByPath.get(normalizeContactSheetPath(image.path));
    const matchingTag = tags?.find((tag) => tag.label === selectedTag);
    if (matchingTag) {
      matched.push({ image, tag: matchingTag, originalIndex: index });
    }
  }

  matched.sort(
    (left, right) => right.tag.score - left.tag.score || left.originalIndex - right.originalIndex
  );

  const orderedImages: ImageFile[] = [];
  const topTagByPath: Record<string, AutoTagScore> = {};
  for (const entry of matched) {
    orderedImages.push(entry.image);
    topTagByPath[entry.image.path] = entry.tag;
  }

  return {
    images: orderedImages,
    topTagByPath,
  };
}

/**
 * Filters and ranks folder images for Auto-Tag mode.
 * When `selectedTag` is null, preserves original image order and maps each tagged
 * image to its highest-scoring tag.
 * When `selectedTag` is non-null, keeps only matching images sorted by that tag's
 * score descending (preserving original index on ties).
 */
export function applyAutoTagFilter(
  images: readonly ImageFile[],
  results: readonly ImageAutoTags[],
  selectedTag: string | null
): AutoTagFilterResult {
  const tagsByPath = buildTagsByNormalizedPath(results);
  if (selectedTag === null) {
    return applyUnfilteredAutoTags(images, tagsByPath);
  }
  return applySelectedAutoTag(images, tagsByPath, selectedTag);
}

export function formatAutoTagBadgeLabel(tag: AutoTagScore): string {
  return `${tag.label} · ${formatSimilarityPercent(tag.score)}`;
}
