import type { ImageFile } from '../types/image';

export interface ContactSheetSearchResult {
  image: ImageFile;
  sourceIndex: number;
}

export interface SearchableImageMetadata {
  cameraMake?: string;
  cameraModel?: string;
  lens?: string;
  iso?: number;
  promptText?: string;
}

export interface ContactSheetSearchContext {
  metadataByPath?: Record<string, SearchableImageMetadata>;
  curationByPath?: Record<string, { rating?: number; favorite?: boolean }>;
  captionMatchedPaths?: ReadonlySet<string>;
}

interface ParsedSearchQuery {
  plainTerms: string[];
  iso?: string;
  camera?: string;
  prompt?: string;
  caption?: string;
  rating?: { value: number; atLeast: boolean };
  hasStructuredPrefix: boolean;
}

const PREFIX_PATTERN = /^(iso|camera|prompt|caption|rating):(.*)$/i;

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

function parseRatingFilter(raw: string): { value: number; atLeast: boolean } | undefined {
  const match = /^(\d)(\+)?$/.exec(raw.trim());
  if (!match) return undefined;
  return { value: Number(match[1]), atLeast: Boolean(match[2]) };
}

function parseStructuredQuery(normalizedQuery: string): ParsedSearchQuery {
  const parsed: ParsedSearchQuery = {
    plainTerms: [],
    hasStructuredPrefix: false,
  };
  if (!normalizedQuery) return parsed;

  const tokens = normalizedQuery.split(/\s+/).filter(Boolean);
  for (const token of tokens) {
    const match = PREFIX_PATTERN.exec(token);
    if (!match) {
      parsed.plainTerms.push(token);
      continue;
    }
    const key = match[1].toLowerCase();
    const val = match[2].trim();
    parsed.hasStructuredPrefix = true;
    if (!val) continue;
    if (key === 'iso') parsed.iso = val;
    else if (key === 'camera') parsed.camera = val;
    else if (key === 'prompt') parsed.prompt = val;
    else if (key === 'caption') parsed.caption = val;
    else if (key === 'rating') parsed.rating = parseRatingFilter(val);
  }
  return parsed;
}

export function extractCaptionSearchQuery(query: string): string | null {
  const normalized = normalizeContactSheetQuery(query);
  if (!normalized) return null;

  const parsed = parseStructuredQuery(normalized);
  if (parsed.caption) {
    return parsed.caption.length >= 2 ? parsed.caption : null;
  }
  if (parsed.hasStructuredPrefix && parsed.plainTerms.length === 0) {
    return null;
  }
  const plain = parsed.hasStructuredPrefix ? parsed.plainTerms.join(' ') : normalized;
  return plain.length >= 2 ? plain : null;
}

function matchesMetadataPlain(meta: SearchableImageMetadata | undefined, term: string): boolean {
  if (!meta) return false;
  const haystacks = [
    meta.cameraMake,
    meta.cameraModel,
    meta.lens,
    meta.iso !== undefined ? String(meta.iso) : undefined,
    meta.promptText,
  ];
  return haystacks.some((value) => Boolean(value && value.toLowerCase().includes(term)));
}

function matchesIsoFilter(meta: SearchableImageMetadata | undefined, needle: string): boolean {
  return meta?.iso !== undefined && String(meta.iso).includes(needle);
}

function matchesCameraFilter(meta: SearchableImageMetadata | undefined, needle: string): boolean {
  const cameraText = [meta?.cameraMake, meta?.cameraModel, meta?.lens]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return cameraText.includes(needle);
}

function matchesPromptFilter(meta: SearchableImageMetadata | undefined, needle: string): boolean {
  return Boolean(meta?.promptText && meta.promptText.toLowerCase().includes(needle));
}

function matchesRatingFilter(
  curation: { rating?: number; favorite?: boolean } | undefined,
  filter: { value: number; atLeast: boolean }
): boolean {
  const rating = curation?.rating ?? 0;
  return filter.atLeast ? rating >= filter.value : rating === filter.value;
}

function matchesStructuredFilters(
  image: ImageFile,
  parsed: ParsedSearchQuery,
  context: ContactSheetSearchContext | undefined
): boolean {
  const meta = context?.metadataByPath?.[image.path];
  if (parsed.iso !== undefined && !matchesIsoFilter(meta, parsed.iso)) return false;
  if (parsed.camera !== undefined && !matchesCameraFilter(meta, parsed.camera)) return false;
  if (parsed.prompt !== undefined && !matchesPromptFilter(meta, parsed.prompt)) return false;
  if (parsed.caption !== undefined && !context?.captionMatchedPaths?.has(image.path)) return false;
  if (parsed.rating !== undefined) {
    return matchesRatingFilter(context?.curationByPath?.[image.path], parsed.rating);
  }
  return true;
}

function matchesImageQuery(
  image: ImageFile,
  normalizedQuery: string,
  parsed: ParsedSearchQuery,
  context: ContactSheetSearchContext | undefined
): boolean {
  if (!parsed.hasStructuredPrefix) {
    if (image.file_name.toLowerCase().includes(normalizedQuery)) return true;
    if (context?.captionMatchedPaths?.has(image.path)) return true;
    return matchesMetadataPlain(context?.metadataByPath?.[image.path], normalizedQuery);
  }

  if (!matchesStructuredFilters(image, parsed, context)) {
    return false;
  }

  if (parsed.plainTerms.length === 0) return true;
  const meta = context?.metadataByPath?.[image.path];
  const fileNameLower = image.file_name.toLowerCase();
  const inCaption = Boolean(context?.captionMatchedPaths?.has(image.path));
  return parsed.plainTerms.every(
    (term) => fileNameLower.includes(term) || inCaption || matchesMetadataPlain(meta, term)
  );
}

export function searchContactSheetImages(
  images: ImageFile[],
  query: string,
  context?: ContactSheetSearchContext
): ContactSheetSearchResult[] {
  const normalizedQuery = normalizeContactSheetQuery(query);
  const parsed = parseStructuredQuery(normalizedQuery);
  const results: ContactSheetSearchResult[] = [];
  for (let sourceIndex = 0; sourceIndex < images.length; sourceIndex += 1) {
    const image = images[sourceIndex];
    if (!normalizedQuery || matchesImageQuery(image, normalizedQuery, parsed, context)) {
      results.push({ image, sourceIndex });
    }
  }
  return results;
}

/** One mounted immutable catalog owns only its latest query and matching result rows. */
export function createContactSheetSearch(images: ImageFile[]) {
  let previousQuery: string | null = null;
  let previousContext: ContactSheetSearchContext | undefined;
  let previousResults: ContactSheetSearchResult[] = [];

  return (query: string, context?: ContactSheetSearchContext): ContactSheetSearchResult[] => {
    const normalizedQuery = normalizeContactSheetQuery(query);
    if (normalizedQuery === previousQuery && context === previousContext) {
      return previousResults;
    }

    const canNarrowFast =
      context === undefined &&
      previousContext === undefined &&
      previousQuery !== null &&
      previousQuery !== '' &&
      normalizedQuery.length > previousQuery.length &&
      normalizedQuery.startsWith(previousQuery) &&
      !normalizedQuery.includes(':');

    const results = canNarrowFast
      ? previousResults.filter(({ image }) =>
          image.file_name.toLowerCase().includes(normalizedQuery)
        )
      : searchContactSheetImages(images, normalizedQuery, context);

    previousQuery = normalizedQuery;
    previousContext = context;
    previousResults = results;
    return results;
  };
}
