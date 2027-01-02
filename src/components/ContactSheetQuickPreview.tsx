import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from 'react';
import { getPreviewAsset, requestFullAsset } from '../services/imageAssetCache';
import { getSharedImageMetadata } from '../services/imageMetadataCache';
import { getCachedThumbnail } from '../services/thumbnailCache';
import type { ContactSheetSearchResult } from '../services/contactSheetSearch';
import { useViewerStore } from '../state/viewerStore';
import type { ImageFile } from '../types/image';
import { useModalFocusTrap } from '../hooks/useModalFocusTrap';
import { canRequestFullResolutionSafely } from './imagePreviewStrategy';
import { ToolbarIcon } from './ToolbarIcon';

const RAPID_PROMOTE_WINDOW_MS = 280;
const BACKDROP_CLOSE_SUPPRESS_MS = 200;
const MIN_ZOOM = 1;
const MAX_ZOOM = 8;
const TOGGLED_ZOOM = 2;

export interface ContactSheetQuickPreviewProps {
  result: ContactSheetSearchResult;
  resultIndex: number;
  totalResults: number;
  isFavorite: boolean;
  isMarked: boolean;
  openedFromTileAt?: number | null;
  onClose: () => void;
  onOpenInViewer: (result: ContactSheetSearchResult) => void;
  onStep: (direction: -1 | 1) => void;
  onToggleFavorite: (path: string) => void | Promise<void>;
  onToggleMark: (path: string) => void;
  onCopyImage: (path: string) => void | Promise<void>;
  onCopyPath: (path: string) => void | Promise<void>;
}

function clampZoom(value: number): number {
  return Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, value));
}

function isEditableKeyboardTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) {
    return false;
  }
  return (
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT' ||
    target.isContentEditable
  );
}

function shouldIgnoreQuickPreviewKeyEvent(event: KeyboardEvent): boolean {
  const { showSettings, showCommandPalette } = useViewerStore.getState();
  return showSettings || showCommandPalette || isEditableKeyboardTarget(event.target);
}

