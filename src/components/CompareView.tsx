import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { getPreviewAsset } from '../services/imageAssetCache';
import { getFileName } from '../services/tauriCommands';
import {
  clampWipePercent,
  resolveQuadCompareIndices,
  type CompareLayoutMode,
} from '../services/compareModes';
import { useZoomPan } from '../hooks/useZoomPan';
import { useViewerStore } from '../state/viewerStore';

const PREVIEW_MAX_DIMENSION = 2048;
const AUTO_FLICKER_INTERVAL_MS = 400;

const COMPARE_MODE_OPTIONS: Array<{ mode: CompareLayoutMode; label: string }> = [
  { mode: '2-up', label: '2-Up' },
  { mode: '4-up', label: '4-Up' },
  { mode: 'wipe', label: 'Split Wipe' },
  { mode: 'flicker', label: 'Flicker / Diff' },
];

type ComparePaneProps = {
  roleLabel: string;
  isFocused: boolean;
  imagePath: string;
  index: number;
  imageCount: number;
  imageStyle: CSSProperties;
  onFocusPane?: () => void;
  onWheelNext: () => void;
  onWheelPrev: () => void;
};

function useComparePreview(path: string): { src: string; hasError: boolean } {
  const [src, setSrc] = useState('');
  const [hasError, setHasError] = useState(false);

  useEffect(() => {
    let isCancelled = false;
    const controller = new AbortController();
    setSrc('');
    setHasError(false);

    void getPreviewAsset(path, PREVIEW_MAX_DIMENSION, { signal: controller.signal })
      .then((previewSrc) => {
        if (!isCancelled) {
          setSrc(previewSrc);
        }
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        console.error('Failed to load compare preview:', err);
        if (!isCancelled) {
          setHasError(true);
        }
      });

    return () => {
      isCancelled = true;
      controller.abort();
    };
  }, [path]);

  return { src, hasError };
}

function ComparePaneContent({
  src,
  hasError,
  imageStyle,
}: {
  src: string;
  hasError: boolean;
  imageStyle: CSSProperties;
}) {
  if (src) {
    return (
      <img
        src={src}
        alt=""
        crossOrigin="anonymous"
        decoding="async"
        draggable={false}
        style={imageStyle}
      />
    );
  }
  return (
    <div className="compare-pane-placeholder">
      {hasError ? 'Unable to load preview' : 'Loading preview...'}
    </div>
  );
}

function ComparePane({
  roleLabel,
  isFocused,
  imagePath,
  index,
  imageCount,
  imageStyle,
  onFocusPane,
  onWheelNext,
  onWheelPrev,
}: ComparePaneProps) {
  const { src, hasError } = useComparePreview(imagePath);
  const containerRef = useRef<HTMLDivElement>(null);
  const { zoomMode, isDragging, handleMouseDown, handleMouseMove, handleMouseUp, handleWheel } =
    useZoomPan(containerRef, { onWheelNext, onWheelPrev });
  const isZoomable = zoomMode === 'actual' || zoomMode === 'custom';
  const canvasClassName = [
    'compare-pane-canvas',
    isDragging ? 'dragging' : '',
    isZoomable ? 'zoomable' : '',
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <section
      className={isFocused ? 'compare-pane focused' : 'compare-pane'}
      aria-label={`${roleLabel} image pane`}
      onClick={onFocusPane}
    >
      <header className="compare-pane-header">
        <div className="compare-pane-title-group">
          <span className="compare-pane-role">{roleLabel}</span>
          {isFocused && <span className="compare-pane-focus">Focused</span>}
        </div>
        <span className="compare-pane-index">
          {index + 1} / {imageCount}
        </span>
      </header>
      <div className="compare-pane-filename" title={getFileName(imagePath)}>
        {getFileName(imagePath)}
      </div>
      <div
        className={canvasClassName}
        ref={containerRef}
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={handleMouseUp}
        onMouseLeave={handleMouseUp}
        onWheel={handleWheel}
      >
        <ComparePaneContent src={src} hasError={hasError} imageStyle={imageStyle} />
      </div>
    </section>
  );
}

