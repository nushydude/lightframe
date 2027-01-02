import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import {
  CANCEL_CANVAS_DRAG_EVENT,
  LONG_PRESS_CLICK_SUPPRESS_MS,
  LONG_PRESS_CONTEXT_MENU_SUPPRESS_MS,
  LONG_PRESS_DELAY_MS,
  LONG_PRESS_FEEDBACK_DELAY_MS,
  LONG_PRESS_MOVE_TOLERANCE_PX,
  LONG_PRESS_PENDING_RELEASE_TIMEOUT_MS,
  hasExceededLongPressTolerance,
  isLongPressCandidatePointer,
} from '../services/longPress';

export interface LongPressFeedbackState {
  x: number;
  y: number;
}

export interface LongPressTriggerEvent<TResolved> {
  x: number;
  y: number;
  resolved: TResolved;
}

export interface UseLongPressContextMenuOptions<TResolved> {
  enabled: boolean;
  containerRef?: RefObject<HTMLElement | null>;
  resetKey?: string | number | null;
  resolveTarget: (event: PointerEvent) => TResolved | null;
  onLongPress: (trigger: LongPressTriggerEvent<TResolved>) => void;
  delayMs?: number;
  feedbackDelayMs?: number;
  moveTolerancePx?: number;
}

interface ActiveHold<TResolved> {
  pointerId: number;
  hadButtonsPressed: boolean;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  resolved: TResolved;
}

interface PostTriggerGuard {
  activate: (pointerId: number) => void;
  shouldSuppressNativeContextMenu: () => boolean;
  reset: () => void;
}

function clearTimerHandle(timer: number | null): null {
  if (timer !== null) {
    window.clearTimeout(timer);
  }
  return null;
}