function useQuickPreviewImageSource(
  image: ImageFile,
  zoom: number
): { src: string | null; hasError: boolean; onImageError: () => void } {
  const thumbnailUrl =
    getCachedThumbnail({
      path: image.path,
      sizeBytes: image.size_bytes,
      modifiedAt: image.modified_at,
    }) ?? null;

  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [fullUrl, setFullUrl] = useState<string | null>(null);
  const [fullLoadFailed, setFullLoadFailed] = useState(false);
  const [previewRequestFailed, setPreviewRequestFailed] = useState(false);
  const [displayFailed, setDisplayFailed] = useState(false);

  useEffect(() => {
    setPreviewUrl(null);
    setFullUrl(null);
    setFullLoadFailed(false);
    setPreviewRequestFailed(false);
    setDisplayFailed(false);
  }, [image.path]);

  useEffect(() => {
    let cancelled = false;
    const controller = new AbortController();

    void getPreviewAsset(image.path, undefined, { signal: controller.signal })
      .then((url) => {
        if (!cancelled) {
          setPreviewUrl(url);
          setPreviewRequestFailed(false);
          setDisplayFailed(false);
        }
      })
      .catch(() => {
        if (!cancelled && !controller.signal.aborted) {
          setPreviewRequestFailed(true);
        }
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [image.path]);

  useEffect(() => {
    if (zoom <= 1 || fullUrl || fullLoadFailed) {
      return undefined;
    }

    let cancelled = false;
    const controller = new AbortController();

    void (async () => {
      try {
        const metadata = await getSharedImageMetadata(image.path);
        if (cancelled || controller.signal.aborted || !canRequestFullResolutionSafely(metadata)) {
          return;
        }

        const url = await requestFullAsset(image.path, {
          signal: controller.signal,
          width: metadata?.width,
          height: metadata?.height,
        });
        if (!cancelled) {
          setFullUrl(url);
        }
      } catch {
        // Guarded fail-closed fallback stays on the bounded preview image.
      }
    })();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [fullLoadFailed, fullUrl, image.path, zoom]);

  const onImageError = useCallback(() => {
    if (fullUrl) {
      setFullLoadFailed(true);
      setFullUrl(null);
      return;
    }
    setDisplayFailed(true);
  }, [fullUrl]);

  const src = displayFailed ? null : (fullUrl ?? previewUrl ?? thumbnailUrl);
  const hasError = displayFailed || (!src && previewRequestFailed);
  return { src, hasError, onImageError };
}

function useQuickPreviewKeyboard({
  result,
  onClose,
  onOpenInViewer,
  onStep,
  onToggleFavorite,
  onToggleMark,
  resetZoom,
  toggleZoom,
}: {
  result: ContactSheetSearchResult;
  onClose: () => void;
  onOpenInViewer: (result: ContactSheetSearchResult) => void;
  onStep: (direction: -1 | 1) => void;
  onToggleFavorite: (path: string) => void | Promise<void>;
  onToggleMark: (path: string) => void;
  resetZoom: () => void;
  toggleZoom: () => void;
}) {
  useEffect(() => {
    const imagePath = result.image.path;
    const keyActions: Record<string, () => void> = {
      ArrowLeft: () => onStep(-1),
      ArrowRight: () => onStep(1),
      Enter: () => onOpenInViewer(result),
      f: () => void onToggleFavorite(imagePath),
      F: () => void onToggleFavorite(imagePath),
      m: () => onToggleMark(imagePath),
      M: () => onToggleMark(imagePath),
      '0': resetZoom,
      '1': toggleZoom,
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (shouldIgnoreQuickPreviewKeyEvent(event)) {
        return;
      }

      if (event.key === 'Escape') {
        if (document.querySelector('.contact-sheet-context-menu')) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        onClose();
        return;
      }

      if (event.altKey || event.ctrlKey || event.metaKey) {
        return;
      }

      const action = keyActions[event.key];
      if (!action) {
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      action();
    };

    window.addEventListener('keydown', handleKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', handleKeyDown, { capture: true });
  }, [
    onClose,
    onOpenInViewer,
    onStep,
    onToggleFavorite,
    onToggleMark,
    resetZoom,
    result,
    toggleZoom,
  ]);
}

function useQuickPreviewPanZoom(imagePath: string) {
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);

  const dragStartRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    originPanX: number;
    originPanY: number;
    moved: boolean;
  } | null>(null);
  const suppressBackdropCloseUntilRef = useRef(0);

  const resetZoom = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  const toggleZoom = useCallback(() => {
    setZoom((current) => {
      if (current > 1) {
        setPan({ x: 0, y: 0 });
        return 1;
      }
      return TOGGLED_ZOOM;
    });
  }, []);

  useEffect(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setIsDragging(false);
    dragStartRef.current = null;
  }, [imagePath]);

  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    event.preventDefault();
    event.stopPropagation();
    const factor = event.deltaY < 0 ? 1.15 : 1 / 1.15;
    setZoom((current) => {
      const next = clampZoom(current * factor);
      if (next <= 1) {
        setPan({ x: 0, y: 0 });
      }
      return next;
    });
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLImageElement>) => {
    if (zoom <= 1 || event.button !== 0) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    dragStartRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      originPanX: pan.x,
      originPanY: pan.y,
      moved: false,
    };
    setIsDragging(true);
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLImageElement>) => {
    const drag = dragStartRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (Math.abs(dx) > 2 || Math.abs(dy) > 2) {
      drag.moved = true;
    }
    setPan({ x: drag.originPanX + dx, y: drag.originPanY + dy });
  };

  const endPointerDrag = (event: ReactPointerEvent<HTMLImageElement>) => {
    const drag = dragStartRef.current;
    if (!drag || drag.pointerId !== event.pointerId) {
      return;
    }
    if (drag.moved) {
      suppressBackdropCloseUntilRef.current = Date.now() + BACKDROP_CLOSE_SUPPRESS_MS;
    }
    dragStartRef.current = null;
    setIsDragging(false);
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    }
  };

  return {
    zoom,
    pan,
    isDragging,
    suppressBackdropCloseUntilRef,
    resetZoom,
    toggleZoom,
    handleWheel,
    handlePointerDown,
    handlePointerMove,
    endPointerDrag,
  };
}