function CompareWipeStage({
  primaryPath,
  secondaryPath,
  imageStyle,
  onWheelNext,
  onWheelPrev,
}: {
  primaryPath: string;
  secondaryPath: string;
  imageStyle: CSSProperties;
  onWheelNext: () => void;
  onWheelPrev: () => void;
}) {
  const primary = useComparePreview(primaryPath);
  const secondary = useComparePreview(secondaryPath);
  const [wipePercent, setWipePercent] = useState(50);
  const [isDraggingWipe, setIsDraggingWipe] = useState(false);
  const stageRef = useRef<HTMLDivElement>(null);
  const { zoomMode, isDragging, handleMouseDown, handleMouseMove, handleMouseUp, handleWheel } =
    useZoomPan(stageRef, { onWheelNext, onWheelPrev });
  const isZoomable = zoomMode === 'actual' || zoomMode === 'custom';
  const canvasClassName = [
    'compare-wipe-canvas',
    isDragging ? 'dragging' : '',
    isZoomable ? 'zoomable' : '',
  ]
    .filter(Boolean)
    .join(' ');

  const updateWipeFromClientX = (clientX: number) => {
    const stage = stageRef.current;
    if (!stage) return;
    const rect = stage.getBoundingClientRect();
    if (rect.width <= 0) return;
    setWipePercent(clampWipePercent(((clientX - rect.left) / rect.width) * 100));
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.stopPropagation();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setIsDraggingWipe(true);
    updateWipeFromClientX(event.clientX);
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!isDraggingWipe) return;
    updateWipeFromClientX(event.clientX);
  };

  const handlePointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
    }
    setIsDraggingWipe(false);
  };

  return (
    <section className="compare-stage-card" aria-label="Split wipe compare stage">
      <div className="compare-stage-header">
        <span className="compare-stage-label">Primary: {getFileName(primaryPath)}</span>
        <label className="compare-wipe-slider-group">
          <span>{Math.round(wipePercent)}%</span>
          <input
            type="range"
            min={0}
            max={100}
            step={1}
            value={Math.round(wipePercent)}
            aria-label="Split wipe position"
            onChange={(event) => setWipePercent(clampWipePercent(Number(event.target.value)))}
          />
        </label>
        <span className="compare-stage-label">Candidate: {getFileName(secondaryPath)}</span>
      </div>
      <div
        ref={stageRef}
        className={canvasClassName}
        onMouseDown={handleMouseDown}
        onMouseMove={handleMouseMove}
        onMouseUp={handleMouseUp}
        onMouseLeave={handleMouseUp}
        onWheel={handleWheel}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerEnd}
        onPointerCancel={handlePointerEnd}
      >
        {secondary.src && (
          <img
            src={secondary.src}
            alt=""
            crossOrigin="anonymous"
            className="compare-wipe-layer compare-wipe-secondary"
            decoding="async"
            draggable={false}
            style={imageStyle}
          />
        )}
        {primary.src && (
          <div
            className="compare-wipe-primary-clip"
            style={{
              position: 'absolute',
              inset: 0,
              clipPath: `inset(0 ${100 - wipePercent}% 0 0)`,
              pointerEvents: 'none',
              overflow: 'hidden',
            }}
          >
            <img
              src={primary.src}
              alt=""
              crossOrigin="anonymous"
              className="compare-wipe-layer compare-wipe-primary"
              decoding="async"
              draggable={false}
              style={imageStyle}
            />
          </div>
        )}
        <div
          className="compare-wipe-divider"
          role="separator"
          aria-orientation="vertical"
          aria-label="Split wipe divider"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(wipePercent)}
          style={{ left: `${wipePercent}%` }}
          onMouseDown={(event) => event.stopPropagation()}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerEnd}
          onPointerCancel={handlePointerEnd}
        />
      </div>
    </section>
  );
}

