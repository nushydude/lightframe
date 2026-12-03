import { describe, expect, it } from 'vitest';
import {
  buildLookPreviewFilter,
  computeClippingMask,
  computeFocusPeakingMask,
} from './visualAnalysis';
import { DEFAULT_LOOK_ADJUSTMENTS } from '../state/viewerAnalysisStore';

describe('computeFocusPeakingMask', () => {
  it('highlights sharp edges and leaves flat regions transparent', () => {
    const width = 6;
    const height = 6;
    const rgba = new Uint8ClampedArray(width * height * 4);

    // Left half black (0), right half white (255) -> sharp vertical edge at x = 2..3
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const val = x >= 3 ? 255 : 0;
        const offset = (y * width + x) * 4;
        rgba[offset] = val;
        rgba[offset + 1] = val;
        rgba[offset + 2] = val;
        rgba[offset + 3] = 255;
      }
    }

    const mask = computeFocusPeakingMask(rgba, width, height, 48);

    // Interior edge pixel (x=2, y=2) should be highlighted
    const edgeAlpha = mask[(2 * width + 2) * 4 + 3];
    expect(edgeAlpha).toBeGreaterThan(0);

    // Flat interior pixel (x=1, y=2) should remain transparent
    const flatAlpha = mask[(2 * width + 1) * 4 + 3];
    expect(flatAlpha).toBe(0);
  });

  it('returns transparent mask for tiny or uniform images', () => {
    const flat = new Uint8ClampedArray(5 * 5 * 4).fill(120);
    const mask = computeFocusPeakingMask(flat, 5, 5, 48);
    expect(mask.every((v) => v === 0)).toBe(true);
  });
});

describe('computeClippingMask', () => {
  it('marks highlights red, shadows blue, and midtones transparent', () => {
    const rgba = new Uint8ClampedArray([
      254,
      255,
      253,
      255, // highlight
      1,
      2,
      0,
      255, // shadow
      100,
      120,
      140,
      255, // midtone
    ]);

    const mask = computeClippingMask(rgba, 3, 1);

    // Highlight -> red
    expect(mask[0]).toBeGreaterThan(200);
    expect(mask[1]).toBeLessThan(100);
    expect(mask[3]).toBeGreaterThan(0);

    // Shadow -> blue
    expect(mask[4]).toBeLessThan(100);
    expect(mask[6]).toBeGreaterThan(200);
    expect(mask[7]).toBeGreaterThan(0);

    // Midtone -> transparent
    expect(mask[11]).toBe(0);
  });
});

describe('buildLookPreviewFilter', () => {
  it('returns empty string when all adjustments are neutral', () => {
    expect(buildLookPreviewFilter(DEFAULT_LOOK_ADJUSTMENTS)).toBe('');
  });

  it('builds CSS filter string for non-neutral adjustments', () => {
    const filter = buildLookPreviewFilter({
      exposure: 20,
      contrast: -10,
      saturation: 30,
      temperature: 40,
    });
    expect(filter).toContain('brightness(1.20)');
    expect(filter).toContain('contrast(0.90)');
    expect(filter).toContain('saturate(1.30)');
    expect(filter).toContain('sepia(');
  });

  it('applies cool hue-rotate for negative temperature', () => {
    const filter = buildLookPreviewFilter({
      ...DEFAULT_LOOK_ADJUSTMENTS,
      temperature: -50,
    });
    expect(filter).toBe('hue-rotate(12deg)');
  });
});
