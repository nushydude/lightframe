import { create } from 'zustand';

export interface LookAdjustments {
  exposure: number;
  contrast: number;
  saturation: number;
  temperature: number;
}

export const DEFAULT_LOOK_ADJUSTMENTS: LookAdjustments = {
  exposure: 0,
  contrast: 0,
  saturation: 0,
  temperature: 0,
};

const LOOK_ADJUSTMENT_MIN = -100;
const LOOK_ADJUSTMENT_MAX = 100;

function clampLookAdjustment(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(LOOK_ADJUSTMENT_MIN, Math.min(LOOK_ADJUSTMENT_MAX, Math.round(value)));
}

export function hasNonNeutralLookAdjustments(adjustments: LookAdjustments): boolean {
  return (
    adjustments.exposure !== 0 ||
    adjustments.contrast !== 0 ||
    adjustments.saturation !== 0 ||
    adjustments.temperature !== 0
  );
}

interface ViewerAnalysisState {
  showHistogram: boolean;
  showFocusPeaking: boolean;
  showClippingOverlay: boolean;
  showLoupe: boolean;
  showLookPreview: boolean;
  lookAdjustments: LookAdjustments;
  toggleHistogram: () => void;
  toggleFocusPeaking: () => void;
  toggleClippingOverlay: () => void;
  toggleLoupe: () => void;
  toggleLookPreview: () => void;
  setLookAdjustment: (key: keyof LookAdjustments, value: number) => void;
  resetLookAdjustments: () => void;
  resetAllOverlays: () => void;
}

export const useViewerAnalysisStore = create<ViewerAnalysisState>((set) => ({
  showHistogram: false,
  showFocusPeaking: false,
  showClippingOverlay: false,
  showLoupe: false,
  showLookPreview: false,
  lookAdjustments: { ...DEFAULT_LOOK_ADJUSTMENTS },

  toggleHistogram: () => set((state) => ({ showHistogram: !state.showHistogram })),
  toggleFocusPeaking: () => set((state) => ({ showFocusPeaking: !state.showFocusPeaking })),
  toggleClippingOverlay: () =>
    set((state) => ({ showClippingOverlay: !state.showClippingOverlay })),
  toggleLoupe: () => set((state) => ({ showLoupe: !state.showLoupe })),
  toggleLookPreview: () => set((state) => ({ showLookPreview: !state.showLookPreview })),

  setLookAdjustment: (key, value) =>
    set((state) => ({
      lookAdjustments: {
        ...state.lookAdjustments,
        [key]: clampLookAdjustment(value),
      },
    })),

  resetLookAdjustments: () => set({ lookAdjustments: { ...DEFAULT_LOOK_ADJUSTMENTS } }),

  resetAllOverlays: () =>
    set({
      showHistogram: false,
      showFocusPeaking: false,
      showClippingOverlay: false,
      showLoupe: false,
      showLookPreview: false,
      lookAdjustments: { ...DEFAULT_LOOK_ADJUSTMENTS },
    }),
}));