function CompareFlickerCanvas({
  primarySrc,
  secondarySrc,
  activeSide,
  diffBlend,
  imageStyle,
  onWheelNext,
  onWheelPrev,
}: {
  primarySrc: string;
  secondarySrc: string;
  activeSide: 'primary' | 'secondary';
  diffBlend: boolean;
  imageStyle: CSSProperties;
  onWheelNext: () => void;
  onWheelPrev: () => void;
}) {
  const canvasRef = useRef<HTMLDivElement>(null);
  const { zoomMode, isDragging, handleMouseDown, handleMouseMove, handleMouseUp, handleWheel } =
    useZoomPan(canvasRef, { onWheelNext, onWheelPrev });
  const isZoomable = zoomMode === 'actual' || zoomMode === 'custom';
  const canvasClassName = [
    'compare-flicker-canvas',
    isDragging ? 'dragging' : '',
    isZoomable ? 'zoomable' : '',
  ]
    .filter(Boolean)
    .join(' ');
  const showPrimary = diffBlend || activeSide === 'primary';
  const showSecondary = diffBlend || activeSide === 'secondary';
  const primaryStyle: CSSProperties = {
    ...imageStyle,
    opacity: showPrimary ? 1 : 0,
    pointerEvents: 'none',
  };
  const secondaryStyle: CSSProperties = {
    ...imageStyle,
    opacity: showSecondary ? 1 : 0,
    pointerEvents: 'none',
    ...(diffBlend ? { mixBlendMode: 'difference' } : null),
  };

  return (
    <div
      ref={canvasRef}
      className={canvasClassName}
      onMouseDown={handleMouseDown}
      onMouseMove={handleMouseMove}
      onMouseUp={handleMouseUp}
      onMouseLeave={handleMouseUp}
      onWheel={handleWheel}
    >
      {primarySrc && (
        <img
          src={primarySrc}
          alt=""
          crossOrigin="anonymous"
          className="compare-wipe-layer compare-flicker-primary"
          decoding="async"
          draggable={false}
          style={primaryStyle}
        />
      )}
      {secondarySrc && (
        <img
          src={secondarySrc}
          alt=""
          crossOrigin="anonymous"
          className={
            diffBlend
              ? 'compare-wipe-layer compare-diff-layer'
              : 'compare-wipe-layer compare-flicker-secondary'
          }
          decoding="async"
          draggable={false}
          style={secondaryStyle}
        />
      )}
    </div>
  );
}

function CompareFlickerStage({
  primaryPath,
  secondaryPath,
  imageStyle,
  onWheelNext,
  onWheelPrev,
}: {
  primaryPath: string;
  secondaryPath: string;
  imageStyle: CSSProperties;
  onWheelNext: () => void;
  onWheelPrev: () => void;
}) {
  const primary = useComparePreview(primaryPath);
  const secondary = useComparePreview(secondaryPath);
  const [activeSide, setActiveSide] = useState<'primary' | 'secondary'>('primary');
  const [autoFlicker, setAutoFlicker] = useState(false);
  const [diffBlend, setDiffBlend] = useState(false);

  useEffect(() => {
    if (!autoFlicker || diffBlend) return;
    const timer = window.setInterval(() => {
      setActiveSide((side) => (side === 'primary' ? 'secondary' : 'primary'));
    }, AUTO_FLICKER_INTERVAL_MS);
    return () => window.clearInterval(timer);
  }, [autoFlicker, diffBlend]);

  const activeName =
    activeSide === 'primary' ? getFileName(primaryPath) : getFileName(secondaryPath);
  const statusLabel = diffBlend
    ? `Difference: ${getFileName(primaryPath)} vs ${getFileName(secondaryPath)}`
    : activeName;

  return (
    <section className="compare-stage-card" aria-label="Flicker and difference compare stage">
      <div className="compare-stage-header">
        <div className="compare-flicker-controls">
          <button
            type="button"
            className="compare-mode-btn"
            disabled={diffBlend}
            onClick={() => setActiveSide((side) => (side === 'primary' ? 'secondary' : 'primary'))}
          >
            {activeSide === 'primary' ? 'Showing Primary' : 'Showing Candidate'}
          </button>
          <button
            type="button"
            className={autoFlicker && !diffBlend ? 'compare-mode-btn active' : 'compare-mode-btn'}
            aria-pressed={autoFlicker && !diffBlend}
            disabled={diffBlend}
            onClick={() => setAutoFlicker((prev) => !prev)}
          >
            Auto-Flicker
          </button>
          <button
            type="button"
            className={diffBlend ? 'compare-mode-btn active' : 'compare-mode-btn'}
            aria-pressed={diffBlend}
            onClick={() => setDiffBlend((prev) => !prev)}
          >
            Difference
          </button>
        </div>
        <span className="compare-stage-label">{statusLabel}</span>
      </div>
      <CompareFlickerCanvas
        primarySrc={primary.src}
        secondarySrc={secondary.src}
        activeSide={activeSide}
        diffBlend={diffBlend}
        imageStyle={imageStyle}
        onWheelNext={onWheelNext}
        onWheelPrev={onWheelPrev}
      />
    </section>
  );
}

