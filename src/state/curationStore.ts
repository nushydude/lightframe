import { create } from 'zustand';
import type { ImageCuration } from '../types/curation';
import { resolvePersistedImagePath } from '../services/folderSession';
import {
  clearImageCuration as clearImageCurationCommand,
  readCurationMetadataForPaths,
  writeImageCuration,
  writeImageCurationBatch,
  type ImageCurationUpdate,
} from '../services/tauriCommands';

export type CurationIntent =
  | { kind: 'toggleFavorite'; filePath: string }
  | { kind: 'setRating'; filePath: string; rating: number }
  | { kind: 'setFavoriteForPaths'; filePaths: string[]; favorite: boolean }
  | { kind: 'setRatingForPaths'; filePaths: string[]; rating: number }
  | { kind: 'clear'; filePath: string };

type CurationLoadStatus = 'idle' | 'loading' | 'loaded' | 'error';
type CurationMutationStatus = 'idle' | 'saving' | 'error';

export class CurationPersistenceError extends Error {
  readonly intent: CurationIntent;

  constructor(message: string, intent: CurationIntent) {
    super(message);
    this.name = 'CurationPersistenceError';
    this.intent = intent;
  }
}

interface CurationState {
  curationByPath: Record<string, ImageCuration>;
  curationIndex: CurationIndex;
  curationView: Record<string, ImageCuration>;
  favoritePaths: Set<string>;
  isLoaded: boolean;
  loadStatus: CurationLoadStatus;
  loadError: string | null;
  mutationStatus: CurationMutationStatus;
  mutationError: string | null;
  mutationRevision: number;
  failedOperation: { intent: CurationIntent; revision: number } | null;
  errorDismissed: boolean;
  loadCuration: (filePaths?: string[], options?: { replace?: boolean }) => Promise<void>;
  toggleFavorite: (filePath: string) => Promise<void>;
  setRating: (filePath: string, rating: number) => Promise<void>;
  setFavoriteForPaths: (filePaths: string[], favorite: boolean) => Promise<void>;
  setRatingForPaths: (filePaths: string[], rating: number) => Promise<void>;
  clearImageCuration: (filePath: string) => Promise<void>;
  retryLastFailedOperation: () => Promise<void>;
  dismissError: () => void;
}

type CurationIndex = {
  entries: Map<string, ImageCuration>;
  pathsByKey: Map<string, string>;
};

function normalizePathKey(path: string): string {
  return path;
}

function createCurationIndex(entries: Record<string, ImageCuration>): CurationIndex {
  const index: CurationIndex = { entries: new Map(), pathsByKey: new Map() };
  const exactPaths = new Set<string>();
  for (const [key, value] of Object.entries(entries)) {
    const path =
      resolvePersistedImagePath(key) ??
      resolvePersistedImagePath(value.path) ??
      (value.path || key).trim();
    if (!path) continue;
    if (key !== path && exactPaths.has(path)) continue;
    if (key === path) exactPaths.add(path);
    index.entries.set(path, value.path === path ? value : { ...value, path });
    index.pathsByKey.set(normalizePathKey(path), path);
  }
  return index;
}

function curationIndexEntry(index: CurationIndex, path: string): ImageCuration | undefined {
  const canonicalPath = index.pathsByKey.get(normalizePathKey(path));
  return canonicalPath ? index.entries.get(canonicalPath) : undefined;
}

function setCurationIndexEntry(
  index: CurationIndex,
  path: string,
  entry: ImageCuration | null
): void {
  const key = normalizePathKey(path);
  const previousPath = index.pathsByKey.get(key);
  if (previousPath) index.entries.delete(previousPath);
  index.pathsByKey.delete(key);
  if (entry) {
    index.entries.set(entry.path, entry);
    index.pathsByKey.set(key, entry.path);
  }
}

function createCurationView(index: CurationIndex): Record<string, ImageCuration> {
  return new Proxy(Object.create(null) as Record<string, ImageCuration>, {
    get: (_target, property: string | symbol) =>
      typeof property === 'string' ? curationIndexEntry(index, property) : undefined,
    has: (_target, property: string | symbol) =>
      typeof property === 'string' && index.pathsByKey.has(normalizePathKey(property)),
    ownKeys: () => Array.from(index.entries.keys()),
    getOwnPropertyDescriptor: (_target, property: string | symbol) =>
      typeof property === 'string' && index.entries.has(property)
        ? { enumerable: true, configurable: true }
        : undefined,
  });
}

