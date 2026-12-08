import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { ImageContextMenu } from '../ImageContextMenu';
import { AiJobBar } from '../AiJobBar';
import { clampMenuPosition } from '../../services/contextMenuPosition';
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

describe('ImageContextMenu', () => {
  beforeEach(() => {
    useAiStore.setState({ contextMenu: null });
  });

  it('clamps menu coordinates inside viewport bounds', () => {
    expect(clampMenuPosition(950, 750, 220, 140, 1000, 800)).toEqual({
      left: 772,
      top: 652,
    });
    expect(clampMenuPosition(-20, -10, 220, 140, 1000, 800)).toEqual({
      left: 8,
      top: 8,
    });
  });

  it('renders menu actions, triggers Find similar images, Copy text from image, and Save subject cutout (PNG), and dismisses on Escape', () => {
    const requestFindSimilar = vi.fn().mockResolvedValue(undefined);
    const requestExtractText = vi.fn().mockResolvedValue(undefined);
    const requestRemoveBackground = vi.fn().mockResolvedValue(undefined);
    useAiStore.setState({
      contextMenu: { x: 100, y: 120, imagePath: 'C:\\Photos\\cat.jpg' },
      requestFindSimilar,
      requestExtractText,
      requestRemoveBackground,
    });

    render(<ImageContextMenu />);
    const findBtn = screen.getByRole('menuitem', { name: 'Find similar images' });
    expect(findBtn).toBeInTheDocument();

    fireEvent.click(findBtn);
    expect(requestFindSimilar).toHaveBeenCalledWith('C:\\Photos\\cat.jpg');
    expect(useAiStore.getState().contextMenu).toBeNull();

    act(() => {
      useAiStore.setState({
        contextMenu: { x: 100, y: 120, imagePath: 'C:\\Photos\\cat.jpg' },
      });
    });
    const copyTextBtn = screen.getByRole('menuitem', { name: 'Copy text from image' });
    expect(copyTextBtn).toBeInTheDocument();
    fireEvent.click(copyTextBtn);
    expect(requestExtractText).toHaveBeenCalledWith('C:\\Photos\\cat.jpg');
    expect(useAiStore.getState().contextMenu).toBeNull();

    act(() => {
      useAiStore.setState({
        contextMenu: { x: 100, y: 120, imagePath: 'C:\\Photos\\cat.jpg' },
      });
    });
    const cutoutBtn = screen.getByRole('menuitem', { name: 'Save subject cutout (PNG)' });
    expect(cutoutBtn).toBeInTheDocument();
    fireEvent.click(cutoutBtn);
    expect(requestRemoveBackground).toHaveBeenCalledWith('C:\\Photos\\cat.jpg');
    expect(useAiStore.getState().contextMenu).toBeNull();

    const bubbleKeyDown = vi.fn();
    window.addEventListener('keydown', bubbleKeyDown);
    try {
      act(() => {
        useAiStore.setState({
          contextMenu: { x: 100, y: 120, imagePath: 'C:\\Photos\\cat.jpg' },
        });
      });
      expect(screen.getByRole('menu', { name: 'Image actions' })).toBeInTheDocument();
      fireEvent.keyDown(window, { key: 'Escape' });
      expect(useAiStore.getState().contextMenu).toBeNull();
      expect(bubbleKeyDown).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('keydown', bubbleKeyDown);
    }
  });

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