function CompareQuadGrid({
  images,
  quadIndices,
  focusedSlot,
  imageStyle,
  onFocusSlot,
  onWheelNext,
  onWheelPrev,
}: {
  images: Array<{ path: string }>;
  quadIndices: number[];
  focusedSlot: number;
  imageStyle: CSSProperties;
  onFocusSlot: (slot: number) => void;
  onWheelNext: () => void;
  onWheelPrev: () => void;
}) {
  return (
    <div className="compare-grid compare-grid--4up">
      {quadIndices.map((imgIndex, slot) => {
        const img = images[imgIndex];
        if (!img) return null;
        return (
          <ComparePane
            key={slot}
            roleLabel={slot === 0 ? 'Primary' : `Candidate ${slot}`}
            isFocused={focusedSlot === slot}
            imagePath={img.path}
            index={imgIndex}
            imageCount={images.length}
            imageStyle={imageStyle}
            onFocusPane={() => onFocusSlot(slot)}
            onWheelNext={onWheelNext}
            onWheelPrev={onWheelPrev}
          />
        );
      })}
    </div>
  );
}

function buildCompareImageStyle(
  zoomMode: string,
  zoomLevel: number,
  panX: number,
  panY: number
): CSSProperties {
  if (zoomMode === 'actual') {
    return { transform: `translate(${panX}px, ${panY}px)`, maxWidth: 'none', maxHeight: 'none' };
  }
  if (zoomMode === 'custom') {
    return {
      transform: `translate(${panX}px, ${panY}px) scale(${zoomLevel})`,
      maxWidth: 'none',
      maxHeight: 'none',
    };
  }
  return {};
}

function CompareModeStage({
  layoutMode,
  images,
  comparePrimaryIndex,
  compareSecondaryIndex,
  compareFocusedPane,
  quadIndices,
  focusedQuadSlot,
  imageStyle,
  onFocusComparePane,
  onFocusQuadSlot,
  onWheelNext,
  onWheelPrev,
}: {
  layoutMode: CompareLayoutMode;
  images: Array<{ path: string }>;
  comparePrimaryIndex: number;
  compareSecondaryIndex: number;
  compareFocusedPane: 'primary' | 'secondary';
  quadIndices: number[];
  focusedQuadSlot: number;
  imageStyle: CSSProperties;
  onFocusComparePane: (pane: 'primary' | 'secondary') => void;
  onFocusQuadSlot: (slot: number) => void;
  onWheelNext: () => void;
  onWheelPrev: () => void;
}) {
  const primaryPath = images[comparePrimaryIndex].path;
  const secondaryPath = images[compareSecondaryIndex].path;

  if (layoutMode === '4-up') {
    return (
      <CompareQuadGrid
        images={images}
        quadIndices={quadIndices}
        focusedSlot={focusedQuadSlot}
        imageStyle={imageStyle}
        onFocusSlot={onFocusQuadSlot}
        onWheelNext={onWheelNext}
        onWheelPrev={onWheelPrev}
      />
    );
  }
  if (layoutMode === 'wipe') {
    return (
      <CompareWipeStage
        primaryPath={primaryPath}
        secondaryPath={secondaryPath}
        imageStyle={imageStyle}
        onWheelNext={onWheelNext}
        onWheelPrev={onWheelPrev}
      />
    );
  }
  if (layoutMode === 'flicker') {
    return (
      <CompareFlickerStage
        primaryPath={primaryPath}
        secondaryPath={secondaryPath}
        imageStyle={imageStyle}
        onWheelNext={onWheelNext}
        onWheelPrev={onWheelPrev}
      />
    );
  }
  return (
    <div className="compare-grid compare-grid--2up">
      <ComparePane
        roleLabel="Primary"
        isFocused={compareFocusedPane === 'primary'}
        imagePath={primaryPath}
        index={comparePrimaryIndex}
        imageCount={images.length}
        imageStyle={imageStyle}
        onFocusPane={() => onFocusComparePane('primary')}
        onWheelNext={onWheelNext}
        onWheelPrev={onWheelPrev}
      />
      <ComparePane
        roleLabel="Candidate"
        isFocused={compareFocusedPane === 'secondary'}
        imagePath={secondaryPath}
        index={compareSecondaryIndex}
        imageCount={images.length}
        imageStyle={imageStyle}
        onFocusPane={() => onFocusComparePane('secondary')}
        onWheelNext={onWheelNext}
        onWheelPrev={onWheelPrev}
      />
    </div>
  );
}