function clampRating(rating: number): number {
  if (!Number.isFinite(rating)) return 0;
  return Math.max(0, Math.min(5, Math.round(rating)));
}

function buildEntry(filePath: string, favorite: boolean, rating: number): ImageCuration {
  return {
    path: filePath,
    favorite,
    rating: clampRating(rating),
    updated_at: Math.floor(Date.now() / 1000),
  };
}

function shouldPersist(favorite: boolean, rating: number): boolean {
  return favorite || clampRating(rating) > 0;
}

function shouldPromoteRatingToFavorite(rating: number): boolean {
  return clampRating(rating) >= 4;
}

function uniqueValidPaths(filePaths: string[]): string[] {
  return Array.from(new Set(filePaths.map((path) => path.trim()).filter(Boolean)));
}

function normalizeCurationError(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (typeof error === 'string' && error.trim()) return error.trim();
  return 'Curation changes could not be saved.';
}

let curationMutationQueue: Promise<void> = Promise.resolve();
let nextMutationRevision = 0;
let nextLoadRevision = 0;
let nextCommittedMutationVersion = 0;
const pathCommittedVersion = new Map<string, number>();

function getIntentPaths(intent: CurationIntent): string[] {
  if (intent.kind === 'toggleFavorite' || intent.kind === 'setRating' || intent.kind === 'clear') {
    const trimmed = intent.filePath.trim();
    return trimmed ? [trimmed] : [];
  }
  return uniqueValidPaths(intent.filePaths);
}

function markPathsMutationCommitted(paths: string[]): void {
  const commitVersion = ++nextCommittedMutationVersion;
  for (const path of paths) {
    pathCommittedVersion.set(normalizePathKey(path), commitVersion);
  }
}

function isPathProtectedFromLoad(path: string, loadStartCommitVersion: number): boolean {
  return (pathCommittedVersion.get(normalizePathKey(path)) ?? 0) > loadStartCommitVersion;
}

function enqueueCurationMutation(work: () => Promise<void>): Promise<void> {
  const run = curationMutationQueue.catch(() => undefined).then(work);
  curationMutationQueue = run.catch(() => undefined);
  return run;
}

function normalizeCuration(
  curationByPath: Record<string, ImageCuration>
): Record<string, ImageCuration> {
  const normalized: Record<string, ImageCuration> = {};
  const exactPaths = new Set<string>();
  for (const [key, value] of Object.entries(curationByPath)) {
    const normalizedPath =
      resolvePersistedImagePath(key) ??
      resolvePersistedImagePath(value.path) ??
      (value.path || key).trim();
    if (!normalizedPath) continue;
    const exact = key === normalizedPath;
    if (!exact && exactPaths.has(normalizedPath)) continue;
    if (exact) exactPaths.add(normalizedPath);
    const rating = clampRating(value.rating);
    const favorite = Boolean(value.favorite);
    if (!shouldPersist(favorite, rating)) continue;
    normalized[normalizedPath] = {
      path: normalizedPath,
      favorite,
      rating,
      updated_at: value.updated_at ?? Math.floor(Date.now() / 1000),
    };
  }
  return normalized;
}

function buildFavoritePathIndex(curationByPath: Record<string, ImageCuration>): Set<string> {
  return new Set(
    Object.entries(curationByPath).flatMap(([path, entry]) => (entry.favorite ? [path] : []))
  );
}

function getReadableCurationIndex(state: CurationState): CurationIndex {
  return state.curationView === state.curationByPath
    ? state.curationIndex
    : createCurationIndex(state.curationByPath);
}

function cloneCurationIndex(state: CurationState): CurationIndex {
  const source = getReadableCurationIndex(state);
  return {
    entries: new Map(source.entries),
    pathsByKey: new Map(source.pathsByKey),
  };
}

function applyLocalUpdates(
  set: (updater: (state: CurationState) => Partial<CurationState>) => void,
  updates: Array<{ filePath: string; favorite: boolean; rating: number }>
): void {
  set((state) => {
    const nextIndex = cloneCurationIndex(state);
    const nextFavoritePaths = new Set(state.favoritePaths);
    for (const update of updates) {
      const nextEntry = shouldPersist(update.favorite, update.rating)
        ? buildEntry(update.filePath, update.favorite, update.rating)
        : null;
      setCurationIndexEntry(nextIndex, update.filePath, nextEntry);
      const favoritePath = nextEntry?.path ?? update.filePath;
      if (update.favorite) nextFavoritePaths.add(favoritePath);
      else nextFavoritePaths.delete(favoritePath);
    }
    const view = createCurationView(nextIndex);
    return {
      curationByPath: view,
      curationIndex: nextIndex,
      curationView: view,
      favoritePaths: nextFavoritePaths,
    };
  });
}