function QuickPreviewToggleButton({
  active,
  ariaLabel,
  title,
  icon,
  label,
  onClick,
}: {
  active: boolean;
  ariaLabel: string;
  title: string;
  icon: Parameters<typeof ToolbarIcon>[0]['name'];
  label: string;
  onClick: () => void;
}) {
  const className = active
    ? 'top-bar-menu-item contact-sheet-quick-preview-btn active'
    : 'top-bar-menu-item contact-sheet-quick-preview-btn';
  return (
    <button
      type="button"
      className={className}
      onClick={onClick}
      aria-label={ariaLabel}
      aria-pressed={active}
      title={title}
    >
      <ToolbarIcon name={icon} />
      <span>{label}</span>
    </button>
  );
}

function QuickPreviewToolbar({
  fileName,
  resultIndex,
  totalResults,
  zoomPercent,
  isFavorite,
  isMarked,
  onResetZoom,
  onOpenInViewer,
  onToggleFavorite,
  onToggleMark,
  onCopyImage,
  onCopyPath,
  onClose,
}: {
  fileName: string;
  resultIndex: number;
  totalResults: number;
  zoomPercent: number;
  isFavorite: boolean;
  isMarked: boolean;
  onResetZoom: () => void;
  onOpenInViewer: () => void;
  onToggleFavorite: () => void;
  onToggleMark: () => void;
  onCopyImage: () => void;
  onCopyPath: () => void;
  onClose: () => void;
}) {
  const favoriteAria = isFavorite ? 'Remove favorite' : 'Mark as favorite';
  const markAria = isMarked ? 'Unmark image' : 'Mark image';
  const markText = isMarked ? 'Marked' : 'Mark';
  const positionLabel =
    resultIndex < 0
      ? totalResults > 0
        ? `Filtered · ${totalResults}`
        : '0 / 0'
      : `${resultIndex + 1} / ${totalResults}`;

  return (
    <div className="contact-sheet-quick-preview-bar" onClick={(event) => event.stopPropagation()}>
      <div className="contact-sheet-quick-preview-meta">
        <span className="contact-sheet-quick-preview-filename" title={fileName}>
          {fileName}
        </span>
        <span className="contact-sheet-quick-preview-position">{positionLabel}</span>
      </div>

      <div className="contact-sheet-quick-preview-actions">
        <button
          type="button"
          className="top-bar-menu-item contact-sheet-quick-preview-btn"
          onClick={onResetZoom}
          aria-label="Reset zoom"
          title="Reset zoom (0)"
        >
          {zoomPercent}%
        </button>
        <button
          type="button"
          className="top-bar-menu-item contact-sheet-quick-preview-btn contact-sheet-quick-preview-btn--primary"
          onClick={onOpenInViewer}
          aria-label="Open in Viewer"
          title="Open in Viewer (Enter)"
        >
          Open in Viewer
        </button>
        <QuickPreviewToggleButton
          active={isFavorite}
          ariaLabel={favoriteAria}
          title={`${favoriteAria} (F)`}
          icon="favorite"
          label="Favorite"
          onClick={onToggleFavorite}
        />
        <QuickPreviewToggleButton
          active={isMarked}
          ariaLabel={markAria}
          title={`${markAria} (M)`}
          icon="pin"
          label={markText}
          onClick={onToggleMark}
        />
        <button
          type="button"
          className="top-bar-menu-item contact-sheet-quick-preview-btn"
          onClick={onCopyImage}
          aria-label="Copy Image"
          title="Copy Image"
        >
          <ToolbarIcon name="copy" />
          <span>Copy Image</span>
        </button>
        <button
          type="button"
          className="top-bar-menu-item contact-sheet-quick-preview-btn"
          onClick={onCopyPath}
          aria-label="Copy Path"
          title="Copy Path"
        >
          <span>Copy Path</span>
        </button>
        <button
          type="button"
          className="top-bar-menu-item contact-sheet-quick-preview-close"
          onClick={onClose}
          aria-label="Close quick preview"
          title="Close (Esc)"
        >
          ×
        </button>
      </div>
    </div>
  );
}

