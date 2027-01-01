import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { DuplicateModeBar } from '../DuplicateModeBar';
import { DEFAULT_DUPLICATE_SIMILARITY_THRESHOLD, useAiStore } from '../../state/aiStore';

describe('DuplicateModeBar', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAiStore.setState({
      jobs: [],
      activeJob: null,
      trackedActiveJobs: [],
      pendingSearchRequest: null,
      pendingDuplicateThreshold: null,
      downloadPromptRequest: null,
      resumeRequestAfterDownload: null,
      duplicateMode: {
        isActive: true,
        clusters: [],
        minSimilarity: DEFAULT_DUPLICATE_SIMILARITY_THRESHOLD,
      },
    });
  });

  it('renders nothing when duplicateMode is inactive', () => {
    useAiStore.setState({
      duplicateMode: {
        isActive: false,
        clusters: [],
        minSimilarity: DEFAULT_DUPLICATE_SIMILARITY_THRESHOLD,
      },
    });

    const { container } = render(
      <DuplicateModeBar
        clusterCount={0}
        duplicatePaths={[]}
        totalClusteredCount={0}
        onSelectDuplicates={vi.fn()}
      />
    );
    expect(container.firstChild).toBeNull();
  });

  it('shows summary, wires Select duplicates, Rescan with adjusted threshold, and Exit duplicates', async () => {
    const requestFindDuplicates = vi.fn().mockResolvedValue(undefined);
    const exitDuplicateMode = vi.fn();
    const onSelectDuplicates = vi.fn();

    useAiStore.setState({
      requestFindDuplicates,
      exitDuplicateMode,
    });

    const duplicatePaths = ['C:\\Photos\\dup1.jpg', 'C:\\Photos\\dup2.jpg'];
    render(
      <DuplicateModeBar
        clusterCount={2}
        duplicatePaths={duplicatePaths}
        totalClusteredCount={4}
        onSelectDuplicates={onSelectDuplicates}
      />
    );

    expect(screen.getByText('Duplicates')).toBeTruthy();
    expect(screen.getByText('2 clusters · 4 photos')).toBeTruthy();

    const selectBtn = screen.getByRole('button', { name: 'Select duplicates (2)' });
    fireEvent.click(selectBtn);
    expect(onSelectDuplicates).toHaveBeenCalledWith(duplicatePaths);

    const slider = screen.getByLabelText('Duplicate similarity threshold');
    fireEvent.change(slider, { target: { value: '93' } });
    expect(screen.getByText('Threshold: 93%')).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Rescan' }));
    });
    expect(requestFindDuplicates).toHaveBeenCalledWith(0.93);

    fireEvent.click(screen.getByRole('button', { name: 'Exit duplicates' }));
    expect(exitDuplicateMode).toHaveBeenCalledTimes(1);
  });

  it('disables Select duplicates button when no duplicates exist', () => {
    render(
      <DuplicateModeBar
        clusterCount={0}
        duplicatePaths={[]}
        totalClusteredCount={0}
        onSelectDuplicates={vi.fn()}
      />
    );

    expect(screen.getByText('No duplicates found')).toBeTruthy();
    const selectBtn = screen.getByRole('button', { name: 'Select duplicates (0)' });
    expect((selectBtn as HTMLButtonElement).disabled).toBe(true);
  });

  it('resyncs the threshold slider to the committed store value when rescan rejects', async () => {
    const requestFindDuplicates = vi.fn().mockRejectedValue(new Error('IPC error'));
    useAiStore.setState({ requestFindDuplicates });

    render(
      <DuplicateModeBar
        clusterCount={1}
        duplicatePaths={['C:\\Photos\\dup1.jpg']}
        totalClusteredCount={2}
        onSelectDuplicates={vi.fn()}
      />
    );

    const slider = screen.getByLabelText('Duplicate similarity threshold') as HTMLInputElement;
    fireEvent.change(slider, { target: { value: '95' } });
    expect(slider.value).toBe('95');

    fireEvent.click(screen.getByRole('button', { name: 'Rescan' }));
    await waitFor(() => {
      expect(slider.value).toBe('88');
    });
    expect(screen.getByText('Threshold: 88%')).toBeTruthy();
  });

  it('resyncs the threshold slider when a running duplicate rescan is cancelled or fails', async () => {
    const requestFindDuplicates = vi.fn().mockImplementation(async (threshold?: number) => {
      useAiStore.setState({
        pendingDuplicateThreshold: threshold ?? DEFAULT_DUPLICATE_SIMILARITY_THRESHOLD,
        activeJob: {
          jobId: 'dup-rescan-1',
          kind: 'findDuplicates',
          status: 'running',
          phase: 'Clustering duplicates',
          completed: 2,
          total: 10,
        },
        jobs: [
          {
            jobId: 'dup-rescan-1',
            kind: 'findDuplicates',
            status: 'running',
            phase: 'Clustering duplicates',
            completed: 2,
            total: 10,
          },
        ],
      });
    });
    useAiStore.setState({ requestFindDuplicates });

    render(
      <DuplicateModeBar
        clusterCount={1}
        duplicatePaths={['C:\\Photos\\dup1.jpg']}
        totalClusteredCount={2}
        onSelectDuplicates={vi.fn()}
      />
    );

    const slider = screen.getByLabelText('Duplicate similarity threshold') as HTMLInputElement;
    fireEvent.change(slider, { target: { value: '94' } });
    fireEvent.click(screen.getByRole('button', { name: 'Rescan' }));

    await waitFor(() => {
      expect(requestFindDuplicates).toHaveBeenCalledWith(0.94);
    });
    // Stays at dragged value while rescan is active
    expect(slider.value).toBe('94');

    // Rescan is cancelled -> slider snaps back to committed 88%
    act(() => {
      useAiStore.setState({
        pendingDuplicateThreshold: null,
        activeJob: null,
        jobs: [
          {
            jobId: 'dup-rescan-1',
            kind: 'findDuplicates',
            status: 'cancelled',
            phase: 'Cancelled',
            completed: 2,
            total: 10,
          },
        ],
      });
    });

    expect(slider.value).toBe('88');
    expect(screen.getByText('Threshold: 88%')).toBeTruthy();

    // Drag again and fail directly -> snaps back to committed 88%
    fireEvent.change(slider, { target: { value: '96' } });
    expect(slider.value).toBe('96');
    act(() => {
      useAiStore.setState({
        jobs: [
          {
            jobId: 'dup-rescan-2',
            kind: 'findDuplicates',
            status: 'failed',
            phase: 'Failed',
            completed: 1,
            total: 10,
            error: 'Read error',
          },
        ],
      });
    });

    expect(slider.value).toBe('88');
  });

  it('resyncs the threshold slider when a rescan fails to start without opening a job', async () => {
    const requestFindDuplicates = vi.fn().mockResolvedValue(undefined);
    useAiStore.setState({ requestFindDuplicates });

    render(
      <DuplicateModeBar
        clusterCount={1}
        duplicatePaths={['C:\\Photos\\dup1.jpg']}
        totalClusteredCount={2}
        onSelectDuplicates={vi.fn()}
      />
    );

    const slider = screen.getByLabelText('Duplicate similarity threshold') as HTMLInputElement;
    fireEvent.change(slider, { target: { value: '91' } });
    expect(slider.value).toBe('91');

    fireEvent.click(screen.getByRole('button', { name: 'Rescan' }));
    await waitFor(() => {
      expect(slider.value).toBe('88');
    });
  });
});
