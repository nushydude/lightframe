import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerSession, closeFolderSession } from './folderSession';
import { getSharedImageMetadata, invalidateImageMetadata } from './imageMetadataCache';
import { imageWorkScheduler } from './imageWorkScheduler';
const mocks = vi.hoisted(() => ({ metadata: vi.fn(), invoke: vi.fn() }));
vi.mock('./tauriCommands', () => ({ getImageMetadata: mocks.metadata }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mocks.invoke }));
const image = {
  image_id: 'a',
  path: 'C:/images/a.jpg',
  file_name: 'a.jpg',
  extension: 'jpg',
  size_bytes: 1,
  modified_at: '1',
};
const metadata = { width: 100, height: 80, file_size_bytes: 1, format: 'JPEG' };
function register(modifiedAt = '1') {
  registerSession({
    sessionId: 'session',
    folderPath: 'C:/images',
    images: [{ ...image, modified_at: modifiedAt }],
  });
}
afterEach(() => {
  imageWorkScheduler.resetForTests();
  invalidateImageMetadata();
  vi.clearAllMocks();
});
describe('shared basic metadata', () => {
  it('reads a fresh native observation on revisit without a catalog refresh', async () => {
    register();
    const replacement = { ...metadata, width: 30000, height: 20000, browser_renderable: false };
    mocks.metadata.mockResolvedValueOnce(metadata).mockResolvedValueOnce(replacement);
    await expect(getSharedImageMetadata(image.path)).resolves.toEqual(metadata);
    await expect(getSharedImageMetadata(image.path)).resolves.toEqual(replacement);
    expect(mocks.metadata).toHaveBeenCalledTimes(2);
    await closeFolderSession('session');
  });
  it('cancels one consumer while a shared consumer remains live', async () => {
    register();
    let resolve!: (value: typeof metadata) => void;
    mocks.metadata.mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        })
    );
    const first = new AbortController();
    const stale = getSharedImageMetadata(image.path, { signal: first.signal });
    const live = getSharedImageMetadata(image.path);
    const staleResult = stale.catch((error: unknown) => error);
    first.abort();
    resolve(metadata);
    expect(await staleResult).toMatchObject({ name: 'AbortError' });
    await expect(live).resolves.toEqual(metadata);
    expect(mocks.metadata).toHaveBeenCalledTimes(1);
    expect(mocks.metadata.mock.calls[0][1].signal.aborted).toBe(false);
  });
});