function createPostTriggerGuard(): PostTriggerGuard {
  let pendingReleasePointerId: number | null = null;
  let suppressContextMenuUntil = 0;
  let clickSuppressActive = false;
  let pendingReleaseTimer: number | null = null;
  let clickSuppressTimer: number | null = null;
  let contextSuppressTimer: number | null = null;
  let detachListeners: (() => void) | null = null;

  const isContextMenuSuppressed = () =>
    pendingReleasePointerId !== null || Date.now() < suppressContextMenuUntil;

  const detachIfInactive = () => {
    if (!isContextMenuSuppressed() && !clickSuppressActive) {
      detachListeners?.();
      detachListeners = null;
    }
  };

  const disarmClickSuppression = () => {
    clickSuppressActive = false;
    clickSuppressTimer = clearTimerHandle(clickSuppressTimer);
  };

  const clearPendingRelease = () => {
    pendingReleasePointerId = null;
    pendingReleaseTimer = clearTimerHandle(pendingReleaseTimer);
  };

  const reset = () => {
    clearPendingRelease();
    disarmClickSuppression();
    suppressContextMenuUntil = 0;
    contextSuppressTimer = clearTimerHandle(contextSuppressTimer);
    detachListeners?.();
    detachListeners = null;
  };

  const scheduleContextSuppressExpiry = () => {
    contextSuppressTimer = clearTimerHandle(contextSuppressTimer);
    contextSuppressTimer = window.setTimeout(() => {
      contextSuppressTimer = null;
      detachIfInactive();
    }, LONG_PRESS_CONTEXT_MENU_SUPPRESS_MS);
  };

  const attachListeners = () => {
    const handlePointerDown = (event: PointerEvent) => {
      if (event.button === 2 && isContextMenuSuppressed()) {
        event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (isLongPressCandidatePointer(event)) {
        clearPendingRelease();
        disarmClickSuppression();
        detachIfInactive();
      }
    };

    const handlePointerRelease = (event: PointerEvent) => {
      if (pendingReleasePointerId === null || event.pointerId !== pendingReleasePointerId) {
        return;
      }
      clearPendingRelease();
      suppressContextMenuUntil = Date.now() + LONG_PRESS_CONTEXT_MENU_SUPPRESS_MS;
      clickSuppressActive = true;
      clickSuppressTimer = clearTimerHandle(clickSuppressTimer);
      clickSuppressTimer = window.setTimeout(() => {
        disarmClickSuppression();
        detachIfInactive();
      }, LONG_PRESS_CLICK_SUPPRESS_MS);
      scheduleContextSuppressExpiry();
    };

    const handleContextMenu = (event: MouseEvent) => {
      if (isContextMenuSuppressed()) {
        event.preventDefault();
        event.stopPropagation();
      }
    };

    const handleClick = (event: MouseEvent) => {
      if (!clickSuppressActive) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      disarmClickSuppression();
      detachIfInactive();
    };

    window.addEventListener('pointerdown', handlePointerDown, true);
    window.addEventListener('pointerup', handlePointerRelease, true);
    window.addEventListener('pointercancel', handlePointerRelease, true);
    window.addEventListener('contextmenu', handleContextMenu, true);
    window.addEventListener('click', handleClick, true);
    window.addEventListener('blur', reset);

    return () => {
      window.removeEventListener('pointerdown', handlePointerDown, true);
      window.removeEventListener('pointerup', handlePointerRelease, true);
      window.removeEventListener('pointercancel', handlePointerRelease, true);
      window.removeEventListener('contextmenu', handleContextMenu, true);
      window.removeEventListener('click', handleClick, true);
      window.removeEventListener('blur', reset);
    };
  };

  const activate = (pointerId: number) => {
    reset();
    pendingReleasePointerId = pointerId;
    suppressContextMenuUntil = Date.now() + LONG_PRESS_CONTEXT_MENU_SUPPRESS_MS;
    pendingReleaseTimer = window.setTimeout(() => {
      clearPendingRelease();
      detachIfInactive();
    }, LONG_PRESS_PENDING_RELEASE_TIMEOUT_MS);
    scheduleContextSuppressExpiry();
    detachListeners = attachListeners();
  };

  return {
    activate,
    shouldSuppressNativeContextMenu: isContextMenuSuppressed,
    reset,
  };
}

function attachActiveHoldListeners<TResolved>(
  getActiveHold: () => ActiveHold<TResolved> | null,
  moveTolerancePx: number,
  cancelHold: () => void
): () => void {
  const handlePointerMove = (event: PointerEvent) => {
    const hold = getActiveHold();
    if (!hold || event.pointerId !== hold.pointerId) {
      return;
    }
    if (hold.hadButtonsPressed && event.buttons === 0) {
      cancelHold();
      return;
    }
    hold.lastX = event.clientX;
    hold.lastY = event.clientY;
    if (
      hasExceededLongPressTolerance(
        hold.startX,
        hold.startY,
        event.clientX,
        event.clientY,
        moveTolerancePx
      )
    ) {
      cancelHold();
    }
  };

  const handlePointerEnd = (event: PointerEvent) => {
    const hold = getActiveHold();
    if (hold && event.pointerId === hold.pointerId) {
      cancelHold();
    }
  };

  const handleOtherPointerDown = (event: PointerEvent) => {
    const hold = getActiveHold();
    if (hold && event.pointerId !== hold.pointerId) {
      cancelHold();
    }
  };

  const handleKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      cancelHold();
    }
  };

  window.addEventListener('pointermove', handlePointerMove, true);
  window.addEventListener('pointerup', handlePointerEnd, true);
  window.addEventListener('pointercancel', handlePointerEnd, true);
  window.addEventListener('pointerdown', handleOtherPointerDown, true);
  window.addEventListener('dblclick', cancelHold, true);
  window.addEventListener('scroll', cancelHold, true);
  window.addEventListener('wheel', cancelHold, true);
  window.addEventListener('contextmenu', cancelHold, true);
  window.addEventListener('keydown', handleKeyDown, true);
  window.addEventListener('blur', cancelHold);

  return () => {
    window.removeEventListener('pointermove', handlePointerMove, true);
    window.removeEventListener('pointerup', handlePointerEnd, true);
    window.removeEventListener('pointercancel', handlePointerEnd, true);
    window.removeEventListener('pointerdown', handleOtherPointerDown, true);
    window.removeEventListener('dblclick', cancelHold, true);
    window.removeEventListener('scroll', cancelHold, true);
    window.removeEventListener('wheel', cancelHold, true);
    window.removeEventListener('contextmenu', cancelHold, true);
    window.removeEventListener('keydown', handleKeyDown, true);
    window.removeEventListener('blur', cancelHold);
  };
}