function mergeScopedCuration(
  state: CurationState,
  normalized: Record<string, ImageCuration>,
  filePaths: string[],
  loadStartRevision: number
): { view: Record<string, ImageCuration>; index: CurationIndex; favoritePaths: Set<string> } {
  const nextIndex = cloneCurationIndex(state);
  const nextFavoritePaths = new Set(state.favoritePaths);
  for (const filePath of uniqueValidPaths(filePaths)) {
    if (isPathProtectedFromLoad(filePath, loadStartRevision)) continue;
    const current = curationIndexEntry(nextIndex, filePath);
    setCurationIndexEntry(nextIndex, filePath, null);
    if (current?.favorite) nextFavoritePaths.delete(current.path);
  }
  for (const entry of Object.values(normalized)) {
    if (isPathProtectedFromLoad(entry.path, loadStartRevision)) continue;
    setCurationIndexEntry(nextIndex, entry.path, entry);
    if (entry.favorite) nextFavoritePaths.add(entry.path);
  }
  const view = createCurationView(nextIndex);
  return { view, index: nextIndex, favoritePaths: nextFavoritePaths };
}

function replaceCurationPreservingConcurrentMutations(
  state: CurationState,
  normalized: Record<string, ImageCuration>,
  filePaths: string[] | undefined,
  loadStartRevision: number
): { view: Record<string, ImageCuration>; index: CurationIndex; favoritePaths: Set<string> } {
  const nextIndex = createCurationIndex(normalized);
  const nextFavoritePaths = buildFavoritePathIndex(normalized);
  const liveIndex = getReadableCurationIndex(state);
  const candidatePaths =
    filePaths && filePaths.length > 0
      ? uniqueValidPaths(filePaths)
      : uniqueValidPaths([...Object.keys(normalized), ...liveIndex.entries.keys()]);

  for (const path of candidatePaths) {
    if (!isPathProtectedFromLoad(path, loadStartRevision)) continue;
    const staleEntry = curationIndexEntry(nextIndex, path);
    if (staleEntry?.favorite) nextFavoritePaths.delete(staleEntry.path);
    const liveEntry = curationIndexEntry(liveIndex, path) ?? null;
    setCurationIndexEntry(nextIndex, path, liveEntry);
    if (liveEntry?.favorite) nextFavoritePaths.add(liveEntry.path);
  }

  const view = createCurationView(nextIndex);
  return { view, index: nextIndex, favoritePaths: nextFavoritePaths };
}

function commitLoadedCuration(
  set: (partial: Partial<CurationState>) => void,
  get: () => CurationState,
  normalized: Record<string, ImageCuration>,
  loadStartRevision: number,
  filePaths?: string[],
  replace = false
): void {
  const state = get();
  const next =
    filePaths && filePaths.length > 0 && !replace
      ? mergeScopedCuration(state, normalized, filePaths, loadStartRevision)
      : replaceCurationPreservingConcurrentMutations(
          state,
          normalized,
          filePaths,
          loadStartRevision
        );
  set({
    curationByPath: next.view,
    curationIndex: next.index,
    curationView: next.view,
    favoritePaths: next.favoritePaths,
  });
}

