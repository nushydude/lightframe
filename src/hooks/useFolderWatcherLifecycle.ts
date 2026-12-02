import { useCallback, useEffect, useRef } from 'react';
import {
  listenToFolderWatcherChanges,
  unwatchFolder,
  watchFolder,
  type FolderWatcherChange,
  type FolderWatcherPayload,
} from '../services/tauriCommands';
import { useViewerStore } from '../state/viewerStore';

type FolderWatcherLifecycleOptions = {
  isMainWindow: boolean;
  folderPath: string | null;
  autoRefreshFolder: boolean;
  isFolderScanning: boolean;
  refreshFolderFromDisk: () => Promise<void>;
  applyFolderWatcherDelta?: (changes: FolderWatcherChange[]) => Promise<void>;
};

function normalizePathKey(path: string): string {
  return path;
}

/** Owns watcher subscription, queued refreshes, and incremental payload application. */
export function useFolderWatcherLifecycle({
  isMainWindow,
  folderPath,
  autoRefreshFolder,
  isFolderScanning,
  refreshFolderFromDisk,
  applyFolderWatcherDelta,
}: FolderWatcherLifecycleOptions) {
  const pendingWatcherRefreshFolderRef = useRef<string | null>(null);

  const handleFolderWatcherPayload = useCallback(
    (payload: FolderWatcherPayload) => {
      const state = useViewerStore.getState();
      if (
        !state.folderPath ||
        normalizePathKey(state.folderPath) !== normalizePathKey(payload.folderPath)
      ) {
        return;
      }

      if (state.isFolderScanning) {
        pendingWatcherRefreshFolderRef.current = state.folderPath;
        return;
      }

      // Watcher payload paths and records are untrusted hints. Rust validates
      // every incremental delta path against the active session root and disk state.
      if (!payload.requiresFullRefresh && payload.changes.length > 0 && applyFolderWatcherDelta) {
        void applyFolderWatcherDelta(payload.changes);
        return;
      }

      void refreshFolderFromDisk();
    },
    [applyFolderWatcherDelta, refreshFolderFromDisk]
  );

  const handleFolderWatcherPayloadRef = useRef(handleFolderWatcherPayload);
  useEffect(() => {
    handleFolderWatcherPayloadRef.current = handleFolderWatcherPayload;
  }, [handleFolderWatcherPayload]);

  useEffect(() => {
    if (isFolderScanning) return;

    const dirtyFolderPath = pendingWatcherRefreshFolderRef.current;
    if (!dirtyFolderPath) return;

    pendingWatcherRefreshFolderRef.current = null;
    if (!folderPath || normalizePathKey(folderPath) !== normalizePathKey(dirtyFolderPath)) return;

    void refreshFolderFromDisk();
  }, [folderPath, isFolderScanning, refreshFolderFromDisk]);

  useEffect(() => {
    if (!isMainWindow || !folderPath || !autoRefreshFolder) return;

    const watchId = `folder-watch-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    let disposed = false;
    let unlisten: (() => void) | undefined;

    void (async () => {
      try {
        unlisten = await listenToFolderWatcherChanges((payload) =>
          handleFolderWatcherPayloadRef.current(payload)
        );
        if (disposed) {
          unlisten();
          return;
        }

        await watchFolder(folderPath, watchId);
        if (disposed) await unwatchFolder(watchId);
      } catch (error) {
        console.warn('Failed to start folder watcher:', error);
      }
    })();

    return () => {
      disposed = true;
      unlisten?.();
      void unwatchFolder(watchId).catch((error) => {
        console.warn('Failed to stop folder watcher:', error);
      });
    };
  }, [autoRefreshFolder, folderPath, isMainWindow]);
}
