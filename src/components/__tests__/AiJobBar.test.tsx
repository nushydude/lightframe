import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { AiJobBar } from '../AiJobBar';
import { useAiStore } from '../../state/aiStore';
import type * as tauriCommands from '../../services/tauriCommands';

vi.mock('../../services/tauriCommands', async () => {
  const actual = await vi.importActual<typeof tauriCommands>('../../services/tauriCommands');
  return {
    ...actual,
    getAiJobs: vi.fn().mockResolvedValue([]),
    listenToAiJobUpdates: vi.fn().mockResolvedValue(() => {}),
  };
});

describe('AiJobBar', () => {
  it('dismisses AiDownloadPrompt on Escape without propagating to bubble-phase listeners', () => {
    const bubbleKeyDown = vi.fn();
    window.addEventListener('keydown', bubbleKeyDown);
    useAiStore.setState({
      downloadPromptRequest: { kind: 'findSimilar', targetPath: 'C:\\Photos\\cat.jpg' },
      activeJob: null,
    });

    try {
      render(<AiJobBar />);
      expect(
        screen.getByRole('dialog', { name: 'Download local CPU AI models' })
      ).toBeInTheDocument();
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(useAiStore.getState().downloadPromptRequest).toBeNull();
      expect(bubbleKeyDown).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', bubbleKeyDown);
    }
  });

  it('shows Download & Cut Out confirmation button in AiDownloadPrompt for removeBackground', () => {
    useAiStore.setState({
      downloadPromptRequest: { kind: 'removeBackground', targetPath: 'C:\\Photos\\cat.jpg' },
      activeJob: null,
    });

    render(<AiJobBar />);
    expect(screen.getByRole('button', { name: 'Download & Cut Out' })).toBeInTheDocument();
  });
});
