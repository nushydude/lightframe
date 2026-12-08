import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { SmartCropControls } from '../SmartCropControls';
import { useAiStore } from '../../state/aiStore';
import { useViewerStore } from '../../state/viewerStore';
import type { SmartCropSuggestion } from '../../services/tauriCommands';

const MOCK_SUGGESTIONS: SmartCropSuggestion[] = [
  { preset: '1:1', label: '1:1', x: 0.2, y: 0.0, width: 0.6, height: 1.0, strategy: 'face' },
  { preset: '4:3', label: '4:3', x: 0.1, y: 0.0, width: 0.8, height: 1.0, strategy: 'face' },
  { preset: '3:2', label: '3:2', x: 0.05, y: 0.0, width: 0.9, height: 1.0, strategy: 'face' },
  { preset: '16:9', label: '16:9', x: 0.0, y: 0.1, width: 1.0, height: 0.8, strategy: 'face' },
  {
    preset: 'free',
    label: 'Subject',
    x: 0.08,
    y: 0.06,
    width: 0.85,
    height: 0.85,
    strategy: 'face',
  },
];

describe('SmartCropControls', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAiStore.setState({
      activeJob: null,
      smartCropSuggestions: {
        imagePath: null,
        suggestions: [],
      },
    });
    useViewerStore.setState({
      isCropMode: true,
      cropAspectRatio: 'free',
      cropRect: { x: 0, y: 0, width: 1, height: 1 },
    });
  });

  it('triggers requestSmartCrops when clicking AI Smart Crop', () => {
    const requestSmartCrops = vi.fn().mockResolvedValue(undefined);
    useAiStore.setState({ requestSmartCrops });

    const imagePath = 'C:\\Photos\\portrait.jpg';
    render(<SmartCropControls currentImagePath={imagePath} isCropMode={true} />);

    const button = screen.getByRole('button', { name: 'AI Smart Crop' });
    fireEvent.click(button);

    expect(requestSmartCrops).toHaveBeenCalledWith(imagePath);
  });

  it('auto-applies the active cropAspectRatio suggestion on arrival and switches presets on click', () => {
    useViewerStore.setState({ cropAspectRatio: '1:1' });
    const imagePath = 'C:\\Photos\\portrait.jpg';

    const { rerender } = render(
      <SmartCropControls currentImagePath={imagePath} isCropMode={true} />
    );

    act(() => {
      useAiStore.setState({
        smartCropSuggestions: {
          imagePath,
          suggestions: MOCK_SUGGESTIONS,
        },
      });
    });
    rerender(<SmartCropControls currentImagePath={imagePath} isCropMode={true} />);

    expect(useViewerStore.getState().cropRect).toEqual({
      x: 0.2,
      y: 0.0,
      width: 0.6,
      height: 1.0,
    });
    expect(screen.getByText('Face')).toBeTruthy();

    const pill169 = screen.getByRole('button', { name: '16:9' });
    fireEvent.click(pill169);

    expect(useViewerStore.getState().cropAspectRatio).toBe('16:9');
    expect(useViewerStore.getState().cropRect).toEqual({
      x: 0.0,
      y: 0.1,
      width: 1.0,
      height: 0.8,
    });
  });

  it('shows Saliency strategy badge and clears suggestions when switching images or exiting crop mode', () => {
    const landscapePath = 'C:\\Photos\\landscape.jpg';
    const nextPath = 'C:\\Photos\\next.jpg';
    useAiStore.setState({
      smartCropSuggestions: {
        imagePath: landscapePath,
        suggestions: [
          {
            preset: 'free',
            label: 'Subject',
            x: 0.1,
            y: 0.1,
            width: 0.85,
            height: 0.85,
            strategy: 'saliency',
          },
        ],
      },
    });

    const { rerender } = render(
      <SmartCropControls currentImagePath={landscapePath} isCropMode={true} />
    );
    expect(screen.getByText('Saliency')).toBeTruthy();

    // Switching images clears suggestions
    rerender(<SmartCropControls currentImagePath={nextPath} isCropMode={true} />);
    expect(useAiStore.getState().smartCropSuggestions).toEqual({
      imagePath: null,
      suggestions: [],
    });

    // Repopulate and exit crop mode -> clears suggestions
    act(() => {
      useAiStore.setState({
        smartCropSuggestions: {
          imagePath: nextPath,
          suggestions: MOCK_SUGGESTIONS,
        },
      });
    });
    rerender(<SmartCropControls currentImagePath={nextPath} isCropMode={false} />);
    expect(useAiStore.getState().smartCropSuggestions).toEqual({
      imagePath: null,
      suggestions: [],
    });
  });
});