export function useLongPressContextMenu<TResolved>({
  enabled,
  containerRef,
  resetKey,
  resolveTarget,
  onLongPress,
  delayMs = LONG_PRESS_DELAY_MS,
  feedbackDelayMs = LONG_PRESS_FEEDBACK_DELAY_MS,
  moveTolerancePx = LONG_PRESS_MOVE_TOLERANCE_PX,
}: UseLongPressContextMenuOptions<TResolved>) {
  const [holdFeedback, setHoldFeedback] = useState<LongPressFeedbackState | null>(null);
  const resolveTargetRef = useRef(resolveTarget);
  const onLongPressRef = useRef(onLongPress);
  const cancelActiveHoldRef = useRef<(() => void) | null>(null);
  const postTriggerGuardRef = useRef<PostTriggerGuard | null>(null);
  if (postTriggerGuardRef.current === null) {
    postTriggerGuardRef.current = createPostTriggerGuard();
  }

  useEffect(() => {
    resolveTargetRef.current = resolveTarget;
  }, [resolveTarget]);

  useEffect(() => {
    onLongPressRef.current = onLongPress;
  }, [onLongPress]);

  useEffect(() => {
    cancelActiveHoldRef.current?.();
  }, [resetKey]);

  const shouldSuppressNativeContextMenu = useCallback(() => {
    return postTriggerGuardRef.current?.shouldSuppressNativeContextMenu() ?? false;
  }, []);

  useEffect(() => {
    const postTriggerGuard = postTriggerGuardRef.current;
    if (!enabled) {
      postTriggerGuard?.reset();
      setHoldFeedback(null);
      return;
    }

    const targetNode: Document | HTMLElement = containerRef?.current ?? document;
    let activeHold: ActiveHold<TResolved> | null = null;
    let feedbackTimer: number | null = null;
    let triggerTimer: number | null = null;
    let removeHoldListeners: (() => void) | null = null;

    const cancelHold = () => {
      activeHold = null;
      feedbackTimer = clearTimerHandle(feedbackTimer);
      triggerTimer = clearTimerHandle(triggerTimer);
      removeHoldListeners?.();
      removeHoldListeners = null;
      setHoldFeedback(null);
    };

    cancelActiveHoldRef.current = cancelHold;

    const handlePointerDown = (event: Event) => {
      const pointerEvent = event as PointerEvent;
      if (!isLongPressCandidatePointer(pointerEvent)) {
        cancelHold();
        return;
      }

      if (activeHold && activeHold.pointerId !== pointerEvent.pointerId) {
        cancelHold();
        return;
      }

      const resolved = resolveTargetRef.current(pointerEvent);
      if (resolved === null) {
        return;
      }

      cancelHold();
      activeHold = {
        pointerId: pointerEvent.pointerId,
        hadButtonsPressed: pointerEvent.buttons > 0,
        startX: pointerEvent.clientX,
        startY: pointerEvent.clientY,
        lastX: pointerEvent.clientX,
        lastY: pointerEvent.clientY,
        resolved,
      };
      removeHoldListeners = attachActiveHoldListeners(
        () => activeHold,
        moveTolerancePx,
        cancelHold
      );

      feedbackTimer = window.setTimeout(() => {
        if (activeHold) {
          setHoldFeedback({ x: activeHold.lastX, y: activeHold.lastY });
        }
      }, feedbackDelayMs);

      triggerTimer = window.setTimeout(() => {
        if (!activeHold) {
          return;
        }
        const triggered = activeHold;
        cancelHold();
        postTriggerGuard?.activate(triggered.pointerId);
        window.dispatchEvent(new CustomEvent(CANCEL_CANVAS_DRAG_EVENT));
        onLongPressRef.current({
          x: triggered.lastX,
          y: triggered.lastY,
          resolved: triggered.resolved,
        });
      }, delayMs);
    };

    targetNode.addEventListener('pointerdown', handlePointerDown);
    return () => {
      targetNode.removeEventListener('pointerdown', handlePointerDown);
      if (cancelActiveHoldRef.current === cancelHold) {
        cancelActiveHoldRef.current = null;
      }
      cancelHold();
      postTriggerGuard?.reset();
    };
  }, [containerRef, delayMs, enabled, feedbackDelayMs, moveTolerancePx]);

  return { holdFeedback, shouldSuppressNativeContextMenu };
}
