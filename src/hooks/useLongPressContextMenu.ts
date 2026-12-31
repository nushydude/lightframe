import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import {
  CANCEL_CANVAS_DRAG_EVENT,
  LONG_PRESS_CONTEXT_MENU_SUPPRESS_MS,
  LONG_PRESS_DELAY_MS,
  LONG_PRESS_FEEDBACK_DELAY_MS,
  LONG_PRESS_MOVE_TOLERANCE_PX,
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
  resolveTarget: (event: PointerEvent) => TResolved | null;
  onLongPress: (trigger: LongPressTriggerEvent<TResolved>) => void;
  delayMs?: number;
  feedbackDelayMs?: number;
  moveTolerancePx?: number;
}

interface ActiveHold<TResolved> {
  pointerId: number;
  startX: number;
  startY: number;
  lastX: number;
  lastY: number;
  resolved: TResolved;
}

export function useLongPressContextMenu<TResolved>({
  enabled,
  containerRef,
  resolveTarget,
  onLongPress,
  delayMs = LONG_PRESS_DELAY_MS,
  feedbackDelayMs = LONG_PRESS_FEEDBACK_DELAY_MS,
  moveTolerancePx = LONG_PRESS_MOVE_TOLERANCE_PX,
}: UseLongPressContextMenuOptions<TResolved>) {
  const [holdFeedback, setHoldFeedback] = useState<LongPressFeedbackState | null>(null);
  const resolveTargetRef = useRef(resolveTarget);
  const onLongPressRef = useRef(onLongPress);
  const suppressContextMenuUntilRef = useRef(0);
  const clearClickSuppressionRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    resolveTargetRef.current = resolveTarget;
  }, [resolveTarget]);

  useEffect(() => {
    onLongPressRef.current = onLongPress;
  }, [onLongPress]);

  const shouldSuppressNativeContextMenu = useCallback(() => {
    return Date.now() < suppressContextMenuUntilRef.current;
  }, []);

  const armClickSuppression = useCallback((pointerId: number) => {
    clearClickSuppressionRef.current?.();

    let clickSuppressTimer: number | null = null;
    let suppressClickListener: ((event: MouseEvent) => void) | null = null;

    const cleanup = () => {
      window.removeEventListener('pointerup', handleRelease, true);
      window.removeEventListener('pointercancel', cleanup, true);
      window.removeEventListener('blur', cleanup);
      if (suppressClickListener) {
        window.removeEventListener('click', suppressClickListener, true);
        suppressClickListener = null;
      }
      if (clickSuppressTimer !== null) {
        window.clearTimeout(clickSuppressTimer);
        clickSuppressTimer = null;
      }
      if (clearClickSuppressionRef.current === cleanup) {
        clearClickSuppressionRef.current = null;
      }
    };

    const handleRelease = (event: PointerEvent) => {
      if (event.pointerId !== pointerId) {
        return;
      }
      window.removeEventListener('pointerup', handleRelease, true);
      window.removeEventListener('pointercancel', cleanup, true);
      window.removeEventListener('blur', cleanup);

      suppressClickListener = (clickEvent: MouseEvent) => {
        clickEvent.preventDefault();
        clickEvent.stopPropagation();
        cleanup();
      };
      window.addEventListener('click', suppressClickListener, true);
      clickSuppressTimer = window.setTimeout(cleanup, 0);
    };

    window.addEventListener('pointerup', handleRelease, true);
    window.addEventListener('pointercancel', cleanup, true);
    window.addEventListener('blur', cleanup);
    clearClickSuppressionRef.current = cleanup;
  }, []);

  useEffect(() => {
    if (!enabled) {
      clearClickSuppressionRef.current?.();
      setHoldFeedback(null);
      return;
    }

    const targetNode: Document | HTMLElement = containerRef?.current ?? document;
    let activeHold: ActiveHold<TResolved> | null = null;
    let feedbackTimer: number | null = null;
    let triggerTimer: number | null = null;
    let removeHoldListeners: (() => void) | null = null;

    const clearTimers = () => {
      if (feedbackTimer !== null) {
        window.clearTimeout(feedbackTimer);
        feedbackTimer = null;
      }
      if (triggerTimer !== null) {
        window.clearTimeout(triggerTimer);
        triggerTimer = null;
      }
    };

    const cancelHold = () => {
      activeHold = null;
      clearTimers();
      removeHoldListeners?.();
      removeHoldListeners = null;
      setHoldFeedback(null);
    };

    const attachHoldListeners = () => {
      const handlePointerMove = (event: PointerEvent) => {
        if (!activeHold || event.pointerId !== activeHold.pointerId) {
          return;
        }
        activeHold.lastX = event.clientX;
        activeHold.lastY = event.clientY;
        if (
          hasExceededLongPressTolerance(
            activeHold.startX,
            activeHold.startY,
            event.clientX,
            event.clientY,
            moveTolerancePx
          )
        ) {
          cancelHold();
        }
      };

      const handlePointerEnd = (event: PointerEvent) => {
        if (activeHold && event.pointerId === activeHold.pointerId) {
          cancelHold();
        }
      };

      const handleOtherPointerDown = (event: PointerEvent) => {
        if (activeHold && event.pointerId !== activeHold.pointerId) {
          cancelHold();
        }
      };

      const handleKeyDown = (event: KeyboardEvent) => {
        if (event.key === 'Escape') {
          cancelHold();
        }
      };

      window.addEventListener('pointermove', handlePointerMove);
      window.addEventListener('pointerup', handlePointerEnd);
      window.addEventListener('pointercancel', handlePointerEnd);
      window.addEventListener('pointerdown', handleOtherPointerDown);
      window.addEventListener('scroll', cancelHold, true);
      window.addEventListener('wheel', cancelHold);
      window.addEventListener('blur', cancelHold);
      window.addEventListener('contextmenu', cancelHold);
      window.addEventListener('keydown', handleKeyDown);

      removeHoldListeners = () => {
        window.removeEventListener('pointermove', handlePointerMove);
        window.removeEventListener('pointerup', handlePointerEnd);
        window.removeEventListener('pointercancel', handlePointerEnd);
        window.removeEventListener('pointerdown', handleOtherPointerDown);
        window.removeEventListener('scroll', cancelHold, true);
        window.removeEventListener('wheel', cancelHold);
        window.removeEventListener('blur', cancelHold);
        window.removeEventListener('contextmenu', cancelHold);
        window.removeEventListener('keydown', handleKeyDown);
      };
    };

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
        startX: pointerEvent.clientX,
        startY: pointerEvent.clientY,
        lastX: pointerEvent.clientX,
        lastY: pointerEvent.clientY,
        resolved,
      };
      attachHoldListeners();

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
        suppressContextMenuUntilRef.current = Date.now() + LONG_PRESS_CONTEXT_MENU_SUPPRESS_MS;
        armClickSuppression(triggered.pointerId);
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
      cancelHold();
      clearClickSuppressionRef.current?.();
    };
  }, [armClickSuppression, containerRef, delayMs, enabled, feedbackDelayMs, moveTolerancePx]);

  return { holdFeedback, shouldSuppressNativeContextMenu };
}
