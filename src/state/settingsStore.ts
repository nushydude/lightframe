import { create } from 'zustand';
import type { AppSettings, PersistedMarkedFolder } from '../types/settings';
import { DEFAULT_SETTINGS } from '../types/settings';
import { readSettings, writeMarkedSelections, writeSettings } from '../services/tauriCommands';

interface UpdateSettingsOptions {
  allowOverwriteOnLoadError?: boolean;
}

interface SettingsState {
  settings: AppSettings;
  isLoaded: boolean;
  loadStatus: 'idle' | 'loading' | 'loaded' | 'error';
  saveStatus: 'idle' | 'saving' | 'error';
  saveError: string | null;
  loadError: string | null;
  loadSettings: () => Promise<void>;
  retrySaveSettings: () => Promise<boolean>;
  resetSettingsAfterLoadError: () => Promise<boolean>;
  updateSettings: (
    partial: Partial<AppSettings>,
    options?: UpdateSettingsOptions
  ) => Promise<boolean>;
}

interface PendingWaiter {
  resolve: () => void;
  reject: (error: unknown) => void;
}

/**
 * Coalesces rapid writes while an IPC write is already in flight into at most
 * one trailing write with the latest snapshot, while preserving error
 * propagation to every caller awaiting that trailing flush.
 */
function createCoalescedWriter<T>(writer: (snapshot: T) => Promise<void>) {
  let inFlight = false;
  let pendingSnapshot: T | null = null;
  let hasPendingSnapshot = false;
  let pendingWaiters: PendingWaiter[] = [];

  const flushLoop = async (initialSnapshot: T, initialWaiters: PendingWaiter[]): Promise<void> => {
    let currentSnapshot = initialSnapshot;
    let currentWaiters = initialWaiters;

    while (true) {
      try {
        await writer(currentSnapshot);
        for (const waiter of currentWaiters) {
          waiter.resolve();
        }
      } catch (error) {
        for (const waiter of currentWaiters) {
          waiter.reject(error);
        }
      }

      if (!hasPendingSnapshot) {
        inFlight = false;
        return;
      }

      currentSnapshot = pendingSnapshot as T;
      pendingSnapshot = null;
      hasPendingSnapshot = false;
      currentWaiters = pendingWaiters;
      pendingWaiters = [];
    }
  };

  return (snapshot: T): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (!inFlight) {
        inFlight = true;
        void flushLoop(snapshot, [{ resolve, reject }]);
        return;
      }

      pendingSnapshot = snapshot;
      hasPendingSnapshot = true;
      pendingWaiters.push({ resolve, reject });
    });
}

const queueSettingsWrite = createCoalescedWriter<AppSettings>((settings) =>
  writeSettings(settings)
);
const queueMarkedSelectionsWrite = createCoalescedWriter<PersistedMarkedFolder[]>((folders) =>
  writeMarkedSelections(folders)
);

// Independent per-store write tracking so core settings and marked-selections
// writes never clobber each other's dirty flags or active save errors.
let latestCoreWriteRevision = 0;
let coreSettingsDirty = false;
let coreSaving = false;
let coreSaveError: string | null = null;

let latestMarkedWriteRevision = 0;
let markedSelectionsDirty = false;
let markedSaving = false;
let markedSaveError: string | null = null;

function syncExternalResetIfIdle(state: Pick<SettingsState, 'saveStatus' | 'saveError'>) {
  if (!coreSaving && !markedSaving && state.saveStatus === 'idle' && state.saveError === null) {
    coreSettingsDirty = false;
    coreSaveError = null;
    markedSelectionsDirty = false;
    markedSaveError = null;
  }
}

function resetAllWriteTracking() {
  latestCoreWriteRevision += 1;
  coreSettingsDirty = false;
  coreSaving = false;
  coreSaveError = null;
  latestMarkedWriteRevision += 1;
  markedSelectionsDirty = false;
  markedSaving = false;
  markedSaveError = null;
}

function derivedSaveState(): Pick<SettingsState, 'saveStatus' | 'saveError'> {
  if (coreSaving || markedSaving) {
    return { saveStatus: 'saving', saveError: null };
  }
  const error = coreSaveError ?? markedSaveError;
  if (error !== null) {
    return { saveStatus: 'error', saveError: error };
  }
  return { saveStatus: 'idle', saveError: null };
}

