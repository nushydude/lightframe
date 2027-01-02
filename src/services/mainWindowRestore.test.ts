import { describe, expect, it, vi } from 'vitest';
import type { Monitor } from '@tauri-apps/api/window';
import { DEFAULT_SETTINGS } from '../types/settings';
import { displayKeyFromMonitor } from './windowBounds';
import { restoreMainWindowBounds } from './mainWindowRestore';

vi.mock('@tauri-apps/api/window', () => ({
  availableMonitors: vi.fn(),
  currentMonitor: vi.fn(),
  PhysicalPosition: class PhysicalPosition {
    constructor(
      public x: number,
      public y: number
    ) {}
  },
  PhysicalSize: class PhysicalSize {
    constructor(
      public width: number,
      public height: number
    ) {}
  },
}));

const monitor = {
  name: 'Primary',
  position: { x: 0, y: 0 },
  size: { width: 1920, height: 1080 },
  workArea: {
    position: { x: 0, y: 0 },
    size: { width: 1920, height: 1040 },
  },
  scaleFactor: 1,
} as unknown as Monitor;

function restoreSettings() {
  const displayKey = displayKeyFromMonitor(monitor);
  if (!displayKey) throw new Error('Expected a display key');
  return {
    ...DEFAULT_SETTINGS,
    rememberWindowBounds: true,
    lastWindowDisplayKey: displayKey,
    windowBoundsByDisplay: {
      [displayKey]: { x: 100, y: 120, width: 1000, height: 700 },
    },
  };
}

describe('restoreMainWindowBounds', () => {
  it('restores position before size from the active display bounds', async () => {
    const calls: string[] = [];
    const setSize = vi.fn(async (size: { width: number; height: number }) => {
      calls.push(`size:${size.width}x${size.height}`);
    });
    const setPosition = vi.fn(async (position: { x: number; y: number }) => {
      calls.push(`position:${position.x},${position.y}`);
    });

    await restoreMainWindowBounds({ setSize, setPosition }, restoreSettings(), () => true, {
      current: async () => monitor,
      available: async () => [monitor],
    });

    expect(calls).toEqual(['position:100,120', 'size:1000x700']);
  });

  it('does not resize a window after restore is cancelled during positioning', async () => {
    let canContinue = true;
    const setSize = vi.fn(async () => {});
    const setPosition = vi.fn(async () => {
      canContinue = false;
    });

    await restoreMainWindowBounds({ setSize, setPosition }, restoreSettings(), () => canContinue, {
      current: async () => monitor,
      available: async () => [monitor],
    });

    expect(setPosition).toHaveBeenCalledTimes(1);
    expect(setSize).not.toHaveBeenCalled();
  });
});
