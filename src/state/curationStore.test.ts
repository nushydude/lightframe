import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useCurationStore } from './curationStore';
import { registerSession } from '../services/folderSession';

const {
  readCurationMetadataForPathsMock,
  writeImageCurationMock,
  writeImageCurationBatchMock,
  clearImageCurationMock,
} = vi.hoisted(() => ({
  readCurationMetadataForPathsMock: vi.fn(),
  writeImageCurationMock: vi.fn(),
  writeImageCurationBatchMock: vi.fn((): Promise<void> => Promise.resolve()),
  clearImageCurationMock: vi.fn(),
}));

vi.mock('../services/tauriCommands', () => ({
  readCurationMetadataForPaths: readCurationMetadataForPathsMock,
  writeImageCuration: writeImageCurationMock,
  writeImageCurationBatch: writeImageCurationBatchMock,
  clearImageCuration: clearImageCurationMock,
}));

function createDeferredVoid(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

describe('curationStore', () => {
  beforeEach(() => {
    registerSession({ sessionId: 'empty', folderPath: '', images: [] });
    useCurationStore.setState({
      curationByPath: {},
      favoritePaths: new Set(),
      isLoaded: false,
      loadStatus: 'idle',
      loadError: null,
      mutationStatus: 'idle',
      mutationError: null,
      failedOperation: null,
      errorDismissed: false,
    });
    vi.clearAllMocks();
  });

  it('loads curation metadata and normalizes ratings', async () => {
    readCurationMetadataForPathsMock.mockResolvedValue({
      'C:/images/one.jpg': {
        path: '',
        favorite: true,
        rating: 9,
        updated_at: 10,
      },
      'C:/images/two.jpg': {
        path: 'C:/images/two.jpg',
        favorite: false,
        rating: 0,
        updated_at: 11,
      },
    });

    await useCurationStore.getState().loadCuration(['C:/images/one.jpg', 'C:/images/two.jpg']);

    const state = useCurationStore.getState();
    expect(state.isLoaded).toBe(true);
    expect(state.curationByPath['C:/images/one.jpg']).toEqual({
      path: 'C:/images/one.jpg',
      favorite: true,
      rating: 5,
      updated_at: 10,
    });
    expect(state.curationByPath['C:/images/two.jpg']).toBeUndefined();
  });

  it('retains separate curation entries for distinct issued case and backslash paths', async () => {
    const paths = [
      '/photos/A.png',
      '/photos/a.png',
      '/photos/album\\photo.png',
      '/photos/album/photo.png',
    ];
    readCurationMetadataForPathsMock.mockResolvedValue(
      Object.fromEntries(
        paths.map((path, index) => [
          path,
          { path, favorite: true, rating: index + 1, updated_at: 1 },
        ])
      )
    );
    await useCurationStore.getState().loadCuration(paths);
    expect(paths.map((path) => useCurationStore.getState().curationByPath[path]?.rating)).toEqual([
      1, 2, 3, 4,
    ]);
    writeImageCurationMock.mockResolvedValue(undefined);
    await useCurationStore.getState().toggleFavorite(paths[0]);
    expect(writeImageCurationMock).toHaveBeenCalledWith(paths[0], false, 1);
    expect(useCurationStore.getState().curationByPath[paths[1]].favorite).toBe(true);
  });

  it('hydrates legacy Windows aliases onto unique authorized canonical images and retains rating on favorite edits', async () => {
    const canonical = 'C:\\Photos\\Bird.png';
    const legacy = 'c:/photos/BIRD.PNG';
    registerSession({
      sessionId: 'windows',
      folderPath: 'C:\\Photos',
      images: [
        {
          image_id: 'bird',
          session_id: 'windows',
          path: canonical,
          file_name: 'Bird.png',
          extension: 'png',
          size_bytes: 1,
          modified_at: null,
        },
      ],
    });
    readCurationMetadataForPathsMock.mockResolvedValue({
      [legacy]: { path: legacy, favorite: true, rating: 3, updated_at: 1 },
    });
    await useCurationStore.getState().loadCuration([canonical]);
    expect(useCurationStore.getState().curationByPath[canonical]).toMatchObject({
      path: canonical,
      favorite: true,
      rating: 3,
    });
    expect(useCurationStore.getState().favoritePaths.has(canonical)).toBe(true);
    writeImageCurationMock.mockResolvedValue(undefined);
    await useCurationStore.getState().toggleFavorite(canonical);
    expect(writeImageCurationMock).toHaveBeenCalledWith(canonical, false, 3);
  });

  it('prefers exact Windows curation and never merges ambiguous authorized aliases', async () => {
    const paths = ['C:/Photos/A.png', 'C:/Photos/a.png'];
    registerSession({
      sessionId: 'windows-distinct',
      folderPath: 'C:/Photos',
      images: paths.map((path, index) => ({
        image_id: `id-${index}`,
        session_id: 'windows-distinct',
        path,
        file_name: path,
        extension: 'png',
        size_bytes: 1,
        modified_at: null,
      })),
    });
    readCurationMetadataForPathsMock.mockResolvedValue({
      [paths[0]]: { path: paths[0], favorite: true, rating: 1, updated_at: 1 },
      [paths[1]]: { path: paths[1], favorite: true, rating: 4, updated_at: 1 },
      'c:\\PHOTOS\\A.png': { path: 'c:\\PHOTOS\\A.png', favorite: true, rating: 5, updated_at: 1 },
    });
    await useCurationStore.getState().loadCuration(paths);
    expect(paths.map((path) => useCurationStore.getState().curationByPath[path]?.rating)).toEqual([
      1, 4,
    ]);
  });

  it('merges targeted folder hydration without dropping startup records outside the folder', async () => {
    readCurationMetadataForPathsMock.mockResolvedValueOnce({
      'C:/outside.jpg': { path: 'C:/outside.jpg', favorite: true, rating: 1, updated_at: 1 },
    });
    await useCurationStore.getState().loadCuration(['C:/outside.jpg']);

    readCurationMetadataForPathsMock.mockResolvedValueOnce({
      'C:/active.jpg': { path: 'C:/active.jpg', favorite: true, rating: 5, updated_at: 2 },
    });
    await useCurationStore.getState().loadCuration(['C:/active.jpg']);

    const state = useCurationStore.getState();
    expect(state.curationByPath['C:/outside.jpg']).toBeDefined();
    expect(state.curationByPath['C:/active.jpg']).toMatchObject({ rating: 5 });
  });

  it('replaces prior-folder entries when loadCuration is called with replace: true', async () => {
    readCurationMetadataForPathsMock.mockResolvedValueOnce({
      'C:/folder-a/one.jpg': {
        path: 'C:/folder-a/one.jpg',
        favorite: true,
        rating: 4,
        updated_at: 1,
      },
    });
    await useCurationStore.getState().loadCuration(['C:/folder-a/one.jpg'], { replace: true });
    expect(useCurationStore.getState().curationByPath['C:/folder-a/one.jpg']).toBeDefined();
    expect(useCurationStore.getState().favoritePaths.has('C:/folder-a/one.jpg')).toBe(true);

    readCurationMetadataForPathsMock.mockResolvedValueOnce({
      'C:/folder-b/two.jpg': {
        path: 'C:/folder-b/two.jpg',
        favorite: true,
        rating: 5,
        updated_at: 2,
      },
    });
    await useCurationStore.getState().loadCuration(['C:/folder-b/two.jpg'], { replace: true });

    const state = useCurationStore.getState();
    expect(state.curationByPath['C:/folder-a/one.jpg']).toBeUndefined();
    expect(state.favoritePaths.has('C:/folder-a/one.jpg')).toBe(false);
    expect(state.curationByPath['C:/folder-b/two.jpg']).toMatchObject({ rating: 5 });
    expect(state.favoritePaths.has('C:/folder-b/two.jpg')).toBe(true);
  });

  it('toggles favorite for the current path and persists metadata', async () => {
    writeImageCurationMock.mockResolvedValue(undefined);

    await useCurationStore.getState().toggleFavorite('C:/images/photo.jpg');

    expect(writeImageCurationMock).toHaveBeenCalledWith('C:/images/photo.jpg', true, 0);
    expect(useCurationStore.getState().curationByPath['C:/images/photo.jpg']).toMatchObject({
      path: 'C:/images/photo.jpg',
      favorite: true,
      rating: 0,
    });
  });

  it('updates a large curation index without mutating previous proxy snapshots', async () => {
    const metadata = Object.fromEntries(
      Array.from({ length: 10_000 }, (_, index) => {
        const path = `C:/library/${index}.jpg`;
        return [path, { path, favorite: true, rating: 1, updated_at: 1 }];
      })
    );
    readCurationMetadataForPathsMock.mockResolvedValue(metadata);
    writeImageCurationMock.mockResolvedValue(undefined);

    await useCurationStore.getState().loadCuration(Object.keys(metadata));
    const previousView = useCurationStore.getState().curationByPath;
    const previousIndex = useCurationStore.getState().curationIndex;
    await useCurationStore.getState().setRating('C:/library/5000.jpg', 5);

    const nextState = useCurationStore.getState();
    expect(nextState.curationIndex).not.toBe(previousIndex);
    expect(previousView['C:/library/5000.jpg']?.rating).toBe(1);
    expect(nextState.curationIndex.entries.size).toBe(10_000);
    expect(nextState.curationByPath['C:/library/5000.jpg']?.rating).toBe(5);
  });

  it('allows favorite to be removed from an already high-rated image', async () => {
    writeImageCurationMock.mockResolvedValue(undefined);
    useCurationStore.setState({
      curationByPath: {
        'C:/images/photo.jpg': {
          path: 'C:/images/photo.jpg',
          favorite: true,
          rating: 5,
          updated_at: 10,
        },
      },
      isLoaded: true,
    });

    await useCurationStore.getState().toggleFavorite('C:/images/photo.jpg');

    expect(writeImageCurationMock).toHaveBeenCalledWith('C:/images/photo.jpg', false, 5);
    expect(useCurationStore.getState().curationByPath['C:/images/photo.jpg']).toMatchObject({
      favorite: false,
      rating: 5,
    });
  });

  it('promotes 4-star and 5-star ratings to favorites', async () => {
    writeImageCurationMock.mockResolvedValue(undefined);

    await useCurationStore.getState().setRating('C:/images/photo.jpg', 8);

    expect(writeImageCurationMock).toHaveBeenCalledWith('C:/images/photo.jpg', true, 5);
    expect(useCurationStore.getState().curationByPath['C:/images/photo.jpg']).toMatchObject({
      favorite: true,
      rating: 5,
    });

    await useCurationStore.getState().setRating('C:/images/photo.jpg', 0);

    expect(writeImageCurationMock).toHaveBeenLastCalledWith('C:/images/photo.jpg', true, 0);
    expect(useCurationStore.getState().curationByPath['C:/images/photo.jpg']).toMatchObject({
      favorite: true,
      rating: 0,
    });
  });

  it('clears default-state entries for non-favorite low ratings', async () => {
    writeImageCurationMock.mockResolvedValue(undefined);

    await useCurationStore.getState().setRating('C:/images/photo.jpg', 3);

    expect(writeImageCurationMock).toHaveBeenCalledWith('C:/images/photo.jpg', false, 3);
    expect(useCurationStore.getState().curationByPath['C:/images/photo.jpg']).toMatchObject({
      favorite: false,
      rating: 3,
    });

    await useCurationStore.getState().setRating('C:/images/photo.jpg', 0);

    expect(writeImageCurationMock).toHaveBeenLastCalledWith('C:/images/photo.jpg', false, 0);
    expect(useCurationStore.getState().curationByPath['C:/images/photo.jpg']).toBeUndefined();
  });

  it('clears metadata for a path', async () => {
    clearImageCurationMock.mockResolvedValue(undefined);
    useCurationStore.setState({
      curationByPath: {
        'C:/images/photo.jpg': {
          path: 'C:/images/photo.jpg',
          favorite: true,
          rating: 3,
          updated_at: 10,
        },
      },
      isLoaded: true,
    });

    await useCurationStore.getState().clearImageCuration('C:/images/photo.jpg');

    expect(clearImageCurationMock).toHaveBeenCalledWith('C:/images/photo.jpg');
    expect(useCurationStore.getState().curationByPath['C:/images/photo.jpg']).toBeUndefined();
  });

  it('sets favorite state for multiple paths', async () => {
    writeImageCurationBatchMock.mockResolvedValue(undefined);
    useCurationStore.setState({
      curationByPath: {
        'C:/images/two.jpg': {
          path: 'C:/images/two.jpg',
          favorite: true,
          rating: 4,
          updated_at: 10,
        },
      },
      isLoaded: true,
    });

    await useCurationStore
      .getState()
      .setFavoriteForPaths(['C:/images/one.jpg', 'C:/images/two.jpg', 'C:/images/one.jpg'], false);

    expect(writeImageCurationBatchMock).toHaveBeenCalledTimes(1);
    expect(writeImageCurationBatchMock).toHaveBeenCalledWith([
      { filePath: 'C:/images/one.jpg', favorite: false, rating: 0 },
      { filePath: 'C:/images/two.jpg', favorite: false, rating: 4 },
    ]);
    expect(writeImageCurationMock).not.toHaveBeenCalled();
    expect(useCurationStore.getState().curationByPath['C:/images/one.jpg']).toBeUndefined();
    expect(useCurationStore.getState().curationByPath['C:/images/two.jpg']).toMatchObject({
      favorite: false,
      rating: 4,
    });
  });

  it('sets ratings for multiple paths and promotes high ratings to favorites', async () => {
    writeImageCurationBatchMock.mockResolvedValue(undefined);

    await useCurationStore
      .getState()
      .setRatingForPaths(['C:/images/one.jpg', 'C:/images/two.jpg'], 5);

    expect(writeImageCurationBatchMock).toHaveBeenCalledTimes(1);
    expect(writeImageCurationBatchMock).toHaveBeenCalledWith([
      { filePath: 'C:/images/one.jpg', favorite: true, rating: 5 },
      { filePath: 'C:/images/two.jpg', favorite: true, rating: 5 },
    ]);
    expect(writeImageCurationMock).not.toHaveBeenCalled();
    expect(useCurationStore.getState().curationByPath['C:/images/one.jpg']).toMatchObject({
      favorite: true,
      rating: 5,
    });
    expect(useCurationStore.getState().curationByPath['C:/images/two.jpg']).toMatchObject({
      favorite: true,
      rating: 5,
    });
  });

  it('queues overlapping bulk curation changes against the latest state', async () => {
    const firstBatch = createDeferredVoid();
    writeImageCurationBatchMock
      .mockReturnValueOnce(firstBatch.promise)
      .mockResolvedValueOnce(undefined);

    const favoritePromise = useCurationStore
      .getState()
      .setFavoriteForPaths(['C:/images/one.jpg'], true);
    const ratingPromise = useCurationStore.getState().setRatingForPaths(['C:/images/one.jpg'], 2);

    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
    expect(writeImageCurationBatchMock).toHaveBeenCalledTimes(1);

    firstBatch.resolve();
    await Promise.all([favoritePromise, ratingPromise]);

    expect(writeImageCurationBatchMock).toHaveBeenNthCalledWith(1, [
      { filePath: 'C:/images/one.jpg', favorite: true, rating: 0 },
    ]);
    expect(writeImageCurationBatchMock).toHaveBeenNthCalledWith(2, [
      { filePath: 'C:/images/one.jpg', favorite: true, rating: 2 },
    ]);
    expect(useCurationStore.getState().curationByPath['C:/images/one.jpg']).toMatchObject({
      favorite: true,
      rating: 2,
    });
  });

  it('rejects failed writes, exposes a retryable intent, and allows later writes to proceed', async () => {
    writeImageCurationMock
      .mockRejectedValueOnce(new Error('disk full'))
      .mockResolvedValueOnce(undefined);

    await expect(
      useCurationStore.getState().toggleFavorite('C:/images/failed.jpg')
    ).rejects.toThrow('disk full');
    expect(useCurationStore.getState()).toMatchObject({
      mutationStatus: 'error',
      mutationError: 'disk full',
      failedOperation: { intent: { kind: 'toggleFavorite', filePath: 'C:/images/failed.jpg' } },
    });

    await expect(
      useCurationStore.getState().toggleFavorite('C:/images/later.jpg')
    ).resolves.toBeUndefined();
    expect(useCurationStore.getState().mutationStatus).toBe('idle');
    expect(useCurationStore.getState().curationByPath['C:/images/later.jpg']).toBeDefined();
  });

  it('retries the latest failed intent and clears the error only after success', async () => {
    writeImageCurationMock
      .mockRejectedValueOnce(new Error('temporary failure'))
      .mockResolvedValueOnce(undefined);

    await expect(useCurationStore.getState().setRating('C:/images/retry.jpg', 3)).rejects.toThrow();
    await expect(useCurationStore.getState().retryLastFailedOperation()).resolves.toBeUndefined();
    expect(writeImageCurationMock).toHaveBeenNthCalledWith(2, 'C:/images/retry.jpg', false, 3);
    expect(useCurationStore.getState()).toMatchObject({
      mutationStatus: 'idle',
      mutationError: null,
      failedOperation: null,
    });
  });

  it('keeps initial-load failures separate from mutation state', async () => {
    readCurationMetadataForPathsMock.mockRejectedValueOnce(new Error('metadata unavailable'));
    await expect(useCurationStore.getState().loadCuration(['C:/images/one.jpg'])).rejects.toThrow(
      'metadata unavailable'
    );
    expect(useCurationStore.getState()).toMatchObject({
      isLoaded: true,
      loadStatus: 'error',
      loadError: 'metadata unavailable',
      mutationStatus: 'idle',
    });
  });

  it('does not overwrite concurrent user mutations when loadCuration resolves later', async () => {
    let resolveLoad!: (
      value: Record<string, { path: string; favorite: boolean; rating: number; updated_at: number }>
    ) => void;
    readCurationMetadataForPathsMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveLoad = resolve;
      })
    );
    writeImageCurationMock.mockResolvedValue(undefined);

    const loadPromise = useCurationStore
      .getState()
      .loadCuration(['C:/images/one.jpg', 'C:/images/two.jpg'], { replace: true });

    await useCurationStore.getState().setRating('C:/images/one.jpg', 5);

    resolveLoad({
      'C:/images/one.jpg': {
        path: 'C:/images/one.jpg',
        favorite: false,
        rating: 1,
        updated_at: 1,
      },
      'C:/images/two.jpg': {
        path: 'C:/images/two.jpg',
        favorite: true,
        rating: 4,
        updated_at: 1,
      },
    });
    await loadPromise;

    const state = useCurationStore.getState();
    expect(state.curationByPath['C:/images/one.jpg']).toMatchObject({
      favorite: true,
      rating: 5,
    });
    expect(state.favoritePaths.has('C:/images/one.jpg')).toBe(true);
    expect(state.curationByPath['C:/images/two.jpg']).toMatchObject({
      favorite: true,
      rating: 4,
    });
  });

  it('surfaces an earlier queued mutation failure even when a second mutation is queued behind it', async () => {
    let rejectFirst!: (error: Error) => void;
    writeImageCurationMock
      .mockReturnValueOnce(
        new Promise<void>((_resolve, reject) => {
          rejectFirst = reject;
        })
      )
      .mockResolvedValueOnce(undefined);

    const first = useCurationStore.getState().toggleFavorite('C:/images/first.jpg');
    const second = useCurationStore.getState().toggleFavorite('C:/images/second.jpg');

    rejectFirst(new Error('permission denied'));

    await expect(first).rejects.toThrow('permission denied');
    await expect(second).resolves.toBeUndefined();

    expect(useCurationStore.getState()).toMatchObject({
      mutationStatus: 'error',
      mutationError: 'permission denied',
      failedOperation: {
        intent: { kind: 'toggleFavorite', filePath: 'C:/images/first.jpg' },
      },
    });
    expect(useCurationStore.getState().curationByPath['C:/images/second.jpg']).toMatchObject({
      favorite: true,
    });
  });

  it('does not overwrite a mutation started before loadCuration that commits while loadCuration is in flight', async () => {
    const mutationWrite = createDeferredVoid();
    let resolveLoad!: (
      value: Record<string, { path: string; favorite: boolean; rating: number; updated_at: number }>
    ) => void;
    writeImageCurationMock.mockReturnValueOnce(mutationWrite.promise);
    readCurationMetadataForPathsMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveLoad = resolve;
      })
    );

    // M1 starts BEFORE loadCuration
    const mutationPromise = useCurationStore.getState().setRating('C:/images/one.jpg', 5);
    const loadPromise = useCurationStore
      .getState()
      .loadCuration(['C:/images/one.jpg'], { replace: true });

    // M1 commits while loadCuration is still in flight
    mutationWrite.resolve();
    await mutationPromise;

    // Stale disk read resolves afterwards
    resolveLoad({
      'C:/images/one.jpg': {
        path: 'C:/images/one.jpg',
        favorite: false,
        rating: 1,
        updated_at: 1,
      },
    });
    await loadPromise;

    expect(useCurationStore.getState().curationByPath['C:/images/one.jpg']).toMatchObject({
      favorite: true,
      rating: 5,
    });
  });

  it('preserves disk 5-star rating when a queued or failing mutation overlaps initial loadCuration', async () => {
    const slowMutation = createDeferredVoid();
    let resolveLoad!: (
      value: Record<string, { path: string; favorite: boolean; rating: number; updated_at: number }>
    ) => void;

    writeImageCurationMock
      .mockReturnValueOnce(slowMutation.promise) // M0 on unrelated image
      .mockResolvedValueOnce(undefined) // M1 toggleFavorite on one.jpg
      .mockRejectedValueOnce(new Error('disk error')); // M2 failing mutation on two.jpg

    readCurationMetadataForPathsMock.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveLoad = resolve;
      })
    );

    const loadPromise = useCurationStore
      .getState()
      .loadCuration(['C:/images/one.jpg', 'C:/images/two.jpg'], { replace: true });

    // Enqueue M0 (blocks queue), M1 (toggleFavorite on one.jpg), and M2 (will fail on two.jpg)
    const m0 = useCurationStore.getState().toggleFavorite('C:/images/other.jpg');
    const m1 = useCurationStore.getState().toggleFavorite('C:/images/one.jpg');
    const m2 = useCurationStore.getState().toggleFavorite('C:/images/two.jpg');

    // Initial loadCuration resolves with 5-star ratings from disk BEFORE M1 or M2 run
    resolveLoad({
      'C:/images/one.jpg': {
        path: 'C:/images/one.jpg',
        favorite: true,
        rating: 5,
        updated_at: 1,
      },
      'C:/images/two.jpg': {
        path: 'C:/images/two.jpg',
        favorite: true,
        rating: 5,
        updated_at: 1,
      },
    });
    await loadPromise;

    // Neither one.jpg nor two.jpg should have been wiped to null by uncommitted mutations
    expect(useCurationStore.getState().curationByPath['C:/images/one.jpg']).toMatchObject({
      favorite: true,
      rating: 5,
    });
    expect(useCurationStore.getState().curationByPath['C:/images/two.jpg']).toMatchObject({
      favorite: true,
      rating: 5,
    });

    slowMutation.resolve();
    await m0;
    await m1;
    await expect(m2).rejects.toThrow('disk error');

    // M1 toggled favorite to false while PRESERVING the 5-star rating from disk (not 0!)
    expect(writeImageCurationMock).toHaveBeenNthCalledWith(2, 'C:/images/one.jpg', false, 5);
    expect(useCurationStore.getState().curationByPath['C:/images/one.jpg']).toMatchObject({
      favorite: false,
      rating: 5,
    });
    expect(useCurationStore.getState().curationByPath['C:/images/two.jpg']).toMatchObject({
      favorite: true,
      rating: 5,
    });
  });
});
