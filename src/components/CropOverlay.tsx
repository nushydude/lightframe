import { useEffect, useMemo, useRef, useState } from 'react';
import {
  clampPixelRect,
  getAspectRatioValue,
  normalizedToPixelRect,
  pixelToNormalizedRect,
  resizeRectWithHandle,
  type NormalizedCropRect,
  type ResizeHandle,
} from '../services/cropMath';
import { useViewerStore } from '../state/viewerStore';

type CropOverlayProps = {
  imageBounds: { left: number; top: number; width: number; height: number };
  cropRect: NormalizedCropRect;
};

type DragState =
  | {
      mode: 'move';
      pointerId: number;
      startX: number;
      startY: number;
      startRect: ReturnType<typeof normalizedToPixelRect>;
    }
  | {
      mode: 'resize';
      pointerId: number;
      handle: ResizeHandle;
      startX: number;
      startY: number;
      startRect: ReturnType<typeof normalizedToPixelRect>;
      aspectRatio: number | null;
    };

const HANDLE_ORDER: ResizeHandle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];

export function CropOverlay({ imageBounds, cropRect }: CropOverlayProps) {
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const dragStateRef = useRef<DragState | null>(null);
  const imageBoundsRef = useRef(imageBounds);
  const [isPointerDragging, setIsPointerDragging] = useState(false);
  const cropAspectRatio = useViewerStore((state) => state.cropAspectRatio);
  const updateCropRect = useViewerStore((state) => state.updateCropRect);

  const pixelRect = useMemo(
    () => normalizedToPixelRect(cropRect, imageBounds.width, imageBounds.height),
    [cropRect, imageBounds.height, imageBounds.width]
  );

  useEffect(() => {
    imageBoundsRef.current = imageBounds;
  }, [imageBounds]);

  useEffect(() => {
    const handlePointerMove = (event: PointerEvent) => {
      const dragState = dragStateRef.current;
      if (!dragState || dragState.pointerId !== event.pointerId) {
        return;
      }

      const bounds = imageBoundsRef.current;
      const deltaX = event.clientX - dragState.startX;
      const deltaY = event.clientY - dragState.startY;

      if (dragState.mode === 'move') {
        const movedRect = clampPixelRect(
          {
            ...dragState.startRect,
            x: dragState.startRect.x + deltaX,
            y: dragState.startRect.y + deltaY,
          },
          bounds.width,
          bounds.height
        );
        updateCropRect(pixelToNormalizedRect(movedRect, bounds.width, bounds.height));
        return;
      }

      const resizedRect = resizeRectWithHandle(
        dragState.startRect,
        dragState.handle,
        deltaX,
        deltaY,
        bounds.width,
        bounds.height,
        dragState.aspectRatio
      );
      updateCropRect(pixelToNormalizedRect(resizedRect, bounds.width, bounds.height));
    };

    const handlePointerEnd = (event: PointerEvent) => {
      if (dragStateRef.current?.pointerId !== event.pointerId) {
        return;
      }
      dragStateRef.current = null;
      setIsPointerDragging(false);
    };

    const handleWindowBlur = () => {
      if (dragStateRef.current === null) {
        return;
      }
      dragStateRef.current = null;
      setIsPointerDragging(false);
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerEnd);
    window.addEventListener('pointercancel', handlePointerEnd);
    window.addEventListener('blur', handleWindowBlur);

    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerEnd);
      window.removeEventListener('pointercancel', handlePointerEnd);
      window.removeEventListener('blur', handleWindowBlur);
      if (dragStateRef.current !== null) {
        dragStateRef.current = null;
        setIsPointerDragging(false);
      }
    };
  }, [updateCropRect]);

  const trySetPointerCapture = (target: HTMLElement, pointerId: number) => {
    try {
      target.setPointerCapture?.(pointerId);
    } catch {
      // Ignore synthetic events or environments without pointer capture support.
    }
  };

  const beginMove = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || dragStateRef.current !== null) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    trySetPointerCapture(event.currentTarget, event.pointerId);
    dragStateRef.current = {
      mode: 'move',
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startRect: pixelRect,
    };
    setIsPointerDragging(true);
  };

  const beginResize = (handle: ResizeHandle, event: React.PointerEvent<HTMLButtonElement>) => {
    if (event.button !== 0 || dragStateRef.current !== null) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    trySetPointerCapture(event.currentTarget, event.pointerId);
    const lockRatio = event.shiftKey
      ? pixelRect.width / Math.max(pixelRect.height, 1)
      : getAspectRatioValue(cropAspectRatio);

    dragStateRef.current = {
      mode: 'resize',
      pointerId: event.pointerId,
      handle,
      startX: event.clientX,
      startY: event.clientY,
      startRect: pixelRect,
      aspectRatio: lockRatio,
    };
    setIsPointerDragging(true);
  };

  const leftPct = cropRect.x * 100;
  const topPct = cropRect.y * 100;
  const widthPct = cropRect.width * 100;
  const heightPct = cropRect.height * 100;
  const rightPct = (cropRect.x + cropRect.width) * 100;
  const bottomPct = (cropRect.y + cropRect.height) * 100;

  return (
    <div
      ref={overlayRef}
      className={`crop-overlay ${isPointerDragging ? 'dragging' : ''}`}
      style={{
        left: imageBounds.left,
        top: imageBounds.top,
        width: imageBounds.width,
        height: imageBounds.height,
      }}
    >
      <div
        className="crop-scrim"
        aria-hidden="true"
        style={{ left: 0, top: 0, right: 0, height: `${topPct}%` }}
      />
      <div
        className="crop-scrim"
        aria-hidden="true"
        style={{ left: 0, top: `${bottomPct}%`, right: 0, bottom: 0 }}
      />
      <div
        className="crop-scrim"
        aria-hidden="true"
        style={{ left: 0, top: `${topPct}%`, width: `${leftPct}%`, height: `${heightPct}%` }}
      />
      <div
        className="crop-scrim"
        aria-hidden="true"
        style={{ left: `${rightPct}%`, top: `${topPct}%`, right: 0, height: `${heightPct}%` }}
      />
      <div
        className="crop-selection"
        style={{
          left: `${leftPct}%`,
          top: `${topPct}%`,
          width: `${widthPct}%`,
          height: `${heightPct}%`,
        }}
        onPointerDown={beginMove}
      >
        <div className="crop-selection-grid" aria-hidden="true" />
        {HANDLE_ORDER.map((handle) => (
          <button
            key={handle}
            type="button"
            className={`crop-handle crop-handle-${handle}`}
            aria-label={`Resize crop ${handle}`}
            onPointerDown={(event) => beginResize(handle, event)}
          />
        ))}
      </div>
    </div>
  );
}
