import { describe, expect, it, vi } from 'vitest';
import { computeHistogramFromRgba, sampleImageRgbaBounded } from './imageHistogram';

describe('computeHistogramFromRgba', () => {
  it('computes 256-bin RGB and Rec.709 luminance histograms with clipping stats', () => {
    // 4 pixels: pure black, pure white, pure red, mid gray
    const rgba = new Uint8ClampedArray([
      0, 0, 0, 255, 255, 255, 255, 255, 255, 0, 0, 255, 128, 128, 128, 255,
    ]);

    const hist = computeHistogramFromRgba(rgba, 2, 2);

    expect(hist.pixelCount).toBe(4);
    expect(hist.r[0]).toBe(1);
    expect(hist.r[255]).toBe(2);
    expect(hist.r[128]).toBe(1);
    expect(hist.g[0]).toBe(2);
    expect(hist.g[255]).toBe(1);
    expect(hist.b[0]).toBe(2);
    expect(hist.b[255]).toBe(1);

    // Rec.709 luma for pure red (255, 0, 0) = round(0.2126 * 255) = 54
    expect(hist.luma[0]).toBe(1);
    expect(hist.luma[54]).toBe(1);
    expect(hist.luma[128]).toBe(1);
    expect(hist.luma[255]).toBe(1);

    expect(hist.clippedShadowsPct).toBeCloseTo(25, 5);
    expect(hist.clippedHighlightsPct).toBeCloseTo(25, 5);
    expect(hist.maxCount).toBe(2);
  });

  it('handles empty buffers safely without NaN', () => {
    const hist = computeHistogramFromRgba(new Uint8ClampedArray(0), 0, 0);
    expect(hist.pixelCount).toBe(0);
    expect(hist.maxCount).toBe(1);
    expect(hist.clippedShadowsPct).toBe(0);
    expect(hist.clippedHighlightsPct).toBe(0);
  });
});

describe('sampleImageRgbaBounded', () => {
  it('returns null when image has zero natural dimensions', () => {
    const img = document.createElement('img');
    expect(sampleImageRgbaBounded(img)).toBeNull();
  });

  it('bounds sampled dimensions to at most 256px and handles tainted canvas errors', () => {
    const img = document.createElement('img');
    Object.defineProperty(img, 'naturalWidth', { value: 4000 });
    Object.defineProperty(img, 'naturalHeight', { value: 2000 });

    const drawImage = vi.fn();
    const getImageData = vi.fn((_x: number, _y: number, w: number, h: number) => ({
      data: new Uint8ClampedArray(w * h * 4),
    }));
    const getContextSpy = vi
      .spyOn(HTMLCanvasElement.prototype, 'getContext')
      .mockReturnValue({ drawImage, getImageData } as unknown as CanvasRenderingContext2D);

    const sample = sampleImageRgbaBounded(img, 512);
    expect(sample).not.toBeNull();
    expect(sample?.width).toBe(256);
    expect(sample?.height).toBe(128);
    expect(sample?.data.byteLength).toBe(256 * 128 * 4);

    getImageData.mockImplementationOnce(() => {
      throw new DOMException('Tainted canvas', 'SecurityError');
    });
    expect(sampleImageRgbaBounded(img, 256)).toBeNull();

    getContextSpy.mockRestore();
  });
});
