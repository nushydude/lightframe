import { describe, expect, it } from 'vitest';
import { calculateContactSheetLayout } from './contactSheetLayout';
import {
  applyMarqueeSelection,
  calculateAutoScrollVelocity,
  clampMarqueePoint,
  getContactSheetGridOriginX,
  getIntersectingIndicesInLayout,
  hasExceededDragThreshold,
  MARQUEE_DRAG_THRESHOLD_PX,
  normalizeMarqueeRect,
  resolveMarqueeSelectionMode,
  selectRangePaths,
  toggleSelectionPath,
} from './contactSheetSelection';

describe('contactSheetSelection', () => {
  it('toggles a single path in the selection', () => {
    expect(toggleSelectionPath([], 'a')).toEqual(['a']);
    expect(toggleSelectionPath(['a', 'b'], 'a')).toEqual(['b']);
  });

  it('adds an inclusive range of paths to the selection', () => {
    const images = [{ path: 'a' }, { path: 'b' }, { path: 'c' }, { path: 'd' }];

    expect(selectRangePaths(images, 1, 3, ['a'])).toEqual(['a', 'b', 'c', 'd']);
    expect(selectRangePaths(images, 3, 1, [])).toEqual(['b', 'c', 'd']);
  });

  it('checks drag threshold strictly above the configured distance', () => {
    expect(hasExceededDragThreshold({ x: 10, y: 10 }, { x: 15, y: 10 })).toBe(false);
    expect(
      hasExceededDragThreshold({ x: 10, y: 10 }, { x: 10 + MARQUEE_DRAG_THRESHOLD_PX + 1, y: 10 })
    ).toBe(true);
    expect(hasExceededDragThreshold({ x: 0, y: 0 }, { x: 3, y: 4 })).toBe(false);
    expect(hasExceededDragThreshold({ x: 0, y: 0 }, { x: 4, y: 4 })).toBe(true);
  });

  it('normalizes marquee rects in any drag direction and clamps points to bounds', () => {
    expect(normalizeMarqueeRect({ x: 200, y: 300 }, { x: 50, y: 80 })).toEqual({
      left: 50,
      top: 80,
      width: 150,
      height: 220,
    });
    expect(clampMarqueePoint({ x: -25, y: 950 }, 800, 600)).toEqual({ x: 0, y: 600 });
  });

  it('computes centered grid origin and intersecting indices across rows including offscreen rows', () => {
    const contentWidth = 1_200;
    const layout = calculateContactSheetLayout({
      desiredItemSize: 140,
      contentWidth,
      viewportHeight: 500,
      scrollTop: 0,
      resultCount: 500,
    });

    // 1200px width -> 7 columns of 140px with 20px gaps = 1100px tracks -> centered origin at 50px
    expect(layout.columns).toBe(7);
    expect(getContactSheetGridOriginX(contentWidth, layout)).toBe(50);

    // Drag across cols 0..1 and rows 0..1
    const topLeftIndices = getIntersectingIndicesInLayout(
      { left: 60, top: 30, width: 200, height: 220 },
      layout,
      contentWidth,
      500
    );
    expect(topLeftIndices).toEqual([0, 1, 7, 8]);

    // Drag strictly inside a column gap (between col 0 [50..190] and col 1 [210..350])
    expect(
      getIntersectingIndicesInLayout(
        { left: 195, top: 30, width: 10, height: 100 },
        layout,
        contentWidth,
        500
      )
    ).toEqual([]);

    // Drag strictly inside a row gap (row 0 ends at 24+168=192, row 1 starts at 212)
    expect(
      getIntersectingIndicesInLayout(
        { left: 60, top: 195, width: 100, height: 10 },
        layout,
        contentWidth,
        500
      )
    ).toEqual([]);

    // Drag spanning far down into unmounted virtualized rows (e.g. row 20..21, col 2)
    const row20Top = 24 + 20 * layout.rowPitch + 10;
    const col2Left = 50 + 2 * (140 + 20) + 10;
    const offscreenIndices = getIntersectingIndicesInLayout(
      { left: col2Left, top: row20Top, width: 20, height: layout.rowPitch + 10 },
      layout,
      contentWidth,
      500
    );
    expect(offscreenIndices).toEqual([20 * 7 + 2, 21 * 7 + 2]);
  });

  it('clamps intersecting indices to itemCount on a partial final row', () => {
    const contentWidth = 1_200;
    const layout = calculateContactSheetLayout({
      desiredItemSize: 140,
      contentWidth,
      viewportHeight: 500,
      scrollTop: 0,
      resultCount: 9,
    });

    // Cover all columns across rows 0 and 1; row 1 only has indices 7 and 8
    const indices = getIntersectingIndicesInLayout(
      { left: 0, top: 0, width: 1_200, height: 500 },
      layout,
      contentWidth,
      9
    );
    expect(indices).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('resolves selection modes and applies replace, add, and toggle against pre-drag selection', () => {
    expect(resolveMarqueeSelectionMode({ shiftKey: false, ctrlKey: false, metaKey: false })).toBe(
      'replace'
    );
    expect(resolveMarqueeSelectionMode({ shiftKey: true, ctrlKey: false, metaKey: false })).toBe(
      'add'
    );
    expect(resolveMarqueeSelectionMode({ shiftKey: false, ctrlKey: true, metaKey: false })).toBe(
      'toggle'
    );
    expect(resolveMarqueeSelectionMode({ shiftKey: false, ctrlKey: false, metaKey: true })).toBe(
      'toggle'
    );

    expect(applyMarqueeSelection(['a', 'b'], ['b', 'c'], 'replace')).toEqual(['b', 'c']);
    expect(applyMarqueeSelection(['a', 'b'], ['b', 'c'], 'add')).toEqual(['a', 'b', 'c']);
    expect(applyMarqueeSelection(['a', 'b'], ['b', 'c'], 'toggle')).toEqual(['a', 'c']);
  });

  it('calculates signed auto-scroll velocity near top and bottom viewport edges', () => {
    expect(calculateAutoScrollVelocity(250, 100, 500)).toBe(0);
    expect(calculateAutoScrollVelocity(120, 100, 500)).toBeLessThan(0);
    expect(calculateAutoScrollVelocity(80, 100, 500)).toBe(-24);
    expect(calculateAutoScrollVelocity(480, 100, 500)).toBeGreaterThan(0);
    expect(calculateAutoScrollVelocity(540, 100, 500)).toBe(24);
    expect(calculateAutoScrollVelocity(200, 100, 100)).toBe(0);
  });
});
