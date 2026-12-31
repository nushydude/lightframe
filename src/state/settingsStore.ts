import { create } from 'zustand';
import type { AppSettings } from '../types/settings';
import { DEFAULT_SETTINGS } from '../types/settings';
import { readSettings, writeSettings } from '../services/tauriCommands';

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

let settingsWriteQueue: Promise<void> = Promise.resolve();
let latestWriteRevision = 0;

function queueSettingsWrite(settings: AppSettings): Promise<void> {
  const pendingWrite = settingsWriteQueue
    .catch(() => undefined)
    .then(() => writeSettings(settings));
  settingsWriteQueue = pendingWrite;
  return pendingWrite;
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
    const hasLoadError = get().loadError !== null;
    if (hasLoadError && !options?.allowOverwriteOnLoadError) {
      set((state) => ({
        settings: { ...state.settings, ...partial },
        saveStatus: 'idle',
        saveError: null,
      }));
      return false;
    }

    let updated = get().settings;
    set((state) => {
      updated = { ...state.settings, ...partial };
      return { settings: updated, saveStatus: 'saving', saveError: null };
    });

    const revision = ++latestWriteRevision;
    try {
      await queueSettingsWrite(updated);
      set(() => {
        const nextState: Partial<SettingsState> = {};
        if (options?.allowOverwriteOnLoadError) {
          nextState.loadError = null;
          nextState.loadStatus = 'loaded';
        }
        if (revision === latestWriteRevision) {
          nextState.saveStatus = 'idle';
          nextState.saveError = null;
        }
        return nextState;
      });
      return true;
    } catch (err) {
      console.error('Failed to save settings:', err);
      if (revision === latestWriteRevision) {
        set({ saveStatus: 'error', saveError: normalizeSettingsError(err) });
      }
      return false;
    }
  },

  retrySaveSettings: async () => {
    if (get().loadError !== null) {
      set({ saveStatus: 'idle', saveError: null });
      return false;
    }

    const revision = ++latestWriteRevision;
    set({ saveStatus: 'saving', saveError: null });
    try {
      await queueSettingsWrite(get().settings);
      if (revision === latestWriteRevision) {
        set({ saveStatus: 'idle', saveError: null });
      }
      return true;
    } catch (err) {
      console.error('Failed to save settings:', err);
      if (revision === latestWriteRevision) {
        set({ saveStatus: 'error', saveError: normalizeSettingsError(err) });
      }
      return false;
    }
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
