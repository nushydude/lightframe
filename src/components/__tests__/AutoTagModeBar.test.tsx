import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { AutoTagModeBar } from '../AutoTagModeBar';
import { useAiStore } from '../../state/aiStore';

describe('AutoTagModeBar', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAiStore.setState({
      autoTagMode: {
        isActive: true,
        results: [],
        selectedTag: null,
      },
    });
  });

  it('renders nothing when autoTagMode is inactive', () => {
    useAiStore.setState({
      autoTagMode: {
        isActive: false,
        results: [],
        selectedTag: null,
      },
    });

    const { container } = render(<AutoTagModeBar tagCounts={[]} totalCount={0} />);
    expect(container.firstChild).toBeNull();
  });

  it('renders All and category chips with aria-pressed, wires selection and Exit tags', () => {
    const selectAutoTag = vi.fn();
    const exitAutoTagMode = vi.fn();
    useAiStore.setState({ selectAutoTag, exitAutoTagMode });

    render(
      <AutoTagModeBar
        tagCounts={[
          { label: 'Nature', count: 9 },
          { label: 'People', count: 4 },
        ]}
        totalCount={15}
      />
    );

    expect(screen.getByText('AI Tags')).toBeTruthy();
    const allChip = screen.getByRole('button', { name: 'All (15)' });
    const natureChip = screen.getByRole('button', { name: 'Nature (9)' });
    const peopleChip = screen.getByRole('button', { name: 'People (4)' });

    expect(allChip.getAttribute('aria-pressed')).toBe('true');
    expect(natureChip.getAttribute('aria-pressed')).toBe('false');
    expect(peopleChip.getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(natureChip);
    expect(selectAutoTag).toHaveBeenCalledWith('Nature');

    fireEvent.click(screen.getByRole('button', { name: 'Exit tags' }));
    expect(exitAutoTagMode).toHaveBeenCalledTimes(1);
  });

  it('toggles selected category back to null when clicked again and resets via All', () => {
    const selectAutoTag = vi.fn();
    useAiStore.setState({
      autoTagMode: {
        isActive: true,
        results: [],
        selectedTag: 'Nature',
      },
      selectAutoTag,
    });

    render(<AutoTagModeBar tagCounts={[{ label: 'Nature', count: 9 }]} totalCount={15} />);

    const allChip = screen.getByRole('button', { name: 'All (15)' });
    const natureChip = screen.getByRole('button', { name: 'Nature (9)' });
    expect(allChip.getAttribute('aria-pressed')).toBe('false');
    expect(natureChip.getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(natureChip);
    expect(selectAutoTag).toHaveBeenCalledWith(null);

    fireEvent.click(allChip);
    expect(selectAutoTag).toHaveBeenLastCalledWith(null);
  });

  it('keeps the active selected tag pill visible at count 0 when no matching images remain and allows clearing it', () => {
    const selectAutoTag = vi.fn();
    useAiStore.setState({
      autoTagMode: {
        isActive: true,
        results: [],
        selectedTag: 'Nature',
      },
      selectAutoTag,
    });

    const { rerender } = render(
      <AutoTagModeBar tagCounts={[{ label: 'People', count: 3 }]} totalCount={3} />
    );

    const natureChip = screen.getByRole('button', { name: 'Nature (0)' });
    expect(natureChip.getAttribute('aria-pressed')).toBe('true');
    expect(natureChip.className).toContain('active');
    expect(screen.getByRole('button', { name: 'People (3)' })).toBeTruthy();

    fireEvent.click(natureChip);
    expect(selectAutoTag).toHaveBeenCalledWith(null);

    // Also stays visible when tagCounts is completely empty
    rerender(<AutoTagModeBar tagCounts={[]} totalCount={0} />);
    const emptyNatureChip = screen.getByRole('button', { name: 'Nature (0)' });
    expect(emptyNatureChip.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('No matching categories')).toBeTruthy();
  });
});
