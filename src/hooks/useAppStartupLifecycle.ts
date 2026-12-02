import { useCallback, useEffect, useRef, useState } from 'react';
import { listen } from '@tauri-apps/api/event';
import type { Window } from '@tauri-apps/api/window';
import { useSettingsStore } from '../state/settingsStore';
import { useViewerStore } from '../state/viewerStore';
import { takeStartupSession, type FolderSessionSnapshot } from '../services/folderSession';
import {
  beginSessionIngress,
  discardOpenedSession,
  installOpenedSession,
} from './useImageNavigation';
import {
  recordStartupCliResolveTelemetry,
  recordStartupInitialImageOpenTelemetry,
  recordStartupSettingsAndCurationLoadTelemetry,
} from '../services/performanceTelemetry';
import { restoreMainWindowBounds } from '../services/mainWindowRestore';
import { waitForWindowRestoreBeforeShow } from '../services/windowBounds';

const STARTUP_WINDOW_RESTORE_TIMEOUT_MS = 750;
const STARTUP_WINDOW_SHOW_WATCHDOG_MS = 2000;

type StartupLifecycleOptions = {
  appWindow: Window;
  isMainWindow: boolean;
  isProjectorWindow: boolean;
  loadSettings: () => Promise<unknown>;
  openImage: (imagePath: string) => Promise<unknown>;
  setError: (message: string | null) => void;
};

async function restoreStartupWindowBeforeShow({
  appWindow,
  isMainWindow,
  isProjectorWindow,
  loadSettings,
  isCancelled,
  onAlreadyVisible,
}: Pick<
  StartupLifecycleOptions,
  'appWindow' | 'isMainWindow' | 'isProjectorWindow' | 'loadSettings'
> & {
  isCancelled: () => boolean;
  onAlreadyVisible: () => void;
}) {
  const alreadyVisiblePromise =
    isMainWindow && typeof appWindow.isVisible === 'function'
      ? appWindow.isVisible().catch(() => false)
      : Promise.resolve(false);

  const [, alreadyVisible] = await Promise.all([loadSettings(), alreadyVisiblePromise]);
  if (isCancelled()) return;

  const loadedSettings = useSettingsStore.getState().settings;
  const loadedDefaultFitMode = isProjectorWindow ? 'fit' : loadedSettings.defaultFitMode;
  useViewerStore.getState().setDefaultZoomMode(loadedDefaultFitMode);

  if (alreadyVisible) {
    onAlreadyVisible();
    return;
  }

  let canContinueRestore = true;
  const restoreResult = await waitForWindowRestoreBeforeShow(
    isMainWindow
      ? restoreMainWindowBounds(
          appWindow,
          loadedSettings,
          () => !isCancelled() && canContinueRestore
        )
      : Promise.resolve(),
    STARTUP_WINDOW_RESTORE_TIMEOUT_MS
  );
  if (restoreResult !== 'completed') {
    canContinueRestore = false;
    console.warn(`Skipped startup window restore before show: ${restoreResult}`);
  }
}

async function applyStartupSnapshot(
  snapshot: FolderSessionSnapshot | null,
  startedAt: number,
  ingress: ReturnType<typeof beginSessionIngress>
) {
  if (!ingress.isCurrent()) {
    if (snapshot) await discardOpenedSession(snapshot);
    return;
  }
  recordStartupCliResolveTelemetry(performance.now() - startedAt);
  if (snapshot) {
    await installOpenedSession(snapshot, ingress);
    if (ingress.isCurrent()) recordStartupInitialImageOpenTelemetry(performance.now() - startedAt);
  }
}

/** Owns startup argument handling, persisted window restoration, and first-show readiness. */
export function useAppStartupLifecycle({
  appWindow,
  isMainWindow,
  isProjectorWindow,
  loadSettings,
  openImage,
  setError,
}: StartupLifecycleOptions) {
  const [hasStartupResolved, setHasStartupResolved] = useState(false);
  const [startupShowAttempted, setStartupShowAttempted] = useState(false);
  const startupShowAttemptedRef = useRef(false);

  const showMainWindowOnce = useCallback(async () => {
    if (!isMainWindow || startupShowAttemptedRef.current) return;
    startupShowAttemptedRef.current = true;
    setStartupShowAttempted(true);

    try {
      await appWindow.show();
    } catch (error) {
      console.error('Failed to show main window:', error);
    }
  }, [appWindow, isMainWindow]);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let isCancelled = false;
    const ingress = beginSessionIngress(() => isCancelled);

    async function init() {
      const settingsLoadStartedAt = performance.now();
      const startupTargetStartedAt = performance.now();
      const startupSessionPromise = isMainWindow
        ? takeStartupSession().then(
            (snapshot) => ({ ok: true as const, snapshot }),
            (error: unknown) => ({ ok: false as const, error })
          )
        : null;
      let startupSessionConsumed = false;
      try {
        await restoreStartupWindowBeforeShow({
          appWindow,
          isMainWindow,
          isProjectorWindow,
          loadSettings,
          isCancelled: () => isCancelled,
          onAlreadyVisible: () => {
            startupShowAttemptedRef.current = true;
            setStartupShowAttempted(true);
          },
        });
        if (startupSessionPromise) {
          const result = await startupSessionPromise;
          if (!result.ok) {
            throw result.error;
          }
          startupSessionConsumed = true;
          await applyStartupSnapshot(result.snapshot, startupTargetStartedAt, ingress);
        }
      } catch (error) {
        if (startupSessionPromise && !startupSessionConsumed) {
          void startupSessionPromise.then((result) => {
            if (result.ok && result.snapshot) {
              return discardOpenedSession(result.snapshot);
            }
            return undefined;
          });
        }
        if (ingress.isCurrent()) {
          console.error('Failed to parse CLI args on startup:', error);
          setError(`Failed to parse CLI args on startup: ${error}`);
        }
      } finally {
        if (ingress.isCurrent()) {
          useViewerStore.getState().setFolderScanning(false);
          recordStartupSettingsAndCurationLoadTelemetry(performance.now() - settingsLoadStartedAt);
        }
        if (!isCancelled) {
          setHasStartupResolved(true);
        }
      }
    }

    void init();

    if (isMainWindow) {
      void listen<string>('open-file', async (event) => {
        if (isCancelled) return;
        await openImage(event.payload);
      })
        .then((fn) => {
          if (isCancelled) fn();
          else unlisten = fn;
        })
        .catch((error) => console.error('Failed to listen for open-file:', error));
    }

    return () => {
      isCancelled = true;
      ingress.cancel();
      if (unlisten) unlisten();
    };
  }, [appWindow, isMainWindow, isProjectorWindow, loadSettings, openImage, setError]);

  useEffect(() => {
    if (!isMainWindow || startupShowAttempted) return;
    const timeoutId = setTimeout(() => {
      void showMainWindowOnce();
    }, STARTUP_WINDOW_SHOW_WATCHDOG_MS);
    return () => clearTimeout(timeoutId);
  }, [isMainWindow, showMainWindowOnce, startupShowAttempted]);

  useEffect(() => {
    if (!isMainWindow || !hasStartupResolved || startupShowAttempted) return;
    void showMainWindowOnce();
  }, [hasStartupResolved, isMainWindow, showMainWindowOnce, startupShowAttempted]);
}
