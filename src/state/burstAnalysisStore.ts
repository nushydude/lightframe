import { create } from 'zustand';
import type { ThumbnailMetricsResult } from '../services/tauriCommands';

interface BurstAnalysisState {
  enabled: boolean;
  folderPath: string | null;
  metricsByPath: Record<string, ThumbnailMetricsResult>;
  metricsVersion: number;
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
  metricsVersion: 0,
  isAnalyzing: false,

  toggleEnabled: () =>
    set((state) => ({
      enabled: !state.enabled,
      isAnalyzing: false,
      metricsByPath: state.enabled ? {} : state.metricsByPath,
      metricsVersion: state.enabled ? 0 : state.metricsVersion,
    })),

  setEnabled: (enabled) =>
    set((state) => ({
      enabled,
      isAnalyzing: false,
      metricsByPath: enabled ? state.metricsByPath : {},
      metricsVersion: enabled ? state.metricsVersion : 0,
    })),

  setAnalyzing: (isAnalyzing) => set({ isAnalyzing }),

  syncFolder: (folderPath) =>
    set((state) => {
      if (state.folderPath === folderPath) return state;
      return {
        folderPath,
        metricsByPath: {},
        metricsVersion: 0,
        isAnalyzing: false,
      };
    }),

  mergeMetrics: (folderPath, results) =>
    set((state) => {
      if (!state.enabled || state.folderPath !== folderPath || results.length === 0) {
        return state;
      }
      for (const item of results) {
        state.metricsByPath[item.path] = item;
      }
      return { metricsVersion: state.metricsVersion + 1 };
    }),

  clearMetrics: () => set({ metricsByPath: {}, metricsVersion: 0, isAnalyzing: false }),
}));
