import { describe, expect, it } from 'vitest';
import { detectSharpestFocusPoint } from './focusPoint';

describe('detectSharpestFocusPoint', () => {
  it('returns center for flat or tiny images', () => {
    const flat = new Uint8ClampedArray(32 * 32 * 4).fill(128);
    expect(detectSharpestFocusPoint(flat, 32, 32)).toEqual({ x: 0.5, y: 0.5 });
    expect(detectSharpestFocusPoint(new Uint8ClampedArray(2 * 2 * 4), 2, 2)).toEqual({
      x: 0.5,
      y: 0.5,
    });
  });

  it('locates the sharpest high-contrast subject region in normalized coordinates', () => {
    const width = 64;
    const height = 64;
    const rgba = new Uint8ClampedArray(width * height * 4).fill(120);

    // Place a crisp checkerboard texture in the upper-right quadrant (x: 42..58, y: 8..24)
    for (let y = 8; y < 24; y += 1) {
      for (let x = 42; x < 58; x += 1) {
        const val = (x + y) % 2 === 0 ? 255 : 0;
        const offset = (y * width + x) * 4;
        rgba[offset] = val;
        rgba[offset + 1] = val;
        rgba[offset + 2] = val;
        rgba[offset + 3] = 255;
      }
    }

    const focus = detectSharpestFocusPoint(rgba, width, height);
    expect(focus.x).toBeGreaterThan(0.6);
    expect(focus.x).toBeLessThan(0.95);
    expect(focus.y).toBeGreaterThan(0.05);
    expect(focus.y).toBeLessThan(0.45);
  });
});
