import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { AnimationControls } from './AnimationControls';

describe('AnimationControls', () => {
  it('does not render when frameCount <= 1', () => {
    const { container } = render(
      <AnimationControls
        frameCount={1}
        currentFrame={0}
        isPlaying={true}
        onTogglePlayPause={vi.fn()}
        onStepPrev={vi.fn()}
        onStepNext={vi.fn()}
        onSeekFrame={vi.fn()}
      />
    );
    expect(container.firstChild).toBeNull();
  });

  it('renders playback controls, frame counter, and dispatches step/play/seek callbacks', () => {
    const onTogglePlayPause = vi.fn();
    const onStepPrev = vi.fn();
    const onStepNext = vi.fn();
    const onSeekFrame = vi.fn();

    render(
      <AnimationControls
        frameCount={12}
        currentFrame={2}
        isPlaying={false}
        onTogglePlayPause={onTogglePlayPause}
        onStepPrev={onStepPrev}
        onStepNext={onStepNext}
        onSeekFrame={onSeekFrame}
      />
    );

    expect(screen.getByText('Frame 3 / 12')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Previous frame' }));
    expect(onStepPrev).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Play animation' }));
    expect(onTogglePlayPause).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Next frame' }));
    expect(onStepNext).toHaveBeenCalledTimes(1);

    fireEvent.change(screen.getByRole('slider', { name: 'Animation frame scrubber' }), {
      target: { value: '7' },
    });
    expect(onSeekFrame).toHaveBeenCalledWith(7);
  });
});
