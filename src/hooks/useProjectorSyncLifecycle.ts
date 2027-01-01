import { useEffect, useRef } from 'react';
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

function needsSecondarySnapshot(
  sessionId: string | null,
  images: { image_id?: string }[],
  payload: SyncPayload
): boolean {
  return (
    sessionId !== payload.sessionId || !images.some((image) => image.image_id === payload.imageId)
  );
}

async function loadSecondarySessionSnapshot(
  sessionId: string,
  imageId: string,
  isCurrent: () => boolean,
  onBeforeApplyRemotePath: (path: string) => void
): Promise<boolean> {
  const image = await getSessionImage(sessionId, imageId);
  if (!isCurrent()) return false;
  const singleSnapshot: FolderSessionSnapshot = {
    sessionId,
    folderPath: getParentFolder(image.path),
    images: [image],
    selectedImageId: image.image_id,
  };
  onBeforeApplyRemotePath(image.path);
  useViewerStore.getState().setSession(singleSnapshot);
  return true;
}

function applySynchronizedIndex(
  imageId: string,
  isSecondary: boolean,
  forceApply: boolean,
  onBeforeApplyRemotePath: (path: string) => void
): void {
  const state = useViewerStore.getState();
  const index = state.images.findIndex((image) => image.image_id === imageId);
  if (index < 0) return;
  if (state.currentIndex === index && !forceApply) return;
  onBeforeApplyRemotePath(state.images[index].path);
  state.setCurrentIndex(index, isSecondary ? { zoomMode: 'fit' } : undefined);
}

async function selectSynchronizedImage(
  payload: SyncPayload,
  isSecondary: boolean,
  isCurrent: () => boolean,
  onBeforeApplyRemotePath: (path: string) => void
) {
  if (!payload.sessionId || !payload.imageId) return;
  const state = useViewerStore.getState();
  if (!isSecondary && state.sessionId !== payload.sessionId) return;
  const shouldLoadSnapshot =
    isSecondary && needsSecondarySnapshot(state.sessionId, state.images, payload);
  if (shouldLoadSnapshot) {
    const loaded = await loadSecondarySessionSnapshot(
      payload.sessionId,
      payload.imageId,
      isCurrent,
      onBeforeApplyRemotePath
    );
    if (!loaded) return;
  }
  if (!isCurrent()) return;
  applySynchronizedIndex(payload.imageId, isSecondary, shouldLoadSnapshot, onBeforeApplyRemotePath);
}

export function useProjectorSyncLifecycle({
  appWindow,
  currentImagePath,
}: ProjectorSyncLifecycleOptions) {
  const isSecondary = appWindow.label === 'secondary';
  const lastSyncedPathRef = useRef<string | null>(null);
  const suppressedEchoPathRef = useRef<string | null | undefined>(undefined);

  useEffect(() => {
    let disposed = false;
    let revision = 0;
    const unlisten = listen<SyncPayload>('state-sync', async ({ payload }) => {
      if (disposed || payload.source === (isSecondary ? 'secondary' : 'main')) return;
      const currentRevision = ++revision;
      if (!payload.sessionId || !payload.imageId) {
        if (isSecondary) {
          suppressedEchoPathRef.current = null;
          useViewerStore.getState().reset();
        }
        return;
      }
      try {
        await selectSynchronizedImage(
          payload,
          isSecondary,
          () => !disposed && revision === currentRevision,
          (path) => {
            suppressedEchoPathRef.current = path;
          }
        );
      } catch (error) {
        if (isSecondary && !disposed && revision === currentRevision) {
          suppressedEchoPathRef.current = null;
          useViewerStore.getState().reset();
          useViewerStore.getState().setError(`Projector session unavailable: ${error}`);
        }
      }
    });
    if (isSecondary) {
      void unlisten
        .then(() => {
          if (!disposed) {
            return requestStateSync();
          }
          return undefined;
        })
        .catch(console.error);
    }
    return () => {
      disposed = true;
      void unlisten.then((fn) => fn()).catch(() => undefined);
    };
  }, [isSecondary]);

  useEffect(() => {
    if (isSecondary) return;
    let disposed = false;
    const unlisten = listen('state-sync-request', () => {
      if (disposed) return;
      const path = useViewerStore.getState().currentImagePath;
      void emitStateSync(path, 'main').catch(console.error);
    });
    return () => {
      disposed = true;
      void unlisten.then((fn) => fn()).catch(() => undefined);
    };
  }, [isSecondary]);

  useEffect(() => {
    if (
      suppressedEchoPathRef.current !== undefined &&
      suppressedEchoPathRef.current === currentImagePath
    ) {
      suppressedEchoPathRef.current = undefined;
      lastSyncedPathRef.current = currentImagePath;
      return;
    }
    suppressedEchoPathRef.current = undefined;

    if (currentImagePath === lastSyncedPathRef.current) {
      return;
    }
    lastSyncedPathRef.current = currentImagePath;

    if (!currentImagePath && isSecondary) {
      return;
    }

    void emitStateSync(currentImagePath, isSecondary ? 'secondary' : 'main').catch(console.error);
  }, [currentImagePath, isSecondary]);

  return isSecondary;
}
