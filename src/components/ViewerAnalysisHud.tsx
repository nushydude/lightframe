import { useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  hasNonNeutralLookAdjustments,
  useViewerAnalysisStore,
  type LookAdjustments,
} from '../state/viewerAnalysisStore';
import {
  computeHistogramFromRgba,
  sampleImageRgbaBounded,
  type HistogramData,
  type SampledRgba,
} from '../services/imageHistogram';
import { computeClippingMask, computeFocusPeakingMask } from '../services/visualAnalysis';
import type { ImageBounds } from './imageCanvasLayout';

const HISTOGRAM_SVG_WIDTH = 256;
const HISTOGRAM_SVG_HEIGHT = 88;
const LOUPE_SIZE = 180;

interface ViewerAnalysisHudProps {
  imgRef: RefObject<HTMLImageElement | null>;
  containerRef: RefObject<HTMLDivElement | null>;
  imageBounds: ImageBounds | null;
  imageKey: string;
}

function buildHistogramPolyline(bins: Uint32Array, maxCount: number): string {
  const safeMax = Math.max(1, maxCount);
  const points: string[] = [];
  for (let i = 0; i < 256; i += 2) {
    const height = (bins[i] / safeMax) * (HISTOGRAM_SVG_HEIGHT - 4);
    const y = HISTOGRAM_SVG_HEIGHT - height;
    points.push(`${i},${y.toFixed(1)}`);
  }
  return points.join(' ');
}

function HistogramCard({
  histogram,
  onClose,
}: {
  histogram: HistogramData | null;
  onClose: () => void;
}) {
  const curves = useMemo(() => {
    if (!histogram) return null;
    return {
      r: buildHistogramPolyline(histogram.r, histogram.maxCount),
      g: buildHistogramPolyline(histogram.g, histogram.maxCount),
      b: buildHistogramPolyline(histogram.b, histogram.maxCount),
      luma: buildHistogramPolyline(histogram.luma, histogram.maxCount),
    };
  }, [histogram]);

  return (
    <aside className="analysis-hud-card analysis-histogram-card" aria-label="Live histogram">
      <div className="analysis-hud-header">
        <span className="analysis-hud-title">Histogram</span>
        <button
          type="button"
          className="analysis-hud-close"
          aria-label="Close histogram"
          onClick={onClose}
        >
          ×
        </button>
      </div>
      {curves && histogram ? (
        <>
          <svg
            className="analysis-histogram-svg"
            viewBox={`0 0 ${HISTOGRAM_SVG_WIDTH} ${HISTOGRAM_SVG_HEIGHT}`}
            preserveAspectRatio="none"
            role="img"
            aria-label="RGB and luminance histogram"
          >
            <polyline
              fill="none"
              stroke="rgba(255,90,95,0.75)"
              strokeWidth="1.2"
              points={curves.r}
            />
            <polyline
              fill="none"
              stroke="rgba(64,214,114,0.75)"
              strokeWidth="1.2"
              points={curves.g}
            />
            <polyline
              fill="none"
              stroke="rgba(79,156,255,0.75)"
              strokeWidth="1.2"
              points={curves.b}
            />
            <polyline
              fill="none"
              stroke="rgba(245,245,245,0.9)"
              strokeWidth="1.4"
              points={curves.luma}
            />
          </svg>
          <div className="analysis-histogram-badges">
            <span className="analysis-clip-badge shadow">
              Shadows {histogram.clippedShadowsPct.toFixed(1)}%
            </span>
            <span className="analysis-clip-badge highlight">
              Highlights {histogram.clippedHighlightsPct.toFixed(1)}%
            </span>
          </div>
        </>
      ) : (
        <div className="analysis-hud-empty">Sampling image…</div>
      )}
    </aside>
  );
}

