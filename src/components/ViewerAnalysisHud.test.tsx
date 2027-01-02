import { act, fireEvent, render, screen } from '@testing-library/react';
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

  it('rotates and aligns focus peaking overlay when the image is rotated 90 degrees', () => {
    const img = document.createElement('img');
    Object.defineProperty(img, 'complete', { value: true });
    Object.defineProperty(img, 'naturalWidth', { value: 32 });
    Object.defineProperty(img, 'naturalHeight', { value: 16 });

    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage: vi.fn(),
      getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(32 * 16 * 4) })),
      clearRect: vi.fn(),
      createImageData: vi.fn((w: number, h: number) => ({
        data: new Uint8ClampedArray(w * h * 4),
      })),
      putImageData: vi.fn(),
    } as unknown as CanvasRenderingContext2D);

    useViewerAnalysisStore.setState({ showFocusPeaking: true });

    render(
      <ViewerAnalysisHud
        imgRef={{ current: img }}
        containerRef={{ current: document.createElement('div') }}
        imageBounds={{ left: 100, top: 50, width: 200, height: 400 }}
        imageKey="rotated.jpg::1"
        rotation={90}
      />
    );

    const overlay = screen.getByLabelText('Visual analysis overlay') as HTMLCanvasElement;
    expect(overlay.style.transform).toBe('rotate(90deg)');
    expect(overlay.style.width).toBe('400px');
    expect(overlay.style.height).toBe('200px');
    expect(overlay.style.left).toBe('0px');
    expect(overlay.style.top).toBe('150px');
  });

  it('clamps loupe edge sampling, rotates sampling for 90deg rotation, and keeps loupe within viewport bounds', () => {
    const img = document.createElement('img');
    Object.defineProperty(img, 'complete', { value: true });
    Object.defineProperty(img, 'naturalWidth', { value: 400 });
    Object.defineProperty(img, 'naturalHeight', { value: 300 });

    const drawImage = vi.fn();
    const rotate = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
      drawImage,
      getImageData: vi.fn(() => ({ data: new Uint8ClampedArray(16 * 16 * 4) })),
      clearRect: vi.fn(),
      save: vi.fn(),
      restore: vi.fn(),
      translate: vi.fn(),
      rotate,
      createImageData: vi.fn((w: number, h: number) => ({
        data: new Uint8ClampedArray(w * h * 4),
      })),
      putImageData: vi.fn(),
    } as unknown as CanvasRenderingContext2D);

    const rafCallbacks: FrameRequestCallback[] = [];
    vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
      rafCallbacks.push(cb);
      return rafCallbacks.length;
    });
    vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => undefined);

    const container = document.createElement('div');
    vi.spyOn(container, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 500,
      height: 400,
      right: 500,
      bottom: 400,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    useViewerAnalysisStore.setState({ showLoupe: true });

    render(
      <ViewerAnalysisHud
        imgRef={{ current: img }}
        containerRef={{ current: container }}
        imageBounds={{ left: 0, top: 0, width: 500, height: 400 }}
        imageKey="loupe.jpg::1"
        rotation={90}
      />
    );

    // Move pointer near the bottom-right corner where naive left=x+20 would clip off-screen.
    act(() => {
      fireEvent(container, new MouseEvent('pointermove', { clientX: 495, clientY: 395 }));
      for (const cb of rafCallbacks.splice(0)) {
        cb(16);
      }
    });

    const loupe = screen.getByRole('region', { name: '1:1 precision loupe' }) as HTMLDivElement;
    const left = parseFloat(loupe.style.left);
    const top = parseFloat(loupe.style.top);
    expect(left).toBeGreaterThanOrEqual(8);
    expect(left + 180).toBeLessThanOrEqual(500);
    expect(top).toBeGreaterThanOrEqual(8);
    expect(top + 180).toBeLessThanOrEqual(400);

    expect(rotate).toHaveBeenCalled();
    expect(drawImage).toHaveBeenCalled();
    const [, srcX, srcY, sw, sh] = drawImage.mock.calls[drawImage.mock.calls.length - 1];
    expect(srcX).toBeGreaterThanOrEqual(0);
    expect(srcX + sw).toBeLessThanOrEqual(400);
    expect(srcY).toBeGreaterThanOrEqual(0);
    expect(srcY + sh).toBeLessThanOrEqual(300);
  });

  it('keeps LookPreviewCard mounted in tiled mode while suppressing pixel sampling, histogram, overlay, and loupe', () => {
    const getContextSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext');
    useViewerAnalysisStore.setState({
      showHistogram: true,
      showFocusPeaking: true,
      showClippingOverlay: true,
      showLoupe: true,
      showLookPreview: true,
    });

    const img = document.createElement('img');
    Object.defineProperty(img, 'complete', { value: true });
    Object.defineProperty(img, 'naturalWidth', { value: 64 });
    Object.defineProperty(img, 'naturalHeight', { value: 64 });

    render(
      <ViewerAnalysisHud
        imgRef={{ current: img }}
        containerRef={{ current: document.createElement('div') }}
        imageBounds={{ left: 0, top: 0, width: 64, height: 64 }}
        imageKey="tiled.jpg::1"
        isTiledRendererActive={true}
      />
    );

    expect(screen.getByLabelText('Real-time look preview')).toBeInTheDocument();
    expect(screen.queryByLabelText('Live histogram')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Visual analysis overlay')).not.toBeInTheDocument();
    expect(screen.queryByRole('region', { name: '1:1 precision loupe' })).not.toBeInTheDocument();
    expect(getContextSpy).not.toHaveBeenCalled();

    const exposureSlider = screen.getByLabelText('Exposure');
    fireEvent.change(exposureSlider, { target: { value: '25' } });
    expect(useViewerAnalysisStore.getState().lookAdjustments.exposure).toBe(25);
  });
});