export const useCurationStore = create<CurationState>((set, get) => {
  const beginMutation = (): number => {
    const revision = ++nextMutationRevision;
    set({
      mutationStatus: 'saving',
      mutationError: null,
      mutationRevision: revision,
      failedOperation: null,
      errorDismissed: false,
    });
    return revision;
  };

  const executeMutation = async (
    intent: CurationIntent,
    revision: number,
    intentPaths: string[]
  ): Promise<void> => {
    try {
      if (intent.kind === 'toggleFavorite') {
        const current = curationIndexEntry(getReadableCurationIndex(get()), intent.filePath);
        const favorite = !current?.favorite;
        const rating = clampRating(current?.rating ?? 0);
        await writeImageCuration(intent.filePath, favorite, rating);
        applyLocalUpdates(set, [{ filePath: intent.filePath, favorite, rating }]);
      } else if (intent.kind === 'setRating') {
        const current = curationIndexEntry(getReadableCurationIndex(get()), intent.filePath);
        const rating = clampRating(intent.rating);
        const favorite = Boolean(current?.favorite) || shouldPromoteRatingToFavorite(rating);
        await writeImageCuration(intent.filePath, favorite, rating);
        applyLocalUpdates(set, [{ filePath: intent.filePath, favorite, rating }]);
      } else if (intent.kind === 'clear') {
        await clearImageCurationCommand(intent.filePath);
        applyLocalUpdates(set, [{ filePath: intent.filePath, favorite: false, rating: 0 }]);
      } else {
        const index = getReadableCurationIndex(get());
        const batchUpdates: ImageCurationUpdate[] = intentPaths.map((filePath) => {
          const current = curationIndexEntry(index, filePath);
          const currentRating = clampRating(current?.rating ?? 0);
          const rating =
            intent.kind === 'setFavoriteForPaths' ? currentRating : clampRating(intent.rating);
          const favorite =
            intent.kind === 'setFavoriteForPaths'
              ? intent.favorite
              : Boolean(current?.favorite) || shouldPromoteRatingToFavorite(rating);
          return { filePath, favorite, rating };
        });
        await writeImageCurationBatch(batchUpdates);
        applyLocalUpdates(set, batchUpdates);
      }

      markPathsMutationCommitted(intentPaths);

      const latestState = get();
      if (latestState.mutationRevision === revision && latestState.failedOperation === null) {
        set({
          mutationStatus: 'idle',
          mutationError: null,
          failedOperation: null,
          errorDismissed: false,
        });
      }
    } catch (error) {
      const message = normalizeCurationError(error);
      const currentFailed = get().failedOperation;
      if (!currentFailed || currentFailed.revision <= revision) {
        set({
          mutationStatus: 'error',
          mutationError: message,
          failedOperation: { intent, revision },
          errorDismissed: false,
        });
      }
      throw new CurationPersistenceError(message, intent);
    }
  };

  const enqueueIntent = (intent: CurationIntent): Promise<void> => {
    const intentPaths = getIntentPaths(intent);
    if (intentPaths.length === 0) {
      return Promise.resolve();
    }
    const revision = beginMutation();
    return enqueueCurationMutation(() => executeMutation(intent, revision, intentPaths));
  };

  return {
    curationByPath: {},
    curationIndex: createCurationIndex({}),
    curationView: {},
    favoritePaths: new Set(),
    isLoaded: false,
    loadStatus: 'idle',
    loadError: null,
    mutationStatus: 'idle',
    mutationError: null,
    mutationRevision: 0,
    failedOperation: null,
    errorDismissed: false,

    loadCuration: async (filePaths, options) => {
      const revision = ++nextLoadRevision;
      const loadStartCommitVersion = nextCommittedMutationVersion;
      set({ loadStatus: 'loading', loadError: null, errorDismissed: false });
      try {
        const metadata =
          filePaths && filePaths.length > 0 ? await readCurationMetadataForPaths(filePaths) : {};
        if (revision === nextLoadRevision) {
          const normalized = normalizeCuration(metadata);
          commitLoadedCuration(
            set,
            get,
            normalized,
            loadStartCommitVersion,
            filePaths,
            options?.replace
          );
          set({ isLoaded: true, loadStatus: 'loaded' });
        }
      } catch (error) {
        const message = normalizeCurationError(error);
        if (revision === nextLoadRevision) {
          if (filePaths && filePaths.length > 0) {
            set({ isLoaded: true, loadStatus: 'error', loadError: message });
          } else {
            set({
              curationByPath: {},
              curationIndex: createCurationIndex({}),
              curationView: {},
              favoritePaths: new Set(),
              isLoaded: true,
              loadStatus: 'error',
              loadError: message,
            });
          }
        }
        throw error;
      }
    },

    toggleFavorite: (filePath) => enqueueIntent({ kind: 'toggleFavorite', filePath }),
    setRating: (filePath, rating) => enqueueIntent({ kind: 'setRating', filePath, rating }),
    setFavoriteForPaths: (filePaths, favorite) =>
      enqueueIntent({ kind: 'setFavoriteForPaths', filePaths, favorite }),
    setRatingForPaths: (filePaths, rating) =>
      enqueueIntent({ kind: 'setRatingForPaths', filePaths, rating }),
    clearImageCuration: (filePath) => enqueueIntent({ kind: 'clear', filePath }),

    retryLastFailedOperation: () => {
      const failedOperation = get().failedOperation;
      if (!failedOperation) return Promise.resolve();
      return enqueueIntent(failedOperation.intent);
    },

    dismissError: () => set({ errorDismissed: true }),
  };
});
