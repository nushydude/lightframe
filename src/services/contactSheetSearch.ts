import type { ImageFile } from '../types/image';

export interface ContactSheetSearchResult {
  image: ImageFile;
  sourceIndex: number;
}

export function normalizeContactSheetPath(path: string): string {
  return path;
}

export function buildContactSheetResultIndex(
  results: ContactSheetSearchResult[]
): Map<string, number> {
  const index = new Map<string, number>();
  results.forEach(({ image }, resultIndex) => {
    const key = normalizeContactSheetPath(image.path);
    if (index.has(key)) {
      if (import.meta.env.DEV) {
        console.warn(`Duplicate contact-sheet result path: ${image.path}`);
      }
      return;
    }
    index.set(key, resultIndex);
  });
  return index;
}

export function normalizeContactSheetQuery(query: string): string {
  return query.trim().toLowerCase();
}

export function searchContactSheetImages(
  images: ImageFile[],
  query: string
): ContactSheetSearchResult[] {
  const normalizedQuery = normalizeContactSheetQuery(query);
  const results: ContactSheetSearchResult[] = [];
  for (let sourceIndex = 0; sourceIndex < images.length; sourceIndex += 1) {
    const image = images[sourceIndex];
    if (!normalizedQuery || image.file_name.toLowerCase().includes(normalizedQuery)) {
      results.push({ image, sourceIndex });
    }
  }
  return results;
}

/** One mounted immutable catalog owns only its latest query and matching result rows. */
export function createContactSheetSearch(images: ImageFile[]) {
  let previousQuery: string | null = null;
  let previousResults: ContactSheetSearchResult[] = [];
  return (query: string): ContactSheetSearchResult[] => {
    const normalizedQuery = normalizeContactSheetQuery(query);
    if (normalizedQuery === previousQuery) return previousResults;
    const narrowsPrevious =
      previousQuery !== null &&
      previousQuery !== '' &&
      normalizedQuery.length > previousQuery.length &&
      normalizedQuery.startsWith(previousQuery);
    const results = narrowsPrevious
      ? previousResults.filter(({ image }) =>
          image.file_name.toLowerCase().includes(normalizedQuery)
        )
      : searchContactSheetImages(images, normalizedQuery);
    previousQuery = normalizedQuery;
    previousResults = results;
    return results;
  };
}
