import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { AiJobBar } from '../AiJobBar';
import { useAiStore } from '../../state/aiStore';
import { useViewerStore } from '../../state/viewerStore';
import * as tauriCommands from '../../services/tauriCommands';

vi.mock('../../services/tauriCommands', async () => {
  const actual = await vi.importActual<typeof tauriCommands>('../../services/tauriCommands');
  return {
    ...actual,
    getAiJobs: vi.fn().mockResolvedValue([]),
    cancelAiJob: vi.fn().mockResolvedValue(true),
    listenToAiJobUpdates: vi.fn().mockResolvedValue(() => {}),
  };
});

describe('AiJobBar', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(tauriCommands.getAiJobs).mockResolvedValue([]);
    vi.mocked(tauriCommands.cancelAiJob).mockResolvedValue(true);
    vi.mocked(tauriCommands.listenToAiJobUpdates).mockResolvedValue(() => {});
    useViewerStore.setState({ folderPath: 'C:\\Photos\\One', sessionId: 'session-1' });
    useAiStore.setState({
      jobs: [],
      activeJob: null,
      trackedActiveJobs: [],
      downloadPromptRequest: null,
      resumeRequestAfterDownload: null,
      resumeRequestContext: null,
      pendingSearchRequest: null,
      supersededJobIds: [],
    });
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

  it('registers listenToAiJobUpdates before calling getAiJobs and cleans up if unmounted early (BL-027)', async () => {
    let resolveListen!: (fn: () => void) => void;
    const unlisten = vi.fn();
    vi.mocked(tauriCommands.listenToAiJobUpdates).mockReturnValueOnce(
      new Promise<() => void>((resolve) => {
        resolveListen = resolve;
      })
    );

    const { unmount } = render(<AiJobBar />);
    expect(tauriCommands.listenToAiJobUpdates).toHaveBeenCalledTimes(1);
    expect(tauriCommands.getAiJobs).not.toHaveBeenCalled();

    unmount();
    resolveListen(unlisten);
    await vi.waitFor(() => {
      expect(unlisten).toHaveBeenCalledTimes(1);
    });
    expect(tauriCommands.getAiJobs).not.toHaveBeenCalled();
  });

  it('cancels active session-scoped AI job when sessionId changes (BL-027)', async () => {
    useAiStore.setState({
      jobs: [
        {
          jobId: 'cutout-session-1',
          kind: 'removeBackground',
          status: 'running',
          phase: 'Removing background',
          completed: 1,
          total: 4,
          sessionId: 'session-1',
        },
      ],
      activeJob: {
        jobId: 'cutout-session-1',
        kind: 'removeBackground',
        status: 'running',
        phase: 'Removing background',
        completed: 1,
        total: 4,
        sessionId: 'session-1',
      },
    });

    render(<AiJobBar />);
    expect(tauriCommands.cancelAiJob).not.toHaveBeenCalled();

    await act(async () => {
      useViewerStore.setState({ sessionId: 'session-2', folderPath: 'C:\\Photos\\Two' });
      await Promise.resolve();
    });

    await vi.waitFor(() => {
      expect(tauriCommands.cancelAiJob).toHaveBeenCalledWith('cutout-session-1');
    });
  });
});
