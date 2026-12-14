import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { CropOverlay } from './CropOverlay';

vi.mock('../state/viewerStore', () => ({
  useViewerStore: (
    selector: (state: {
      cropAspectRatio: 'free';
      setCropRect: () => void;
      setCropAspectRatio: () => void;
      commitCropPreview: () => void;
    }) => unknown
  ) =>
    selector({
      cropAspectRatio: 'free',
      setCropRect: vi.fn(),
      setCropAspectRatio: vi.fn(),
      commitCropPreview: vi.fn(),
    }),
}));

describe('CropOverlay', () => {
  it('renders four scrim panels instead of a giant box-shadow halo', () => {
    const { container } = render(
      <CropOverlay
        imageBounds={{ left: 10, top: 20, width: 200, height: 100 }}
        cropRect={{ x: 0.25, y: 0.2, width: 0.5, height: 0.6 }}
      />
    );

    const scrims = container.querySelectorAll('.crop-scrim');
    expect(scrims).toHaveLength(4);

    const selection = container.querySelector('.crop-selection') as HTMLDivElement;
    expect(selection).not.toBeNull();
    expect(selection.style.boxShadow).toBe('');
  });
});
