import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import { CANCEL_CANVAS_DRAG_EVENT } from '../services/longPress';
import { useViewerStore } from '../state/viewerStore';
import { useSettingsStore } from '../state/settingsStore';

type UseZoomPanOptions = {
  onWheelNext?: () => void;
  onWheelPrev?: () => void;
};

const INTERACTIVE_DRAG_TARGET_SELECTOR = [
  'input',
  'button',
  'select',
  'textarea',
  '[role="slider"]',
  '.look-preview-card',
  '.viewer-analysis-hud',
  '.analysis-hud-card',
  '.analysis-hud-stack',
].join(', ');

function isInteractiveDragTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(INTERACTIVE_DRAG_TARGET_SELECTOR));
}

/** Hook for zoom and pan functionality */
export function useZoomPan(
  containerRef: React.RefObject<HTMLDivElement | null>,
  options: UseZoomPanOptions = {}
) {
  const { onWheelNext, onWheelPrev } = options;
  const zoomMode = useViewerStore((state) => state.zoomMode);
  const zoomLevel = useViewerStore((state) => state.zoomLevel);
  const panX = useViewerStore((state) => state.panX);
  const panY = useViewerStore((state) => state.panY);
  const setZoomMode = useViewerStore((state) => state.setZoomMode);
  const setZoomLevel = useViewerStore((state) => state.setZoomLevel);
  const setPan = useViewerStore((state) => state.setPan);
  const resetZoom = useViewerStore((state) => state.resetZoom);
  const zoomIn = useViewerStore((state) => state.zoomIn);
  const zoomOut = useViewerStore((state) => state.zoomOut);

  const mouseWheelBehavior = useSettingsStore((state) => state.settings.mouseWheelBehavior);
  const [isDragging, setIsDragging] = useState(false);
  const dragStartRef = useRef({ x: 0, y: 0 });
  const panStartRef = useRef({ x: 0, y: 0 });
  const lastWheelNavigationAtRef = useRef(0);
  const lastHandledNativeWheelRef = useRef<Event | null>(null);
  const wheelNavigationThrottleMs = 220;

  const processWheelEvent = useCallback(
    (e: WheelEvent | ReactWheelEvent<HTMLDivElement>) => {
      if (mouseWheelBehavior === 'zoom') {
        const currentZoomLevel = useViewerStore.getState().zoomLevel;
        const delta = e.deltaY > 0 ? 0.9 : 1.1;
        const newLevel = Math.max(0.1, Math.min(20, currentZoomLevel * delta));
        setZoomLevel(newLevel);
        return;
      }

      if (Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.deltaY === 0) {
        return;
      }

      const now = Date.now();
      if (now - lastWheelNavigationAtRef.current < wheelNavigationThrottleMs) {
        return;
      }
      lastWheelNavigationAtRef.current = now;

      if (e.deltaY > 0) {
        onWheelNext?.();
      } else if (e.deltaY < 0) {
        onWheelPrev?.();
      }
    },
    [mouseWheelBehavior, setZoomLevel, onWheelNext, onWheelPrev]
  );

  const processWheelEventRef = useRef(processWheelEvent);
  processWheelEventRef.current = processWheelEvent;

  // Attach a non-passive native wheel listener on containerRef so preventDefault()
  // works without React passive-listener errors and without re-attaching on every zoom tick.
  useEffect(() => {
    const container = containerRef.current;
    if (!container) {
      return;
    }

    const onNativeWheel = (event: WheelEvent) => {
      if (event.cancelable) {
        event.preventDefault();
      }
      lastHandledNativeWheelRef.current = event;
      processWheelEventRef.current(event);
    };

    container.addEventListener('wheel', onNativeWheel, { passive: false });
    return () => {
      container.removeEventListener('wheel', onNativeWheel);
    };
  }, [containerRef]);

  /** Handle mouse wheel for zoom or navigation */
  const handleWheel = useCallback(
    (e: WheelEvent | ReactWheelEvent<HTMLDivElement>) => {
      const isSynthetic = 'nativeEvent' in e;
      const nativeEvent = isSynthetic ? e.nativeEvent : e;
      if (nativeEvent === lastHandledNativeWheelRef.current) {
        return;
      }
      if (!isSynthetic && e.cancelable) {
        e.preventDefault();
      }
      processWheelEvent(e);
    },
    [processWheelEvent]
  );

  /** Start panning */
  const handleMouseDown = useCallback(
    (e: React.MouseEvent) => {
      if (e.button !== 0 || isInteractiveDragTarget(e.target)) {
        return;
      }
      if (zoomMode === 'custom' || zoomMode === 'actual' || zoomLevel > 1) {
        setIsDragging(true);
        dragStartRef.current = { x: e.clientX, y: e.clientY };
        panStartRef.current = { x: panX, y: panY };
        e.preventDefault();
      }
    },
    [zoomMode, zoomLevel, panX, panY]
  );

  useEffect(() => {
    const cancelDrag = () => setIsDragging(false);
    window.addEventListener(CANCEL_CANVAS_DRAG_EVENT, cancelDrag);
    window.addEventListener('blur', cancelDrag);
    window.addEventListener('mouseup', cancelDrag);
    window.addEventListener('pointerup', cancelDrag);
    window.addEventListener('pointercancel', cancelDrag);
    return () => {
      window.removeEventListener(CANCEL_CANVAS_DRAG_EVENT, cancelDrag);
      window.removeEventListener('blur', cancelDrag);
      window.removeEventListener('mouseup', cancelDrag);
      window.removeEventListener('pointerup', cancelDrag);
      window.removeEventListener('pointercancel', cancelDrag);
    };
  }, []);

  /** Continue panning */
  const handleMouseMove = useCallback(
    (e: React.MouseEvent) => {
      if (isDragging) {
        const dx = e.clientX - dragStartRef.current.x;
        const dy = e.clientY - dragStartRef.current.y;
        setPan(panStartRef.current.x + dx, panStartRef.current.y + dy);
      }
    },
    [isDragging, setPan]
  );

  /** Stop panning */
  const handleMouseUp = useCallback(() => {
    setIsDragging(false);
  }, []);

  return {
    zoomMode,
    zoomLevel,
    panX,
    panY,
    isDragging,
    handleMouseDown,
    handleMouseMove,
    handleMouseUp,
    handleWheel,
    setZoomMode,
    setZoomLevel,
    resetZoom,
    zoomIn,
    zoomOut,
  };
}