function AnalysisCanvasOverlay({
  sample,
  imageBounds,
  showFocusPeaking,
  showClippingOverlay,
}: {
  sample: SampledRgba | null;
  imageBounds: ImageBounds | null;
  showFocusPeaking: boolean;
  showClippingOverlay: boolean;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const scratchBufferRef = useRef<Uint8ClampedArray | null>(null);
  const scratchImageDataRef = useRef<{
    width: number;
    height: number;
    imageData: ImageData;
  } | null>(null);

  useEffect(
    () => () => {
      scratchBufferRef.current = null;
      scratchImageDataRef.current = null;
    },
    []
  );

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !sample) return;

    canvas.width = sample.width;
    canvas.height = sample.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, sample.width, sample.height);
    const requiredBytes = sample.width * sample.height * 4;
    if (!scratchBufferRef.current || scratchBufferRef.current.length !== requiredBytes) {
      scratchBufferRef.current = new Uint8ClampedArray(requiredBytes);
    }
    const merged = scratchBufferRef.current;
    if (showClippingOverlay) {
      merged.set(computeClippingMask(sample.data, sample.width, sample.height));
    } else {
      merged.fill(0);
    }
    if (showFocusPeaking) {
      const peaking = computeFocusPeakingMask(sample.data, sample.width, sample.height);
      for (let i = 0; i < peaking.length; i += 4) {
        if (peaking[i + 3] > 0) {
          merged[i] = peaking[i];
          merged[i + 1] = peaking[i + 1];
          merged[i + 2] = peaking[i + 2];
          merged[i + 3] = peaking[i + 3];
        }
      }
    }

    if (
      !scratchImageDataRef.current ||
      scratchImageDataRef.current.width !== sample.width ||
      scratchImageDataRef.current.height !== sample.height
    ) {
      scratchImageDataRef.current = {
        width: sample.width,
        height: sample.height,
        imageData: ctx.createImageData(sample.width, sample.height),
      };
    }
    const { imageData } = scratchImageDataRef.current;
    imageData.data.set(merged);
    ctx.putImageData(imageData, 0, 0);
  }, [sample, showClippingOverlay, showFocusPeaking]);

  if (!sample || !imageBounds) return null;

  return (
    <canvas
      ref={canvasRef}
      className="analysis-overlay-canvas"
      aria-label="Visual analysis overlay"
      style={{
        left: `${imageBounds.left}px`,
        top: `${imageBounds.top}px`,
        width: `${imageBounds.width}px`,
        height: `${imageBounds.height}px`,
      }}
    />
  );
}

function PrecisionLoupe({
  imgRef,
  containerRef,
  imageBounds,
}: {
  imgRef: RefObject<HTMLImageElement | null>;
  containerRef: RefObject<HTMLDivElement | null>;
  imageBounds: ImageBounds | null;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const pendingCursorRef = useRef<{ x: number; y: number } | null>(null);
  const rafIdRef = useRef<number | null>(null);
  const [cursor, setCursor] = useState<{ x: number; y: number } | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const cancelPendingFrame = () => {
      if (rafIdRef.current !== null) {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
    };

    const handleMove = (event: PointerEvent) => {
      const rect = container.getBoundingClientRect();
      pendingCursorRef.current = {
        x: event.clientX - rect.left,
        y: event.clientY - rect.top,
      };
      if (rafIdRef.current === null) {
        rafIdRef.current = window.requestAnimationFrame(() => {
          rafIdRef.current = null;
          const nextCursor = pendingCursorRef.current;
          if (nextCursor) {
            setCursor(nextCursor);
          }
        });
      }
    };
    const handleLeave = () => {
      pendingCursorRef.current = null;
      cancelPendingFrame();
      setCursor(null);
    };

    container.addEventListener('pointermove', handleMove);
    container.addEventListener('pointerleave', handleLeave);
    return () => {
      pendingCursorRef.current = null;
      cancelPendingFrame();
      container.removeEventListener('pointermove', handleMove);
      container.removeEventListener('pointerleave', handleLeave);
    };
  }, [containerRef]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const img = imgRef.current;
    if (!canvas || !img || !cursor || !imageBounds || !img.naturalWidth || !img.naturalHeight) {
      return;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const normX = (cursor.x - imageBounds.left) / Math.max(1, imageBounds.width);
    const normY = (cursor.y - imageBounds.top) / Math.max(1, imageBounds.height);
    const srcX = normX * img.naturalWidth - LOUPE_SIZE / 2;
    const srcY = normY * img.naturalHeight - LOUPE_SIZE / 2;

    ctx.clearRect(0, 0, LOUPE_SIZE, LOUPE_SIZE);
    try {
      ctx.drawImage(img, srcX, srcY, LOUPE_SIZE, LOUPE_SIZE, 0, 0, LOUPE_SIZE, LOUPE_SIZE);
    } catch {
      // Ignore tainted or not-yet-ready image draw failures.
    }
  }, [cursor, imageBounds, imgRef]);

  if (!cursor) return null;

  return (
    <div
      className="analysis-loupe"
      role="region"
      aria-label="1:1 precision loupe"
      style={{
        left: `${cursor.x + 20}px`,
        top: `${cursor.y - LOUPE_SIZE / 2}px`,
      }}
    >
      <canvas ref={canvasRef} width={LOUPE_SIZE} height={LOUPE_SIZE} />
      <span className="analysis-loupe-crosshair" aria-hidden="true" />
    </div>
  );
}

const LOOK_SLIDERS: Array<{ key: keyof LookAdjustments; label: string }> = [
  { key: 'exposure', label: 'Exposure' },
  { key: 'contrast', label: 'Contrast' },
  { key: 'saturation', label: 'Saturation' },
  { key: 'temperature', label: 'Temperature' },
];

