export const LONG_PRESS_DELAY_MS = 500;
export const LONG_PRESS_FEEDBACK_DELAY_MS = 180;
export const LONG_PRESS_MOVE_TOLERANCE_PX = 10;
export const LONG_PRESS_CONTEXT_MENU_SUPPRESS_MS = 800;
export const LONG_PRESS_CLICK_SUPPRESS_MS = 400;
export const LONG_PRESS_PENDING_RELEASE_TIMEOUT_MS = 10_000;
export const CANCEL_CANVAS_DRAG_EVENT = 'lightframe:cancel-canvas-drag';

export type ContextMenuTrigger = 'contextmenu' | 'long-press' | 'actions-button';

export function getContextMenuPointerType(event: { pointerType?: string }): string | undefined {
  return typeof event.pointerType === 'string' && event.pointerType.length > 0
    ? event.pointerType
    : undefined;
}

export function isLongPressCandidatePointer(event: {
  button: number;
  isPrimary?: boolean;
}): boolean {
  return event.button === 0 && event.isPrimary !== false;
}

export function hasExceededLongPressTolerance(
  startX: number,
  startY: number,
  currentX: number,
  currentY: number,
  tolerancePx = LONG_PRESS_MOVE_TOLERANCE_PX
): boolean {
  return Math.hypot(currentX - startX, currentY - startY) > tolerancePx;
}

export function isCoarsePointerDevice(): boolean {
  return (
    typeof window !== 'undefined' &&
    typeof window.matchMedia === 'function' &&
    window.matchMedia('(pointer: coarse)').matches
  );
}

export function shouldUseTouchMenuPresentation(
  trigger: ContextMenuTrigger,
  pointerType?: string
): boolean {
  return (
    trigger === 'long-press' ||
    trigger === 'actions-button' ||
    pointerType === 'touch' ||
    pointerType === 'pen' ||
    isCoarsePointerDevice()
  );
}

export function extractFileNameFromPath(path: string | null): string {
  return path ? path.replace(/\\/g, '/').split('/').pop() || '' : '';
}
