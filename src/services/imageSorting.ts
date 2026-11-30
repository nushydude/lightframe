import type { ImageFile } from '../types/image';
import type { AppSettings } from '../types/settings';

const naturalNameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function compareImagesByName(a: ImageFile, b: ImageFile): number {
  return naturalNameCollator.compare(a.file_name, b.file_name) || a.path.localeCompare(b.path);
}

function parseTimestamp(value: string | null | undefined): number | null {
  if (value == null || value.trim() === '') return null;
  const timestamp = Number(value);
  return Number.isFinite(timestamp) ? timestamp : null;
}

function normalizePathKey(path: string): string {
  return path;
}

export function shuffleImages(
  images: ImageFile[],
  random: () => number = Math.random
): ImageFile[] {
  const shuffled = [...images];
  for (let i = shuffled.length - 1; i >= 1; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

function reconcileRandomImages(
  images: ImageFile[],
  previousOrder: string[] | null,
  random: () => number = Math.random
): ImageFile[] {
  if (!previousOrder) return shuffleImages(images, random);
  const previousPaths = new Set(previousOrder.map(normalizePathKey));
  const byPath = new Map(images.map((image) => [normalizePathKey(image.path), image]));
  const retained = previousOrder
    .map((path) => byPath.get(normalizePathKey(path)))
    .filter((image): image is ImageFile => Boolean(image));
  const added = images.filter((image) => !previousPaths.has(normalizePathKey(image.path)));
  if (added.length === 0) return retained;
  const shuffled = shuffleImages(added, random);
  const positions = shuffled.map((_, index) =>
    Math.floor(random() * (retained.length + index + 1))
  );
  // Reverse the insertion sequence using free-slot ranks, preserving all random draws.
  const length = retained.length + shuffled.length;
  const tree = new Int32Array(length + 1);
  for (let index = 1; index <= length; index += 1) tree[index] = index & -index;
  const takeSlot = (rank: number) => {
    let slot = 0;
    let step = 2 ** Math.floor(Math.log2(Math.max(1, length)));
    for (; step > 0; step = Math.floor(step / 2)) {
      const next = slot + step;
      if (next <= length && tree[next] <= rank) {
        rank -= tree[next];
        slot = next;
      }
    }
    for (let index = slot + 1; index <= length; index += index & -index) tree[index] -= 1;
    return slot;
  };
  const result = new Array<ImageFile>(length);
  for (let index = shuffled.length - 1; index >= 0; index -= 1)
    result[takeSlot(positions[index])] = shuffled[index];
  let retainedIndex = 0;
  for (let index = 0; index < result.length; index += 1) {
    if (!result[index]) result[index] = retained[retainedIndex++];
  }
  return result;
}

export function sortImages(
  images: ImageFile[],
  sortOrder: AppSettings['sortOrder'],
  sortDirection: AppSettings['sortDirection'] = sortOrder === 'name' ? 'ascending' : 'descending',
  randomOrder?: string[] | null
): ImageFile[] {
  if (sortOrder === 'random') {
    return randomOrder ? reconcileRandomImages(images, randomOrder) : shuffleImages(images);
  }
  const direction = sortDirection === 'ascending' ? 1 : -1;
  const comparator = createImageComparator(sortOrder, direction);
  if (images.every((image, index) => index === 0 || comparator(images[index - 1], image) <= 0)) {
    return images;
  }
  return [...images].sort(comparator);
}

function compareImagesBySize(a: ImageFile, b: ImageFile, direction: number): number {
  return (a.size_bytes - b.size_bytes) * direction || compareImagesByName(a, b);
}

function compareImagesByDate(
  a: ImageFile,
  b: ImageFile,
  direction: number,
  timestamp: (image: ImageFile) => number | null
): number {
  const da = timestamp(a);
  const db = timestamp(b);
  if (da == null && db != null) return 1;
  if (da != null && db == null) return -1;
  const comparison = da == null || db == null ? 0 : da - db;
  return comparison * direction || compareImagesByName(a, b);
}

export function createImageComparator(
  sortOrder: Exclude<AppSettings['sortOrder'], 'random'>,
  direction: number
): (a: ImageFile, b: ImageFile) => number {
  if (sortOrder === 'name') return (a, b) => compareImagesByName(a, b) * direction;
  if (sortOrder === 'size') return (a, b) => compareImagesBySize(a, b, direction);
  const field = sortOrder === 'created' ? 'created_at' : 'modified_at';
  const timestamps = new WeakMap<ImageFile, number | null>();
  const timestamp = (image: ImageFile) => {
    if (!timestamps.has(image)) timestamps.set(image, parseTimestamp(image[field]));
    return timestamps.get(image) ?? null;
  };
  return (a, b) => compareImagesByDate(a, b, direction, timestamp);
}
