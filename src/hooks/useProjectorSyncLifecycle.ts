import { useEffect } from 'react';
import { listen } from '@tauri-apps/api/event';
import type { Window } from '@tauri-apps/api/window';
import { useViewerStore } from '../state/viewerStore';
import { emitStateSync, getParentFolder, requestStateSync } from '../services/tauriCommands';
import { getSessionImage, type FolderSessionSnapshot } from '../services/folderSession';

type ProjectorSyncLifecycleOptions = {
  appWindow: Window;
  currentImagePath: string | null;
  openImage: (imagePath: string) => Promise<unknown>;
};
type SyncPayload = {
  sessionId: string | null;
  imageId: string | null;
  source: 'main' | 'secondary';
};

async function selectSynchronizedImage(
  payload: SyncPayload,
  isSecondary: boolean,
  isCurrent: () => boolean
) {
  if (!payload.sessionId || !payload.imageId) return;
  let state = useViewerStore.getState();
  if (!isSecondary && state.sessionId !== payload.sessionId) return;
  const needsSnapshot =
    state.sessionId !== payload.sessionId ||
    !state.images.some((image) => image.image_id === payload.imageId);
  if (isSecondary && needsSnapshot) {
    const image = await getSessionImage(payload.sessionId, payload.imageId);
    if (!isCurrent()) return;
    const singleSnapshot: FolderSessionSnapshot = {
      sessionId: payload.sessionId,
      folderPath: getParentFolder(image.path),
      images: [image],
      selectedImageId: image.image_id,
    };
    state.setSession(singleSnapshot);
    state = useViewerStore.getState();
  }
  const index = state.images.findIndex((image) => image.image_id === payload.imageId);
  if (index >= 0 && (state.currentIndex !== index || (isSecondary && needsSnapshot)))
    state.setCurrentIndex(index, isSecondary ? { zoomMode: 'fit' } : undefined);
}

export function useProjectorSyncLifecycle({
  appWindow,
  currentImagePath,
}: ProjectorSyncLifecycleOptions) {
  const isSecondary = appWindow.label === 'secondary';
  useEffect(() => {
    let disposed = false;
    let revision = 0;
    const unlisten = listen<SyncPayload>('state-sync', async ({ payload }) => {
      if (
        payload.source === (isSecondary ? 'secondary' : 'main') ||
        !payload.sessionId ||
        !payload.imageId
      )
        return;
      const currentRevision = ++revision;
      try {
        await selectSynchronizedImage(
          payload,
          isSecondary,
          () => !disposed && revision === currentRevision
        );
      } catch (error) {
        if (isSecondary && !disposed && revision === currentRevision) {
          useViewerStore.getState().reset();
          useViewerStore.getState().setError(`Projector session unavailable: ${error}`);
        }
      }
    });
    if (isSecondary) void requestStateSync().catch(console.error);
    return () => {
      disposed = true;
      void unlisten.then((fn) => fn());
    };
  }, [isSecondary]);

  useEffect(() => {
    if (isSecondary) return;
    const unlisten = listen('state-sync-request', () => {
      const path = useViewerStore.getState().currentImagePath;
      if (path) void emitStateSync(path, 'main').catch(console.error);
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, [isSecondary]);
  useEffect(() => {
    if (currentImagePath)
      void emitStateSync(currentImagePath, isSecondary ? 'secondary' : 'main').catch(console.error);
  }, [currentImagePath, isSecondary]);
  return isSecondary;
}
