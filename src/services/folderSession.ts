import { invoke } from '@tauri-apps/api/core';
import type { ImageFile } from '../types/image';

export interface ImageReference {
  sessionId: string;
  imageId: string;
}
export interface FolderSessionSnapshot {
  sessionId: string;
  folderPath: string;
  images: ImageFile[];
  selectedImageId?: string | null;
  needsRefresh?: boolean;
}
interface RestoredImageSnapshot {
  snapshot: FolderSessionSnapshot;
  restoredPath: string;
}
export interface ResourceGrant {
  grantId: string;
  path: string;
}
export interface FolderDeltaChangeInput {
  kind: 'added' | 'removed' | 'modified' | 'renamed';
  path: string;
  oldPath?: string | null;
}
let sessionRevision = 0;
const sessions = new Map<string, FolderSessionSnapshot>();
const imagesByPath = new Map<string, ImageReference>();
const ambiguousPaths = new Set<string>();
const persistedWindowsAliases = new Map<string, string | null>();
const windowsPath = (path: string) => /^[a-z]:[\\/]|^\\\\/i.test(path);
const windowsAlias = (path: string) => path.replace(/\\/g, '/').toLowerCase();
const invalidationListeners = new Set<(sessionId: string) => void>();

export function onSessionInvalidated(listener: (sessionId: string) => void) {
  invalidationListeners.add(listener);
  return () => {
    invalidationListeners.delete(listener);
  };
}
/** Concurrent requests may fail together; invalidate the active UI once only. */
export function reportSessionError(sessionId: unknown, error: unknown) {
  if (
    typeof sessionId !== 'string' ||
    !sessions.has(sessionId) ||
    !/AUTHORITY_(SESSION_EXPIRED|ROOT_CHANGED)/.test(String(error))
  )
    return;
  sessions.delete(sessionId);
  imagesByPath.clear();
  ambiguousPaths.clear();
  persistedWindowsAliases.clear();
  for (const listener of invalidationListeners) listener(sessionId);
}

// Display paths are lookup hints only. Rust resolves all authority from opaque IDs.
export function registerSession(snapshot: FolderSessionSnapshot): FolderSessionSnapshot {
  sessions.clear();
  imagesByPath.clear();
  ambiguousPaths.clear();
  persistedWindowsAliases.clear();
  sessions.set(snapshot.sessionId, snapshot);
  sessionRevision += 1;
  for (const image of snapshot.images) {
    if (!image.image_id || ambiguousPaths.has(image.path)) continue;
    const existing = imagesByPath.get(image.path);
    if (existing && existing.imageId !== image.image_id) {
      imagesByPath.delete(image.path);
      ambiguousPaths.add(image.path);
    } else {
      imagesByPath.set(image.path, { sessionId: snapshot.sessionId, imageId: image.image_id });
    }
    if (windowsPath(image.path)) {
      const alias = windowsAlias(image.path);
      const previous = persistedWindowsAliases.get(alias);
      persistedWindowsAliases.set(
        alias,
        previous === undefined || previous === image.path ? image.path : null
      );
    }
  }
  return snapshot;
}
export function imageMetadataIdentity(path: string): string | undefined {
  const reference = imagesByPath.get(path);
  return reference && !ambiguousPaths.has(path)
    ? JSON.stringify([reference.sessionId, reference.imageId, sessionRevision])
    : undefined;
}
export function imageReference(path: string): ImageReference {
  const reference = imagesByPath.get(path);
  if (reference) return reference;
  throw new Error('Image is no longer authorized. Reopen its folder to continue.');
}
/** Persistence compatibility only; this never creates or broadens filesystem authority. */
export function resolvePersistedImagePath(path: string): string | undefined {
  if (imagesByPath.has(path)) return path;
  if (ambiguousPaths.has(path) || !windowsPath(path)) return undefined;
  const canonical = persistedWindowsAliases.get(windowsAlias(path));
  return canonical && imagesByPath.has(canonical) ? canonical : undefined;
}
export function resolvePersistedFolderPath(path: string): string | undefined {
  for (const snapshot of sessions.values()) {
    if (snapshot.folderPath === path) return path;
    if (
      windowsPath(snapshot.folderPath) &&
      windowsPath(path) &&
      windowsAlias(snapshot.folderPath) === windowsAlias(path)
    )
      return snapshot.folderPath;
  }
  return undefined;
}
export function replaceSessionImages(sessionId: string, images: ImageFile[]) {
  const snapshot = sessions.get(sessionId);
  if (snapshot) registerSession({ ...snapshot, images });
}
export function folderReference(path: string): string {
  for (const snapshot of sessions.values())
    if (snapshot.folderPath === path) return snapshot.sessionId;
  throw new Error('Folder session expired. Reopen the folder to continue.');
}
async function open(command: string, args: Record<string, unknown> = {}) {
  const snapshot = await invoke<FolderSessionSnapshot | null>(command, args);
  return snapshot;
}
export const openFolderSession = (folderPath?: string) =>
  open('open_folder_session', { folderPath });
export const openFileSession = (filePath?: string) => open('open_file_session', { filePath });
export const takeStartupSession = () => open('take_startup_session');
export const consumeDropSession = () => open('consume_drop_session');
export async function getFolderSession(sessionId: string) {
  return invoke<FolderSessionSnapshot>('get_folder_session', { sessionId });
}
export async function getSessionImage(sessionId: string, imageId: string) {
  return invoke<ImageFile>('get_session_image', { sessionId, imageId });
}
export async function refreshFolderSession(sessionId: string) {
  return invoke<FolderSessionSnapshot>('refresh_folder_session', { sessionId });
}
export async function applyFolderDeltaSession(
  sessionId: string,
  changes: FolderDeltaChangeInput[]
) {
  return invoke<FolderSessionSnapshot>('apply_folder_delta', { sessionId, changes });
}
export async function restoreLastTrashedImageSession(sessionId: string) {
  return invoke<RestoredImageSnapshot | null>('restore_last_trashed_image', { sessionId });
}
export async function closeFolderSession(sessionId: string, options?: { discardOnly: boolean }) {
  if (sessions.has(sessionId)) {
    imagesByPath.clear();
    ambiguousPaths.clear();
    persistedWindowsAliases.clear();
  }
  sessions.delete(sessionId);
  await invoke('close_folder_session', {
    sessionId,
    ...(options?.discardOnly ? { discardOnly: true } : {}),
  });
}
export const grantDestination = (folderPath?: string) =>
  invoke<ResourceGrant | null>('grant_destination', { folderPath });
export const grantOutput = (defaultName: string) =>
  invoke<ResourceGrant | null>('grant_output', { defaultName });
export const grantExternalEditor = (applicationPath?: string) =>
  invoke<ResourceGrant | null>('grant_external_editor', { applicationPath });