function QuickPreviewNavButton({
  direction,
  onStep,
}: {
  direction: -1 | 1;
  onStep: (direction: -1 | 1) => void;
}) {
  const isPrev = direction === -1;
  return (
    <button
      type="button"
      className={`contact-sheet-quick-preview-nav ${isPrev ? 'contact-sheet-quick-preview-nav--prev' : 'contact-sheet-quick-preview-nav--next'}`}
      aria-label={isPrev ? 'Previous image' : 'Next image'}
      onClick={(event) => {
        event.stopPropagation();
        onStep(direction);
      }}
    >
      <ToolbarIcon name={isPrev ? 'previous' : 'next'} />
    </button>
  );
}

function getQuickPreviewImageClassName(zoom: number, isDragging: boolean): string {
  const classes = ['contact-sheet-quick-preview-image'];
  if (zoom > 1) classes.push('is-zoomed');
  if (isDragging) classes.push('is-dragging');
  return classes.join(' ');
}

function QuickPreviewStage({
  fileName,
  displaySrc,
  hasError,
  onImageError,
  panZoom,
  canStepPrev,
  canStepNext,
  onStep,
  onStageClick,
  onImageClick,
  onImageDoubleClick,
}: {
  fileName: string;
  displaySrc: string | null;
  hasError: boolean;
  onImageError: () => void;
  panZoom: ReturnType<typeof useQuickPreviewPanZoom>;
  canStepPrev: boolean;
  canStepNext: boolean;
  onStep: (direction: -1 | 1) => void;
  onStageClick: (event: ReactMouseEvent<HTMLDivElement>) => void;
  onImageClick: (event: ReactMouseEvent<HTMLImageElement>) => void;
  onImageDoubleClick: (event: ReactMouseEvent<HTMLImageElement>) => void;
}) {
  const imageClassName = getQuickPreviewImageClassName(panZoom.zoom, panZoom.isDragging);
  const transform = `translate3d(${panZoom.pan.x}px, ${panZoom.pan.y}px, 0) scale(${panZoom.zoom})`;

  return (
    <div
      className="contact-sheet-quick-preview-stage"
      data-testid="quick-preview-stage"
      onClick={onStageClick}
      onWheel={panZoom.handleWheel}
    >
      {canStepPrev && <QuickPreviewNavButton direction={-1} onStep={onStep} />}

      {displaySrc ? (
        <img
          src={displaySrc}
          alt={fileName}
          crossOrigin="anonymous"
          decoding="async"
          draggable={false}
          className={imageClassName}
          style={{ transform }}
          onError={onImageError}
          onClick={onImageClick}
          onDoubleClick={onImageDoubleClick}
          onPointerDown={panZoom.handlePointerDown}
          onPointerMove={panZoom.handlePointerMove}
          onPointerUp={panZoom.endPointerDrag}
          onPointerCancel={panZoom.endPointerDrag}
        />
      ) : hasError ? (
        <div className="contact-sheet-quick-preview-placeholder" role="alert">
          Unable to load preview
        </div>
      ) : (
        <div className="contact-sheet-quick-preview-placeholder" aria-busy="true">
          Loading preview…
        </div>
      )}

      {canStepNext && <QuickPreviewNavButton direction={1} onStep={onStep} />}
    </div>
  );
}

