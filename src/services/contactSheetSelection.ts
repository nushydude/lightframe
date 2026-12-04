import {
  CONTACT_SHEET_COLUMN_GAP,
  CONTACT_SHEET_HORIZONTAL_PADDING,
  CONTACT_SHEET_TOP_PADDING,
  type ContactSheetLayout,
} from './contactSheetLayout';

export interface MarqueePoint {
  x: number;
  y: number;
}

export interface MarqueeRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export type MarqueeSelectionMode = 'replace' | 'add' | 'toggle';

export const MARQUEE_DRAG_THRESHOLD_PX = 5;
const MARQUEE_AUTOSCROLL_EDGE_PX = 48;
const MARQUEE_AUTOSCROLL_MAX_SPEED_PX = 24;

export function toggleSelectionPath(selectedPaths: string[], path: string): string[] {
  return selectedPaths.includes(path)
    ? selectedPaths.filter((value) => value !== path)
    : [...selectedPaths, path];
}

export function selectRangePaths(
  images: { path: string }[],
  anchorIndex: number,
  targetIndex: number,
  selectedPaths: string[]
): string[] {
  if (images.length === 0) {
    return selectedPaths;
  }

  const start = Math.max(0, Math.min(anchorIndex, targetIndex));
  const end = Math.min(images.length - 1, Math.max(anchorIndex, targetIndex));
  const rangePaths = images.slice(start, end + 1).map((image) => image.path);
  return Array.from(new Set([...selectedPaths, ...rangePaths]));
}

export function hasExceededDragThreshold(
  start: MarqueePoint,
  current: MarqueePoint,
  threshold = MARQUEE_DRAG_THRESHOLD_PX
): boolean {
  return Math.hypot(current.x - start.x, current.y - start.y) > threshold;
}

export function clampMarqueePoint(
  point: MarqueePoint,
  maxWidth: number,
  maxHeight: number
): MarqueePoint {
  return {
    x: Math.max(0, Math.min(Math.max(0, maxWidth), point.x)),
    y: Math.max(0, Math.min(Math.max(0, maxHeight), point.y)),
  };
}

export function normalizeMarqueeRect(start: MarqueePoint, end: MarqueePoint): MarqueeRect {
  const left = Math.min(start.x, end.x);
  const top = Math.min(start.y, end.y);
  const right = Math.max(start.x, end.x);
  const bottom = Math.max(start.y, end.y);
  return {
    left,
    top,
    width: right - left,
    height: bottom - top,
  };
}

export function getContactSheetGridOriginX(
  contentWidth: number,
  layout: Pick<ContactSheetLayout, 'columns' | 'itemSize'>
): number {
  const paddingLeft = CONTACT_SHEET_HORIZONTAL_PADDING / 2;
  const innerWidth = Math.max(0, contentWidth - CONTACT_SHEET_HORIZONTAL_PADDING);
  const tracksWidth =
    layout.columns * layout.itemSize + Math.max(0, layout.columns - 1) * CONTACT_SHEET_COLUMN_GAP;
  return paddingLeft + Math.max(0, (innerWidth - tracksWidth) / 2);
}

export function getIntersectingIndicesInLayout(
  rect: MarqueeRect,
  layout: Pick<ContactSheetLayout, 'columns' | 'itemSize' | 'itemHeight' | 'rowPitch'>,
  contentWidth: number,
  itemCount: number
): number[] {
  if (itemCount <= 0 || layout.columns <= 0 || layout.itemSize <= 0 || layout.rowPitch <= 0) {
    return [];
  }

  const rectRight = rect.left + rect.width;
  const rectBottom = rect.top + rect.height;
  const gridOriginX = getContactSheetGridOriginX(contentWidth, layout);
  const columnPitch = layout.itemSize + CONTACT_SHEET_COLUMN_GAP;

  const firstCol = Math.max(
    0,
    Math.ceil((rect.left - gridOriginX - layout.itemSize) / columnPitch)
  );
  const lastCol = Math.min(layout.columns - 1, Math.floor((rectRight - gridOriginX) / columnPitch));
  if (firstCol > lastCol) {
    return [];
  }

  const totalRows = Math.ceil(itemCount / layout.columns);
  const firstRow = Math.max(
    0,
    Math.ceil((rect.top - CONTACT_SHEET_TOP_PADDING - layout.itemHeight) / layout.rowPitch)
  );
  const lastRow = Math.min(
    totalRows - 1,
    Math.floor((rectBottom - CONTACT_SHEET_TOP_PADDING) / layout.rowPitch)
  );
  if (firstRow > lastRow) {
    return [];
  }

  const indices: number[] = [];
  for (let row = firstRow; row <= lastRow; row += 1) {
    const rowStart = row * layout.columns;
    for (let col = firstCol; col <= lastCol; col += 1) {
      const index = rowStart + col;
      if (index < itemCount) {
        indices.push(index);
      }
    }
  }
  return indices;
}

export function resolveMarqueeSelectionMode(modifiers: {
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
}): MarqueeSelectionMode {
  if (modifiers.ctrlKey || modifiers.metaKey) {
    return 'toggle';
  }
  if (modifiers.shiftKey) {
    return 'add';
  }
  return 'replace';
}

export function applyMarqueeSelection(
  basePaths: string[],
  intersectingPaths: string[],
  mode: MarqueeSelectionMode
): string[] {
  if (mode === 'replace') {
    return [...intersectingPaths];
  }

  if (mode === 'add') {
    return Array.from(new Set([...basePaths, ...intersectingPaths]));
  }

  const intersectingSet = new Set(intersectingPaths);
  const baseSet = new Set(basePaths);
  const kept = basePaths.filter((path) => !intersectingSet.has(path));
  const added = intersectingPaths.filter((path) => !baseSet.has(path));
  return [...kept, ...added];
}

export function calculateAutoScrollVelocity(
  clientY: number,
  viewportTop: number,
  viewportBottom: number,
  edgeThreshold = MARQUEE_AUTOSCROLL_EDGE_PX,
  maxSpeed = MARQUEE_AUTOSCROLL_MAX_SPEED_PX
): number {
  if (viewportBottom <= viewportTop || edgeThreshold <= 0 || maxSpeed <= 0) {
    return 0;
  }

  if (clientY < viewportTop + edgeThreshold) {
    const distance = viewportTop + edgeThreshold - clientY;
    const ratio = Math.min(1, Math.max(0, distance / edgeThreshold));
    return ratio > 0 ? -Math.ceil(ratio * maxSpeed) : 0;
  }

  if (clientY > viewportBottom - edgeThreshold) {
    const distance = clientY - (viewportBottom - edgeThreshold);
    const ratio = Math.min(1, Math.max(0, distance / edgeThreshold));
    return ratio > 0 ? Math.ceil(ratio * maxSpeed) : 0;
  }

  return 0;
}
