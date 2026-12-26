import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { emit } from '@tauri-apps/api/event';
import {
  closeFolderSession,
  consumeDropSession,
  grantDestination,
  grantExternalEditor,
  grantOutput,
  imageReference,
  onSessionInvalidated,
  reportSessionError,
  openFileSession,
  openFolderSession,
  registerSession,
  takeStartupSession,
  type FolderSessionSnapshot,
} from './folderSession';
import {
  copyImageToClipboard,
  emitStateSync,
  getImageMetadata,
  getPreviewImage,
  getImageTile,
  getThumbnail,
  moveToTrash,
  overwriteWithCrop,
  readCurationMetadataForPaths,
  revealFolderInFileManager,
  revealInExplorer,
  saveCroppedCopy,
  saveScaledCopy,
  transferImagesToFolder,
  writeImageCuration,
  writeImageCurationBatch,
} from './tauriCommands';

vi.mock('@tauri-apps/api/event', () => ({
  emit: vi.fn().mockResolvedValue(undefined),
  listen: vi.fn(),
}));
const snapshot: FolderSessionSnapshot = {
  sessionId: 'session',
  folderPath: 'C:/Images',
  images: [
    {
      image_id: 'image',

      path: 'C:/Images/a.png',
      file_name: 'a.png',
      extension: 'png',
      size_bytes: 42,
      modified_at: '1',
    },
  ],
};
const source = snapshot.images[0].path;
const reference = { sessionId: 'session', imageId: 'image' };
const grant = { grantId: 'destination', path: 'D:/Exports/result.png' };