export function ContactSheetQuickPreview({
  result,
  resultIndex,
  totalResults,
  isFavorite,
  isMarked,
  openedFromTileAt = null,
  onClose,
  onOpenInViewer,
  onStep,
  onToggleFavorite,
  onToggleMark,
  onCopyImage,
  onCopyPath,
}: ContactSheetQuickPreviewProps) {
  const { image } = result;
  const dialogRef = useRef<HTMLDivElement>(null);
  const panZoom = useQuickPreviewPanZoom(image.path);
  const {
    src: displaySrc,
    hasError,
    onImageError,
  } = useQuickPreviewImageSource(image, panZoom.zoom);

  useModalFocusTrap({
    isOpen: true,
    containerRef: dialogRef,
    onClose,
    closeOnEscape: false,
    restoreFocus: false,
  });

  useQuickPreviewKeyboard({
    result,
    onClose,
    onOpenInViewer,
    onStep,
    onToggleFavorite,
    onToggleMark,
    resetZoom: panZoom.resetZoom,
    toggleZoom: panZoom.toggleZoom,
  });

  const isWithinRapidPromoteWindow = () =>
    openedFromTileAt !== null && Date.now() - openedFromTileAt <= RAPID_PROMOTE_WINDOW_MS;

  const handleStageClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    event.stopPropagation();
    if (isWithinRapidPromoteWindow()) {
      onOpenInViewer(result);
      return;
    }
    if (Date.now() <= panZoom.suppressBackdropCloseUntilRef.current) {
      panZoom.suppressBackdropCloseUntilRef.current = 0;
      return;
    }
    panZoom.suppressBackdropCloseUntilRef.current = 0;
    if (event.target === event.currentTarget) {
      onClose();
    }
  };

  const handleImageClick = (event: ReactMouseEvent<HTMLImageElement>) => {
    event.stopPropagation();
    panZoom.suppressBackdropCloseUntilRef.current = 0;
    if (isWithinRapidPromoteWindow()) {
      onOpenInViewer(result);
    }
  };

  const handleImageDoubleClick = (event: ReactMouseEvent<HTMLImageElement>) => {
    event.preventDefault();
    event.stopPropagation();
    if (isWithinRapidPromoteWindow()) {
      onOpenInViewer(result);
      return;
    }
    panZoom.toggleZoom();
  };

  return (
    <div
      ref={dialogRef}
      tabIndex={-1}
      className="contact-sheet-quick-preview"
      role="dialog"
      aria-modal="true"
      aria-label={`Quick preview: ${image.file_name}`}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <QuickPreviewToolbar
        fileName={image.file_name}
        resultIndex={resultIndex}
        totalResults={totalResults}
        zoomPercent={Math.round(panZoom.zoom * 100)}
        isFavorite={isFavorite}
        isMarked={isMarked}
        onResetZoom={panZoom.resetZoom}
        onOpenInViewer={() => onOpenInViewer(result)}
        onToggleFavorite={() => void onToggleFavorite(image.path)}
        onToggleMark={() => onToggleMark(image.path)}
        onCopyImage={() => void onCopyImage(image.path)}
        onCopyPath={() => void onCopyPath(image.path)}
        onClose={onClose}
      />
      <QuickPreviewStage
        fileName={image.file_name}
        displaySrc={displaySrc}
        hasError={hasError}
        onImageError={onImageError}
        panZoom={panZoom}
        canStepPrev={resultIndex > 0 || (resultIndex < 0 && totalResults > 0)}
        canStepNext={
          (resultIndex >= 0 && resultIndex < totalResults - 1) ||
          (resultIndex < 0 && totalResults > 0)
        }
        onStep={onStep}
        onStageClick={handleStageClick}
        onImageClick={handleImageClick}
        onImageDoubleClick={handleImageDoubleClick}
      />
    </div>
  );
}