export function CompareView() {
  const images = useViewerStore((state) => state.images);
  const comparePrimaryIndex = useViewerStore((state) => state.comparePrimaryIndex);
  const compareSecondaryIndex = useViewerStore((state) => state.compareSecondaryIndex);
  const compareFocusedPane = useViewerStore((state) => state.compareFocusedPane);
  const zoomMode = useViewerStore((state) => state.zoomMode);
  const zoomLevel = useViewerStore((state) => state.zoomLevel);
  const panX = useViewerStore((state) => state.panX);
  const panY = useViewerStore((state) => state.panY);
  const switchCompareFocus = useViewerStore((state) => state.switchCompareFocus);
  const moveCompareFocusedCandidate = useViewerStore((state) => state.moveCompareFocusedCandidate);
  const [layoutMode, setLayoutMode] = useState<CompareLayoutMode>('2-up');
  const [focusedQuadSlot, setFocusedQuadSlot] = useState(() =>
    compareFocusedPane === 'primary' ? 0 : 1
  );

  const primaryImage = images[comparePrimaryIndex];
  const secondaryImage = images[compareSecondaryIndex];
  const quadIndices = useMemo(
    () => resolveQuadCompareIndices(comparePrimaryIndex, compareSecondaryIndex, images.length),
    [comparePrimaryIndex, compareSecondaryIndex, images.length]
  );
  const imageStyle = useMemo(
    () => buildCompareImageStyle(zoomMode, zoomLevel, panX, panY),
    [panX, panY, zoomLevel, zoomMode]
  );

  useEffect(() => {
    setFocusedQuadSlot((current) => {
      if (compareFocusedPane === 'primary') {
        return 0;
      }
      if (current === 0 || current >= quadIndices.length) {
        return Math.min(1, Math.max(0, quadIndices.length - 1));
      }
      return current;
    });
  }, [compareFocusedPane, quadIndices.length]);

  const handleFocusComparePane = (pane: 'primary' | 'secondary') => {
    if (useViewerStore.getState().compareFocusedPane !== pane) {
      switchCompareFocus();
    }
  };

  const handleFocusQuadSlot = (slot: number) => {
    setFocusedQuadSlot(slot);
    handleFocusComparePane(slot === 0 ? 'primary' : 'secondary');
  };

  if (!primaryImage || !secondaryImage) {
    return (
      <div className="compare-view compare-view-empty" role="status" aria-live="polite">
        Compare view needs at least two images.
      </div>
    );
  }

  return (
    <div
      className={`compare-view compare-view--${layoutMode}`}
      role="region"
      aria-label="Compare view"
    >
      <div className="compare-mode-bar" role="toolbar" aria-label="Compare layout modes">
        {COMPARE_MODE_OPTIONS.map(({ mode, label }) => (
          <button
            key={mode}
            type="button"
            className={layoutMode === mode ? 'compare-mode-btn active' : 'compare-mode-btn'}
            aria-pressed={layoutMode === mode}
            onClick={() => setLayoutMode(mode)}
          >
            {label}
          </button>
        ))}
      </div>
      <CompareModeStage
        layoutMode={layoutMode}
        images={images}
        comparePrimaryIndex={comparePrimaryIndex}
        compareSecondaryIndex={compareSecondaryIndex}
        compareFocusedPane={compareFocusedPane}
        quadIndices={quadIndices}
        focusedQuadSlot={focusedQuadSlot}
        imageStyle={imageStyle}
        onFocusComparePane={handleFocusComparePane}
        onFocusQuadSlot={handleFocusQuadSlot}
        onWheelNext={() => void moveCompareFocusedCandidate(1)}
        onWheelPrev={() => void moveCompareFocusedCandidate(-1)}
      />
    </div>
  );
}
