import { describe, expect, it } from 'vitest';
import { clampMenuPosition } from './contextMenuPosition';

describe('clampMenuPosition', () => {
  it('clamps menu coordinates inside viewport bounds', () => {
    expect(clampMenuPosition(950, 750, 220, 140, 1000, 800)).toEqual({
      left: 772,
      top: 652,
    });
    expect(clampMenuPosition(-20, -10, 220, 140, 1000, 800)).toEqual({
      left: 8,
      top: 8,
    });
  });
});
