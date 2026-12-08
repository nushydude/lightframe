import { useEffect, useRef } from 'react';
import type { CropAspectRatioPreset } from '../services/cropMath';
import type { SmartCropSuggestion } from '../services/tauriCommands';
import { useAiStore } from '../state/aiStore';
import { useViewerStore } from '../state/viewerStore';

interface SmartCropControlsProps {
  currentImagePath: string | null;
  isCropMode: boolean;
}

function getActiveSuggestions(
  isCropMode: boolean,
  currentImagePath: string | null,
  imagePath: string | null,
  suggestions: SmartCropSuggestion[]
): SmartCropSuggestion[] {
  if (!isCropMode || !currentImagePath || imagePath !== currentImagePath) {
    return [];
  }
  return suggestions;
}

function pickInitialSuggestion(
  suggestions: SmartCropSuggestion[],
  ratio: CropAspectRatioPreset
): SmartCropSuggestion | undefined {
  return suggestions.find((item) => item.preset === ratio) ?? suggestions[0];
}

function useSmartCropAutoApply(
  currentImagePath: string | null,
  isCropMode: boolean,
  activeSuggestions: SmartCropSuggestion[]
) {
  const clearSmartCropSuggestions = useAiStore((state) => state.clearSmartCropSuggestions);
  const updateCropRect = useViewerStore((state) => state.updateCropRect);

  const lastAppliedRef = useRef<SmartCropSuggestion[] | null>(null);
  const prevStateRef = useRef({ imagePath: currentImagePath, isCropMode });

  useEffect(() => {
    const prev = prevStateRef.current;
    prevStateRef.current = { imagePath: currentImagePath, isCropMode };
    if (prev.imagePath !== currentImagePath || (prev.isCropMode && !isCropMode)) {
      lastAppliedRef.current = null;
      clearSmartCropSuggestions();
    }
  }, [clearSmartCropSuggestions, currentImagePath, isCropMode]);

  useEffect(() => {
    if (activeSuggestions.length === 0 || lastAppliedRef.current === activeSuggestions) {
      return;
    }
    lastAppliedRef.current = activeSuggestions;
    const matched = pickInitialSuggestion(
      activeSuggestions,
      useViewerStore.getState().cropAspectRatio
    );
    if (matched) {
      updateCropRect({
        x: matched.x,
        y: matched.y,
        width: matched.width,
        height: matched.height,
      });
    }
  }, [activeSuggestions, updateCropRect]);
}

function SmartCropPresetList({
  suggestions,
  cropAspectRatio,
  onSelect,
}: {
  suggestions: SmartCropSuggestion[];
  cropAspectRatio: CropAspectRatioPreset;
  onSelect: (suggestion: SmartCropSuggestion) => void;
}) {
  if (suggestions.length === 0) {
    return null;
  }
  return (
    <div className="smart-crop-presets" role="group" aria-label="AI smart crop presets">
      {suggestions.map((suggestion) => {
        const isActive = cropAspectRatio === suggestion.preset;
        return (
          <button
            key={suggestion.preset}
            type="button"
            className={`smart-crop-preset-pill ${isActive ? 'active' : ''}`}
            aria-pressed={isActive}
            onClick={() => onSelect(suggestion)}
          >
            {suggestion.label}
          </button>
        );
      })}
    </div>
  );
}

export function SmartCropControls({ currentImagePath, isCropMode }: SmartCropControlsProps) {
  const isRunning = useAiStore((state) => state.activeJob?.kind === 'suggestSmartCrops');
  const smartCropSuggestions = useAiStore((state) => state.smartCropSuggestions);
  const requestSmartCrops = useAiStore((state) => state.requestSmartCrops);
  const cropAspectRatio = useViewerStore((state) => state.cropAspectRatio);
  const setCropAspectRatio = useViewerStore((state) => state.setCropAspectRatio);
  const updateCropRect = useViewerStore((state) => state.updateCropRect);

  const activeSuggestions = getActiveSuggestions(
    isCropMode,
    currentImagePath,
    smartCropSuggestions.imagePath,
    smartCropSuggestions.suggestions
  );

  useSmartCropAutoApply(currentImagePath, isCropMode, activeSuggestions);

  const handleApplySuggestion = (suggestion: SmartCropSuggestion) => {
    setCropAspectRatio(suggestion.preset);
    updateCropRect({
      x: suggestion.x,
      y: suggestion.y,
      width: suggestion.width,
      height: suggestion.height,
    });
  };

  const strategy = activeSuggestions[0]?.strategy ?? null;
  const strategyLabel = strategy === 'face' ? 'Face' : 'Saliency';
  const strategyTitle = strategy === 'face' ? 'Face-aware framing' : 'Saliency framing';

  return (
    <div className="smart-crop-controls">
      <div className="smart-crop-header">
        <button
          type="button"
          id="btn-ai-smart-crop"
          className="setting-button-secondary smart-crop-trigger"
          disabled={!isCropMode || !currentImagePath || isRunning}
          onClick={() => {
            if (currentImagePath) {
              void requestSmartCrops(currentImagePath);
            }
          }}
        >
          {isRunning ? 'Analyzing…' : 'AI Smart Crop'}
        </button>
        {strategy && (
          <span className="smart-crop-strategy-badge" title={strategyTitle}>
            {strategyLabel}
          </span>
        )}
      </div>
      <SmartCropPresetList
        suggestions={activeSuggestions}
        cropAspectRatio={cropAspectRatio}
        onSelect={handleApplySuggestion}
      />
    </div>
  );
}
