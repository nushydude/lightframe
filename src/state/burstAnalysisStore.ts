import { create } from 'zustand';
import type { ThumbnailMetricsResult } from '../services/tauriCommands';

interface BurstAnalysisState {
  enabled: boolean;
  folderPath: string | null;
  metricsByPath: Record<string, ThumbnailMetricsResult>;
  isAnalyzing: boolean;
  toggleEnabled: () => void;
  setEnabled: (enabled: boolean) => void;
  setAnalyzing: (isAnalyzing: boolean) => void;
  syncFolder: (folderPath: string | null) => void;
  mergeMetrics: (folderPath: string | null, results: ThumbnailMetricsResult[]) => void;
  clearMetrics: () => void;
}

export const useBurstAnalysisStore = create<BurstAnalysisState>((set) => ({
  enabled: false,
  folderPath: null,
  metricsByPath: {},
  isAnalyzing: false,

  toggleEnabled: () =>
    set((state) => ({
      enabled: !state.enabled,
      isAnalyzing: false,
      metricsByPath: state.enabled ? {} : state.metricsByPath,
    })),

  setEnabled: (enabled) =>
    set((state) => ({
      enabled,
      isAnalyzing: false,
      metricsByPath: enabled ? state.metricsByPath : {},
    })),

  setAnalyzing: (isAnalyzing) => set({ isAnalyzing }),

  syncFolder: (folderPath) =>
    set((state) => {
      if (state.folderPath === folderPath) return state;
      return {
        folderPath,
        metricsByPath: {},
        isAnalyzing: false,
      };
    }),

  mergeMetrics: (folderPath, results) =>
    set((state) => {
      if (!state.enabled || state.folderPath !== folderPath || results.length === 0) {
        return state;
      }
      const next = { ...state.metricsByPath };
      for (const item of results) {
        next[item.path] = item;
      }
      return { metricsByPath: next };
    }),

  clearMetrics: () => set({ metricsByPath: {}, isAnalyzing: false }),
}));