describe('folder session IPC boundary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    registerSession(snapshot);
    vi.mocked(invoke).mockResolvedValue(undefined);
  });
  it('native opening and native drop/startup discovery never derive authority from event paths', async () => {
    vi.mocked(invoke).mockResolvedValue(snapshot);
    await openFolderSession();
    await openFileSession();
    await takeStartupSession();
    await consumeDropSession();
    expect(vi.mocked(invoke).mock.calls).toEqual([
      ['open_folder_session', { folderPath: undefined }],
      ['open_file_session', { filePath: undefined }],
      ['take_startup_session', {}],
      ['consume_drop_session', {}],
    ]);
  });
  it('rejects unmapped and closed paths before dispatching privileged calls', async () => {
    await expect(moveToTrash('C:/outside.png')).rejects.toThrow('no longer authorized');
    expect(invoke).not.toHaveBeenCalled();
    await closeFolderSession('session');
    expect(invoke).toHaveBeenCalledWith('close_folder_session', { sessionId: 'session' });
    expect(() => imageReference(source)).toThrow('no longer authorized');
  });
  it('accepts only exact canonical paths issued by the backend', () => {
    expect(imageReference(source)).toEqual(reference);
    expect(() => imageReference('c:\\IMAGES\\a.png')).toThrow();
    expect(() => imageReference('C:/Images/../outside.png')).toThrow();
  });
  it('keeps distinct-case and literal-backslash image identities separate for reads and mutations', async () => {
    const paths = [
      '/photos/A.png',
      '/photos/a.png',
      '/photos/album\\photo.png',
      '/photos/album/photo.png',
    ];
    registerSession({
      sessionId: 'distinct',
      folderPath: '/photos',
      images: paths.map((path, index) => ({
        ...snapshot.images[0],
        path,
        image_id: `image-${index}`,
      })),
    });
    for (const [index, path] of paths.entries()) {
      await getImageMetadata(path);
      await moveToTrash(path);
      expect(vi.mocked(invoke).mock.calls.slice(-2)).toEqual([
        [
          'get_image_metadata',
          expect.objectContaining({ sessionId: 'distinct', imageId: `image-${index}` }),
        ],
        ['move_to_trash', { sessionId: 'distinct', imageId: `image-${index}` }],
      ]);
    }
  });
  it('replacement snapshots evict the previous renderer lookup', () => {
    registerSession({ sessionId: 'next', folderPath: 'D:/Next', images: [] });
    expect(() => imageReference(source)).toThrow();
  });
  it('closing a discarded session leaves the newer installed identity map intact', async () => {
    registerSession({
      ...snapshot,
      sessionId: 'newer',
      images: [{ ...snapshot.images[0], image_id: 'new-image' }],
    });
    await closeFolderSession('discarded', { discardOnly: true });
    expect(imageReference(source)).toEqual({ sessionId: 'newer', imageId: 'new-image' });
    expect(invoke).toHaveBeenCalledWith('close_folder_session', {
      sessionId: 'discarded',
      discardOnly: true,
    });
  });
  it('rejects ambiguous display paths instead of choosing one issued ID', async () => {
    registerSession({
      ...snapshot,
      images: [snapshot.images[0], { ...snapshot.images[0], image_id: 'different' }],
    });
    await expect(moveToTrash(source)).rejects.toThrow('no longer authorized');
    expect(invoke).not.toHaveBeenCalled();
  });
  it('refresh removal evicts only the removed image identity', () => {
    registerSession({ ...snapshot, images: [] });
    expect(() => imageReference(source)).toThrow();
  });
  it('concurrent expired media failures notify recovery only once', async () => {
    const recovered = vi.fn();
    const unsubscribe = onSessionInvalidated(recovered);
    vi.mocked(invoke).mockRejectedValue('AUTHORITY_SESSION_EXPIRED');
    await Promise.allSettled([getThumbnail(source), getPreviewImage(source, 100)]);
    expect(recovered).toHaveBeenCalledExactlyOnceWith('session');
    reportSessionError('session', 'AUTHORITY_SESSION_EXPIRED');
    expect(recovered).toHaveBeenCalledTimes(1);
    unsubscribe();
  });
  it('all read and decode families dispatch only opaque references', async () => {
    await getImageMetadata(source);
    await getPreviewImage(source, 1200);
    await getImageTile(source, 6000, 4000, 512, 1, 2);
    await getThumbnail(source, 42, '1');
    for (const [, args] of vi.mocked(invoke).mock.calls) {
      expect(args).toMatchObject(reference);
      expect(args).not.toHaveProperty('filePath');
    }
  });
  it('delete, clipboard, reveal, and crop overwrite use the same authorized image', async () => {
    await moveToTrash(source);
    await copyImageToClipboard(source);
    await revealInExplorer(source);
    await overwriteWithCrop(source, { x: 0, y: 0, width: 10, height: 10 });
    expect(vi.mocked(invoke).mock.calls.map(([command]) => command)).toEqual([
      'move_to_trash',
      'copy_image_to_clipboard',
      'reveal_image',
      'overwrite_with_crop',
    ]);
    for (const [, args] of vi.mocked(invoke).mock.calls) {
      expect(args).toMatchObject(reference);
      expect(args).not.toHaveProperty('filePath');
    }
  });
  it('curation persistence maps display paths to IDs and retains path-keyed responses', async () => {
    const entries = { [source]: { path: source, favorite: true, rating: 5, updated_at: 1 } };
    vi.mocked(invoke).mockResolvedValueOnce(entries);
    expect(await readCurationMetadataForPaths([source])).toEqual(entries);
    await writeImageCuration(source, true, 5);
    await writeImageCurationBatch([{ filePath: source, favorite: true, rating: 5 }]);
    expect(invoke).toHaveBeenCalledWith('read_curation_metadata_for_paths', {
      sessionId: 'session',
      imageIds: ['image'],
    });
    expect(invoke).toHaveBeenCalledWith('write_image_curation', {
      ...reference,
      favorite: true,
      rating: 5,
    });
    expect(invoke).toHaveBeenCalledWith('write_image_curation_batch', {
      sessionId: 'session',
      updates: [{ imageId: 'image', favorite: true, rating: 5 }],
    });
  });
  it('crop and scale copies carry the explicit output grant and filename', async () => {
    await saveCroppedCopy(source, { x: 0, y: 0, width: 10, height: 10 }, grant);
    await saveScaledCopy(source, grant, 100, 100, 0, 0);
    for (const [, args] of vi.mocked(invoke).mock.calls) {
      expect(args).toMatchObject({
        ...reference,
        destinationGrantId: 'destination',
        fileName: 'result.png',
      });
      expect(args).not.toHaveProperty('outputPath');
    }
  });
  it('transfers reuse explicit grants and never send source or destination paths', async () => {
    await transferImagesToFolder([source], 'D:/Exports', 'copy', grant);
    expect(invoke).toHaveBeenCalledExactlyOnceWith('transfer_images_to_folder', {
      sessionId: 'session',
      imageIds: ['image'],
      destinationGrantId: 'destination',
      mode: 'copy',
    });
  });
  it('native grant requests are explicit separate authorization steps', async () => {
    vi.mocked(invoke).mockResolvedValue(grant);
    await grantDestination();
    await grantOutput('result.png');
    await grantExternalEditor('C:/Editor.exe');
    expect(vi.mocked(invoke).mock.calls).toEqual([
      ['grant_destination', { folderPath: undefined }],
      ['grant_output', { defaultName: 'result.png' }],
      ['grant_external_editor', { applicationPath: 'C:/Editor.exe' }],
    ]);
  });
  it('projector sync shares session/image reference without a raw path', async () => {
    await emitStateSync(source, 'main');
    expect(emit).toHaveBeenCalledWith('state-sync', { ...reference, source: 'main' });
  });
  it('revealFolderInFileManager uses the active folder session and rejects closed sessions', async () => {
    await revealFolderInFileManager(snapshot.folderPath);
    expect(invoke).toHaveBeenCalledWith('reveal_folder', { sessionId: 'session' });

    await closeFolderSession('session');
    await expect(revealFolderInFileManager(snapshot.folderPath)).rejects.toThrow(
      'Folder session expired'
    );
  });
});
