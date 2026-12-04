import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { DuplicateModeBar } from '../DuplicateModeBar';
import { DEFAULT_DUPLICATE_SIMILARITY_THRESHOLD, useAiStore } from '../../state/aiStore';

describe('DuplicateModeBar', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAiStore.setState({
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

  it('shows summary, wires Select duplicates, Rescan with adjusted threshold, and Exit duplicates', () => {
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

    fireEvent.click(screen.getByRole('button', { name: 'Rescan' }));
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
});
