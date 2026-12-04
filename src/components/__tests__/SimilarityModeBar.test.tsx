import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { SimilarityModeBar } from '../SimilarityModeBar';
import { useAiStore } from '../../state/aiStore';

describe('SimilarityModeBar', () => {
  beforeEach(() => {
    useAiStore.setState({
      similarityMode: {
        isActive: false,
        mode: 'similar',
        targetPath: null,
        query: null,
        results: [],
        minScore: 0.5,
      },
    });
  });

  it('renders semantic search query label, threshold slider, and exit button', () => {
    const exitSimilarityMode = vi.fn();
    const setSimilarityMinScore = vi.fn();
    useAiStore.setState({
      similarityMode: {
        isActive: true,
        mode: 'semantic',
        targetPath: null,
        query: 'dog on beach',
        results: [{ path: 'C:\\Photos\\dog.jpg', score: 0.31 }],
        minScore: 0.2,
      },
      exitSimilarityMode,
      setSimilarityMinScore,
    });

    render(<SimilarityModeBar matchCount={3} />);

    expect(screen.getByRole('region', { name: 'AI search results filter' })).toBeInTheDocument();
    expect(screen.getByText('AI Search')).toBeInTheDocument();
    expect(screen.getByText('“dog on beach”')).toBeInTheDocument();
    expect(screen.getByText('3 matches')).toBeInTheDocument();
    expect(screen.getByText('Min match: 20%')).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Minimum AI match threshold'), {
      target: { value: '28' },
    });
    expect(setSimilarityMinScore).toHaveBeenCalledWith(0.28);

    fireEvent.click(screen.getByRole('button', { name: 'Exit AI search' }));
    expect(exitSimilarityMode).toHaveBeenCalledTimes(1);
  });
});