function persistCoreSnapshot(snapshot: AppSettings): Promise<boolean> {
  const revision = ++latestCoreWriteRevision;
  coreSettingsDirty = true;
  coreSaving = true;
  coreSaveError = null;

  return queueSettingsWrite(snapshot).then(
    () => {
      if (revision === latestCoreWriteRevision) {
        coreSettingsDirty = false;
        coreSaving = false;
        coreSaveError = null;
      }
      return true;
    },
    (err) => {
      console.error('Failed to save settings:', err);
      if (revision === latestCoreWriteRevision) {
        coreSaving = false;
        coreSaveError = normalizeSettingsError(err);
      }
      return false;
    }
  );
}

function persistMarkedSnapshot(folders: PersistedMarkedFolder[]): Promise<boolean> {
  const revision = ++latestMarkedWriteRevision;
  markedSelectionsDirty = true;
  markedSaving = true;
  markedSaveError = null;

  return queueMarkedSelectionsWrite(folders).then(
    () => {
      if (revision === latestMarkedWriteRevision) {
        markedSelectionsDirty = false;
        markedSaving = false;
        markedSaveError = null;
      }
      return true;
    },
    (err) => {
      console.error('Failed to save marked selections:', err);
      if (revision === latestMarkedWriteRevision) {
        markedSaving = false;
        markedSaveError = normalizeSettingsError(err);
      }
      return false;
    }
  );
}

export const useSettingsStore = create<SettingsState>((set, get) => ({
  settings: DEFAULT_SETTINGS,
  isLoaded: false,
  loadStatus: 'idle',
  saveStatus: 'idle',
  saveError: null,
  loadError: null,

  loadSettings: async () => {
    set({ loadStatus: 'loading' });
    try {
      const settings = await readSettings();
      resetAllWriteTracking();
      set({
        settings,
        isLoaded: true,
        loadStatus: 'loaded',
        loadError: null,
        saveStatus: 'idle',
        saveError: null,
      });
    } catch (err) {
      console.error('Failed to load settings:', err);
      set({ isLoaded: true, loadStatus: 'error', loadError: normalizeSettingsError(err) }); // Use defaults
    }
  },

  updateSettings: async (partial, options) => {
    const currentState = get();
    syncExternalResetIfIdle(currentState);
    const hasLoadError = currentState.loadError !== null;
    if (hasLoadError && !options?.allowOverwriteOnLoadError) {
      set((state) => ({
        settings: { ...state.settings, ...partial },
        saveStatus: 'idle',
        saveError: null,
      }));
      return false;
    }

    const partialKeys = Object.keys(partial) as (keyof AppSettings)[];
    const hasMarkedFolders =
      'persistedMarkedFolders' in partial && partial.persistedMarkedFolders !== undefined;
    const hasCoreSettings =
      partialKeys.some((key) => key !== 'persistedMarkedFolders') ||
      partialKeys.length === 0 ||
      Boolean(options?.allowOverwriteOnLoadError);

    let updated = currentState.settings;
    set((state) => {
      updated = { ...state.settings, ...partial };
      return { settings: updated, saveStatus: 'saving', saveError: null };
    });

    const writes: Promise<boolean>[] = [];
    if (hasCoreSettings) {
      writes.push(persistCoreSnapshot(updated));
    }
    if (hasMarkedFolders) {
      writes.push(persistMarkedSnapshot(updated.persistedMarkedFolders));
    }

    const results = await Promise.all(writes);
    const allSucceeded = results.every(Boolean);

    if (allSucceeded && options?.allowOverwriteOnLoadError) {
      resetAllWriteTracking();
      set({
        loadError: null,
        loadStatus: 'loaded',
        saveStatus: 'idle',
        saveError: null,
      });
      return true;
    }

    set(() => derivedSaveState());
    return allSucceeded;
  },

  retrySaveSettings: async () => {
    const currentState = get();
    syncExternalResetIfIdle(currentState);
    if (currentState.loadError !== null) {
      set({ saveStatus: 'idle', saveError: null });
      return false;
    }

    const current = currentState.settings;
    const shouldRetryMarked = markedSelectionsDirty || markedSaveError !== null;
    const shouldRetryCore = coreSettingsDirty || coreSaveError !== null || !shouldRetryMarked;

    set({ saveStatus: 'saving', saveError: null });
    const writes: Promise<boolean>[] = [];
    if (shouldRetryCore) {
      writes.push(persistCoreSnapshot(current));
    }
    if (shouldRetryMarked) {
      writes.push(persistMarkedSnapshot(current.persistedMarkedFolders));
    }

    const results = await Promise.all(writes);
    set(() => derivedSaveState());
    return results.every(Boolean);
  },

  resetSettingsAfterLoadError: async () =>
    get().updateSettings({}, { allowOverwriteOnLoadError: true }),
}));

function normalizeSettingsError(error: unknown): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }

  if (typeof error === 'string' && error.trim()) {
    return error.trim();
  }

  return 'Unknown error';
}