function LookPreviewCard({ onClose }: { onClose: () => void }) {
  const lookAdjustments = useViewerAnalysisStore((state) => state.lookAdjustments);
  const setLookAdjustment = useViewerAnalysisStore((state) => state.setLookAdjustment);
  const resetLookAdjustments = useViewerAnalysisStore((state) => state.resetLookAdjustments);
  const hasChanges = hasNonNeutralLookAdjustments(lookAdjustments);

  return (
    <aside className="analysis-hud-card analysis-look-card" aria-label="Real-time look preview">
      <div className="analysis-hud-header">
        <span className="analysis-hud-title">Look Preview</span>
        <div className="analysis-hud-actions">
          <button
            type="button"
            className="analysis-hud-reset"
            disabled={!hasChanges}
            onClick={resetLookAdjustments}
          >
            Reset
          </button>
          <button
            type="button"
            className="analysis-hud-close"
            aria-label="Close look preview"
            onClick={onClose}
          >
            ×
          </button>
        </div>
      </div>
      <div className="analysis-look-sliders">
        {LOOK_SLIDERS.map(({ key, label }) => (
          <label key={key} className="analysis-look-row">
            <span className="analysis-look-label">{label}</span>
            <input
              type="range"
              min={-100}
              max={100}
              step={1}
              value={lookAdjustments[key]}
              aria-label={label}
              onChange={(event) => setLookAdjustment(key, Number(event.target.value))}
            />
            <span className="analysis-look-value">{lookAdjustments[key]}</span>
          </label>
        ))}
      </div>
    </aside>
  );
}

function useSampledImage(
  imgRef: RefObject<HTMLImageElement | null>,
  imageKey: string,
  enabled: boolean
): SampledRgba | null {
  const [sample, setSample] = useState<SampledRgba | null>(null);
  const lastSampleSignatureRef = useRef<string | null>(null);

  useEffect(() => {
    const img = enabled ? imgRef.current : null;
    if (!img) {
      lastSampleSignatureRef.current = null;
      setSample(null);
      return;
    }

    const runSample = () => {
      const signature = `${img.currentSrc || img.src}::${img.naturalWidth}x${img.naturalHeight}`;
      if (signature === lastSampleSignatureRef.current) {
        return;
      }
      lastSampleSignatureRef.current = signature;
      setSample(sampleImageRgbaBounded(img, 256));
    };
    if (img.complete && img.naturalWidth > 0) runSample();
    else {
      lastSampleSignatureRef.current = null;
      setSample(null);
    }

    img.addEventListener('load', runSample);
    return () => img.removeEventListener('load', runSample);
  }, [enabled, imageKey, imgRef]);

  return sample;
}

function AnalysisFloatingStack({
  showHistogram,
  showLookPreview,
  histogram,
  onCloseHistogram,
  onCloseLookPreview,
}: {
  showHistogram: boolean;
  showLookPreview: boolean;
  histogram: HistogramData | null;
  onCloseHistogram: () => void;
  onCloseLookPreview: () => void;
}) {
  if (!showHistogram && !showLookPreview) return null;
  return (
    <div className="analysis-hud-stack">
      {showHistogram && <HistogramCard histogram={histogram} onClose={onCloseHistogram} />}
      {showLookPreview && <LookPreviewCard onClose={onCloseLookPreview} />}
    </div>
  );
}

export function ViewerAnalysisHud({
  imgRef,
  containerRef,
  imageBounds,
  imageKey,
}: ViewerAnalysisHudProps) {
  const {
    showHistogram,
    showFocusPeaking,
    showClippingOverlay,
    showLoupe,
    showLookPreview,
    toggleHistogram,
    toggleLookPreview,
  } = useViewerAnalysisStore(
    useShallow((state) => ({
      showHistogram: state.showHistogram,
      showFocusPeaking: state.showFocusPeaking,
      showClippingOverlay: state.showClippingOverlay,
      showLoupe: state.showLoupe,
      showLookPreview: state.showLookPreview,
      toggleHistogram: state.toggleHistogram,
      toggleLookPreview: state.toggleLookPreview,
    }))
  );

  const needsCanvasOverlay = showFocusPeaking || showClippingOverlay;
  const sample = useSampledImage(imgRef, imageKey, showHistogram || needsCanvasOverlay);
  const histogram = useMemo(
    () =>
      showHistogram && sample
        ? computeHistogramFromRgba(sample.data, sample.width, sample.height)
        : null,
    [sample, showHistogram]
  );

  return (
    <>
      {needsCanvasOverlay && (
        <AnalysisCanvasOverlay
          sample={sample}
          imageBounds={imageBounds}
          showFocusPeaking={showFocusPeaking}
          showClippingOverlay={showClippingOverlay}
        />
      )}
      {showLoupe && (
        <PrecisionLoupe imgRef={imgRef} containerRef={containerRef} imageBounds={imageBounds} />
      )}
      <AnalysisFloatingStack
        showHistogram={showHistogram}
        showLookPreview={showLookPreview}
        histogram={histogram}
        onCloseHistogram={toggleHistogram}
        onCloseLookPreview={toggleLookPreview}
      />
    </>
  );
}
