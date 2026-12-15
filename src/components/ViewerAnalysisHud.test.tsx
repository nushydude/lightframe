import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createRef } from 'react';
import { ViewerAnalysisHud } from './ViewerAnalysisHud';
import { useViewerAnalysisStore } from '../state/viewerAnalysisStore';

describe('ViewerAnalysisHud', () => {
  beforeEach(() => {
    useViewerAnalysisStore.getState().resetAllOverlays();
    vi.restoreAllMocks();
  });

  it('renders nothing when all overlays are disabled', () => {
    const imgRef = createRef<HTMLImageElement>();
    const containerRef = createRef<HTMLDivElement>();
    const { container } = render(
      <ViewerAnalysisHud
        imgRef={imgRef}
        containerRef={containerRef}
        imageBounds={null}
        imageKey="test::1"
      />
    );
    expect(container).toBeEmptyDOMElement();
  });

  it('renders histogram HUD and look preview controls and updates store adjustments', () => {
    const img = document.createElement('img');
    Object.defineProperty(img, 'complete', { value: true });
    Object.defineProperty(img, 'naturalWidth', { value: 64 });
    Object.defineProperty(img, 'naturalHeight', { value: 64 });

    const rgba = new Uint8ClampedArray(64 * 64 * 4);
    rgba[0] = 255;
    rgba[1] = 255;
    rgba[2] = 255;
    rgba[3] = 255;

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: vi.fn(),
      getImageData: vi.fn(() => ({ data: rgba })),
      clearRect: vi.fn(),
      createImageData: vi.fn((w: number, h: number) => ({
        data: new Uint8ClampedArray(w * h * 4),
      })),
      putImageData: vi.fn(),
    } as unknown as CanvasRenderingContext2D);

    useViewerAnalysisStore.setState({
      showHistogram: true,
      showLookPreview: true,
    });

    const imgRef = { current: img };
    const containerRef = { current: document.createElement('div') };

    render(
      <ViewerAnalysisHud
        imgRef={imgRef}
        containerRef={containerRef}
        imageBounds={{ left: 0, top: 0, width: 64, height: 64 }}
        imageKey="photo.jpg::1"
      />
    );

    expect(screen.getByLabelText('Live histogram')).toBeInTheDocument();
    expect(screen.getByLabelText('RGB and luminance histogram')).toBeInTheDocument();
    expect(screen.getByLabelText('Real-time look preview')).toBeInTheDocument();

    const exposureSlider = screen.getByLabelText('Exposure');
    fireEvent.change(exposureSlider, { target: { value: '35' } });
    expect(useViewerAnalysisStore.getState().lookAdjustments.exposure).toBe(35);

    fireEvent.click(screen.getByRole('button', { name: 'Reset' }));
    expect(useViewerAnalysisStore.getState().lookAdjustments.exposure).toBe(0);
  });

  it('renders analysis overlay canvas when focus peaking or clipping is active', () => {
    const img = document.createElement('img');
    Object.defineProperty(img, 'complete', { value: true });
    Object.defineProperty(img, 'naturalWidth', { value: 16 });
    Object.defineProperty(img, 'naturalHeight', { value: 16 });

    const putImageData = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: vi.fn(),
      getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(16 * 16 * 4) })),
      clearRect: vi.fn(),
      createImageData: vi.fn((w: number, h: number) => ({
        data: new Uint8ClampedArray(w * h * 4),
      })),
      putImageData,
    } as unknown as CanvasRenderingContext2D);

    useViewerAnalysisStore.setState({
      showFocusPeaking: true,
      showClippingOverlay: true,
    });

    render(
      <ViewerAnalysisHud
        imgRef={{ current: img }}
        containerRef={{ current: document.createElement('div') }}
        imageBounds={{ left: 10, top: 20, width: 100, height: 100 }}
        imageKey="photo.jpg::2"
      />
    );

    expect(screen.getByLabelText('Visual analysis overlay')).toBeInTheDocument();
    expect(putImageData).toHaveBeenCalled();
  });

  it('skips duplicate image sampling when rendered image signature is unchanged', () => {
    const img = document.createElement('img');
    img.src = 'asset://localhost/photo.jpg';
    Object.defineProperty(img, 'complete', { value: true });
    Object.defineProperty(img, 'naturalWidth', { value: 32 });
    Object.defineProperty(img, 'naturalHeight', { value: 32 });

    const drawImage = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage,
      getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(32 * 32 * 4) })),
      clearRect: vi.fn(),
      createImageData: vi.fn((w: number, h: number) => ({
        data: new Uint8ClampedArray(w * h * 4),
      })),
      putImageData: vi.fn(),
    } as unknown as CanvasRenderingContext2D);

    useViewerAnalysisStore.setState({ showHistogram: true });

    const imgRef = { current: img };
    const containerRef = { current: document.createElement('div') };
    const { rerender } = render(
      <ViewerAnalysisHud
        imgRef={imgRef}
        containerRef={containerRef}
        imageBounds={{ left: 0, top: 0, width: 32, height: 32 }}
        imageKey="photo.jpg::1"
      />
    );
    expect(drawImage).toHaveBeenCalledTimes(1);

    rerender(
      <ViewerAnalysisHud
        imgRef={imgRef}
        containerRef={containerRef}
        imageBounds={{ left: 0, top: 0, width: 64, height: 64 }}
        imageKey="photo.jpg::2"
      />
    );
    expect(drawImage).toHaveBeenCalledTimes(1);
  });
});
