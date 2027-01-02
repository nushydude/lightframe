import {
  lazy,
  Suspense,
  useRef,
  useState,
  useCallback,
  useEffect,
  useMemo,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type SyntheticEvent,
} from 'react';
import { useViewerStore, type ZoomMode } from '../state/viewerStore';
import { useSettingsStore } from '../state/settingsStore';
import { useViewerAnalysisStore } from '../state/viewerAnalysisStore';
import { buildLookPreviewFilter } from '../services/visualAnalysis';
import {
  clearPreviewRetentionWindow,
  getPreviewAsset,
  preloadPreviewAsset,
  releaseRetainedPreviewHandle,
  requestFullAsset,
  setPreviewRetentionWindow,
  trimFullImageAssetCache,
  trimImageAssetCache,
} from '../services/imageAssetCache';
import { pruneThumbnailsNotIn } from '../services/thumbnailCache';
import { IMAGE_WORK_PRIORITY } from '../services/imageWorkScheduler';
import {
  recordFullResolutionReadyTelemetry,
  recordImageCodecTelemetry,
  recordPreviewVisibleTelemetry,
  recordVisibleImageSourceUpdatedTelemetry,
} from '../services/performanceTelemetry';
import { NAVIGATION_CACHE_PRELOAD_DEBOUNCE_MS } from '../services/navigationCacheConfig';
import { getPerformanceModeProfile } from '../services/performanceMode';
import { getSharedImageMetadata } from '../services/imageMetadataCache';
import type { ImageMetadata } from '../types/image';
import { useZoomPan } from '../hooks/useZoomPan';
import { CANCEL_CANVAS_DRAG_EVENT } from '../services/longPress';
import {
  canRequestFullResolutionSafely,
  getFullResolutionSafetyMessage,
  PREVIEW_MAX_DIMENSION,
  shouldLoadFullResolutionImmediately,
  shouldRequestFullResolution,
} from './imagePreviewStrategy';
import { CropOverlay } from './CropOverlay';
import { AnimationControls } from './AnimationControls';
import { TiledImageRenderer } from './TiledImageRenderer';
import { useAnimationPlayback } from '../hooks/useAnimationPlayback';
import {
  isTiledRendererCandidate,
  shouldDeferFullResolutionForTiledCandidate,
  shouldUseTiledRenderer,
} from './tiledRenderer';
import {
  getCropPreviewLayout,
  getRenderedImageBounds,
  getImageStyle,
  type ImageBounds,
} from './imageCanvasLayout';
import type { CropPreviewLayout } from './cropPreview';
import { getAdjacentPreloadPlan, type NavigationDirection } from './imageCanvasPreload';

type ImageCanvasProps = {
  onWheelNext?: () => void;
  onWheelPrev?: () => void;
  onVirtualNavNext?: () => void;
  onVirtualNavPrev?: () => void;
};

type LoadedImageAsset = {
  path: string;
  url: string;
  requestId: number;
};

type MetadataLoadState = {
  path: string | null;
  metadata: ImageMetadata | null;
  resolved: boolean;
};

const PREVIEW_STALL_FULL_RESOLUTION_DELAY_MS = 350;
const VIRTUAL_NAV_DOUBLE_TAP_MS = 320;
const VIRTUAL_NAV_DOUBLE_CLICK_SUPPRESS_MS = 450;
const VIRTUAL_NAV_MAX_MOVE_PX = 12;
const VIRTUAL_NAV_MAX_TAP_DISTANCE_PX = 40;
const EMPTY_METADATA_LOAD_STATE: MetadataLoadState = {
  path: null,
  metadata: null,
  resolved: false,
};

type VirtualNavTap = {
  time: number;
  x: number;
  y: number;
};

type VirtualNavPointerStart = {
  pointerId: number;
  x: number;
  y: number;
};

const ViewerAnalysisHud = lazy(() =>
  import('./ViewerAnalysisHud').then((module) => ({ default: module.ViewerAnalysisHud }))
);

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

/** Main image display canvas with zoom/pan support */
// fallow-ignore-next-line complexity -- image loading orchestration boundary
export function ImageCanvas({
  onWheelNext,
  onWheelPrev,
  onVirtualNavNext,
  onVirtualNavPrev,
}: ImageCanvasProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const isMountedRef = useRef(true);
  const activeRequestIdRef = useRef(0);
  const activeWorkAbortControllerRef = useRef<AbortController | null>(null);
  const fullLoadKeyRef = useRef<string | null>(null);
  const imageDisplayErrorRef = useRef<string | null>(null);
  const fullResolutionSafetyMessageRef = useRef<string | null>(null);
  const fullAuthorizationRef = useRef<{
    path: string;
    requestId: number;
    metadata: ImageMetadata;
    cacheBuster: number;
  } | null>(null);
  const previousIndexRef = useRef<number | null>(null);
  const navigationDirectionRef = useRef<NavigationDirection>('idle');
  const virtualNavPointerStartRef = useRef<VirtualNavPointerStart | null>(null);
  const lastVirtualNavTapRef = useRef<VirtualNavTap | null>(null);
  const suppressNextDoubleClickUntilRef = useRef(0);
  const zoomStateRef = useRef<{ zoomMode: ZoomMode; zoomLevel: number }>({
    zoomMode: 'fit',
    zoomLevel: 1,
  });
  const [imageBounds, setImageBounds] = useState<ImageBounds | null>(null);
  const [cropPreviewLayout, setCropPreviewLayout] = useState<CropPreviewLayout | null>(null);
  const currentImagePath = useViewerStore((state) => state.currentImagePath);
  const animation = useAnimationPlayback(currentImagePath);
  const zoomMode = useViewerStore((state) => state.zoomMode);
  const currentIndex = useViewerStore((state) => state.currentIndex);
  const rotation = useViewerStore((state) => state.rotation);
  const cacheBuster = useViewerStore((state) => state.cacheBuster);
  const loadGeneration = useViewerStore((state) => state.loadGeneration);
  const isCropMode = useViewerStore((state) => state.isCropMode);
  const cropRect = useViewerStore((state) => state.cropRect);
  const pendingCropPreview = useViewerStore((state) => state.pendingCropPreview);
  const setError = useViewerStore((state) => state.setError);
  const {
    zoomLevel,
    panX,
    panY,
    isDragging,
    handleMouseDown,
    handleMouseMove,
    handleMouseUp,
    handleWheel,
  } = useZoomPan(containerRef, { onWheelNext, onWheelPrev });

  const [previewAsset, setPreviewAsset] = useState<LoadedImageAsset | null>(null);
  const [fullAsset, setFullAsset] = useState<LoadedImageAsset | null>(null);
  const [isFullResolutionReady, setIsFullResolutionReady] = useState(false);
  const [metadataLoadState, setMetadataLoadState] =
    useState<MetadataLoadState>(EMPTY_METADATA_LOAD_STATE);
  const [isLoading, setIsLoading] = useState(false);
  const [fullLoadFailed, setFullLoadFailed] = useState(false);
  const [previewDisplayFailed, setPreviewDisplayFailed] = useState(false);
  const [tileLoadFailed, setTileLoadFailed] = useState(false);

  const images = useViewerStore((s) => s.images);
  const allImages = useViewerStore((s) => s.allImages);
  const performanceMode = useSettingsStore((state) => state.settings.performanceMode);
  const performanceProfile = getPerformanceModeProfile(performanceMode);
  const cacheRetentionPaths = useMemo(
    () => new Set((allImages.length > 0 ? allImages : images).map((image) => image.path)),
    [allImages, images]
  );
  const metadata = metadataLoadState.path === currentImagePath ? metadataLoadState.metadata : null;
  const isMetadataResolved =
    Boolean(currentImagePath) &&
    metadataLoadState.path === currentImagePath &&
    metadataLoadState.resolved;

  useEffect(() => {
    zoomStateRef.current = { zoomMode, zoomLevel };
  }, [zoomLevel, zoomMode]);

  const setImageDisplayError = useCallback(
    (message: string) => {
      imageDisplayErrorRef.current = message;
      setError(message);
    },
    [setError]
  );

  const clearImageDisplayError = useCallback(() => {
    if (!imageDisplayErrorRef.current) {
      return;
    }

    imageDisplayErrorRef.current = null;
    setError(null);
  }, [setError]);

  const clearFullResolutionSafetyMessage = useCallback(() => {
    const safetyMessage = fullResolutionSafetyMessageRef.current;
    fullResolutionSafetyMessageRef.current = null;

    if (safetyMessage && imageDisplayErrorRef.current === safetyMessage) {
      clearImageDisplayError();
    }
  }, [clearImageDisplayError]);

  const blockUnsafeFullResolutionLoad = useCallback(
    (imageMetadata: ImageMetadata | null) => {
      const safetyMessage = getFullResolutionSafetyMessage(imageMetadata);
      if (!safetyMessage) {
        clearFullResolutionSafetyMessage();
        return false;
      }

      fullResolutionSafetyMessageRef.current = safetyMessage;
      fullLoadKeyRef.current = null;
      setFullLoadFailed(true);
      setIsLoading(false);
      setImageDisplayError(safetyMessage);
      return true;
    },
    [clearFullResolutionSafetyMessage, setImageDisplayError]
  );

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      activeRequestIdRef.current += 1;
      activeWorkAbortControllerRef.current?.abort();
      activeWorkAbortControllerRef.current = null;
      fullLoadKeyRef.current = null;
      clearPreviewRetentionWindow();
    };
  }, []);

  const ensureFullResolutionLoaded = useCallback(
    (path: string, requestId: number, signal?: AbortSignal) => {
      const authorization = fullAuthorizationRef.current;
      if (
        !authorization ||
        authorization.path !== path ||
        authorization.requestId !== requestId ||
        !canRequestFullResolutionSafely(authorization.metadata) ||
        useViewerStore.getState().currentImagePath !== path ||
        useViewerStore.getState().cacheBuster !== authorization.cacheBuster ||
        signal?.aborted
      )
        return;
      const loadKey = `${path}::${requestId}`;
      if (fullLoadKeyRef.current === loadKey) {
        return;
      }
      fullLoadKeyRef.current = loadKey;

      void requestFullAsset(path, {
        signal,
        width: authorization.metadata.width,
        height: authorization.metadata.height,
      })
        .then((url) => {
          if (
            signal?.aborted ||
            !isMountedRef.current ||
            activeRequestIdRef.current !== requestId
          ) {
            return;
          }

          setFullAsset({ path, url, requestId });
          setFullLoadFailed(false);
        })
        .catch((err) => {
          if (fullLoadKeyRef.current === loadKey) {
            fullLoadKeyRef.current = null;
          }
          if (
            isAbortError(err) ||
            signal?.aborted ||
            !isMountedRef.current ||
            activeRequestIdRef.current !== requestId
          ) {
            return;
          }

          console.error('Failed to load full-resolution image:', err);
          setIsLoading(false);
          setFullLoadFailed(true);
          setImageDisplayError(`Could not create image URL: ${path}`);
        });
    },
    [setImageDisplayError]
  );

  const isActiveRequest = useCallback(
    (requestId: number) => isMountedRef.current && activeRequestIdRef.current === requestId,
    []
  );

  const loadMetadataForPath = useCallback(
    (path: string, requestId: number, signal: AbortSignal) =>
      getSharedImageMetadata(path, { signal, generationToken: requestId }),
    []
  );

  const loadPreviewForPath = useCallback(
    (path: string, signal: AbortSignal) =>
      getPreviewAsset(path, PREVIEW_MAX_DIMENSION, {
        signal,
      }),
    []
  );

  // Load preview first, then full-resolution pixels on demand.
  useEffect(() => {
    if (!currentImagePath) {
      fullAuthorizationRef.current = null;
      activeWorkAbortControllerRef.current?.abort();
      activeWorkAbortControllerRef.current = null;
      setPreviewAsset(null);
      setFullAsset(null);
      setMetadataLoadState(EMPTY_METADATA_LOAD_STATE);
      setIsFullResolutionReady(false);
      setFullLoadFailed(false);
      setPreviewDisplayFailed(false);
      setTileLoadFailed(false);
      setIsLoading(false);
      imageDisplayErrorRef.current = null;
      fullResolutionSafetyMessageRef.current = null;
      return;
    }

    let cancelled = false;
    fullAuthorizationRef.current = null;
    let previewSettled = false;
    let previewFallbackTimer: number | null = null;
    const currentWorkAbortController = new AbortController();
    activeWorkAbortControllerRef.current?.abort();
    activeWorkAbortControllerRef.current = currentWorkAbortController;
    const requestId = activeRequestIdRef.current + 1;
    activeRequestIdRef.current = requestId;
    fullLoadKeyRef.current = null;

    setPreviewAsset(null);
    setFullAsset(null);
    setMetadataLoadState({
      path: currentImagePath,
      metadata: null,
      resolved: false,
    });
    setIsFullResolutionReady(false);
    setFullLoadFailed(false);
    setPreviewDisplayFailed(false);
    setTileLoadFailed(false);
    setIsLoading(true);
    imageDisplayErrorRef.current = null;
    fullResolutionSafetyMessageRef.current = null;

    const isCurrentRequest = () => !cancelled && isActiveRequest(requestId);
    const loadCurrentMetadata = async (): Promise<ImageMetadata | null> => {
      try {
        const imageMetadata = await loadMetadataForPath(
          currentImagePath,
          requestId,
          currentWorkAbortController.signal
        );
        if (isCurrentRequest()) {
          fullAuthorizationRef.current = {
            path: currentImagePath,
            requestId,
            metadata: imageMetadata,
            cacheBuster,
          };
          setMetadataLoadState({
            path: currentImagePath,
            metadata: imageMetadata,
            resolved: true,
          });
          recordImageCodecTelemetry(
            currentImagePath,
            imageMetadata.codec_backend ?? 'unsupported',
            imageMetadata.native_decode_supported ?? false
          );
        }
        return imageMetadata;
      } catch (err) {
        if (!isAbortError(err)) {
          console.warn('Failed to read image metadata:', err);
        }
        if (isCurrentRequest()) {
          setMetadataLoadState({
            path: currentImagePath,
            metadata: null,
            resolved: true,
          });
        }
        return null;
      }
    };

    const getInitialRenderPlan = (imageMetadata: ImageMetadata | null) => {
      const { zoomMode: currentZoomMode, zoomLevel: currentZoomLevel } = zoomStateRef.current;
      const viewerSnapshot = useViewerStore.getState();
      const isTileCandidate = isTiledRendererCandidate(imageMetadata, currentImagePath);
      const shouldUseTiles =
        isTileCandidate &&
        shouldUseTiledRenderer({
          metadata: imageMetadata,
          filePath: currentImagePath,
          zoomMode: currentZoomMode,
          zoomLevel: currentZoomLevel,
          rotation: viewerSnapshot.rotation,
          isCropMode: viewerSnapshot.isCropMode,
          hasPendingCropPreview: Boolean(viewerSnapshot.pendingCropPreview),
        });
      const shouldDeferFull = shouldDeferFullResolutionForTiledCandidate({
        metadata: imageMetadata,
        filePath: currentImagePath,
        zoomMode: currentZoomMode,
        zoomLevel: currentZoomLevel,
        rotation: viewerSnapshot.rotation,
        isCropMode: viewerSnapshot.isCropMode,
        hasPendingCropPreview: Boolean(viewerSnapshot.pendingCropPreview),
      });
      const shouldRequestFull =
        !shouldUseTiles &&
        !shouldDeferFull &&
        shouldLoadFullResolutionImmediately(
          imageMetadata,
          currentZoomMode,
          currentZoomLevel,
          PREVIEW_MAX_DIMENSION
        );

      return { shouldDeferFull, shouldRequestFull, shouldUseTiles };
    };

    const queueInitialFullLoad = (shouldRequestFull: boolean) => {
      if (!shouldRequestFull || !isCurrentRequest()) {
        return;
      }

      ensureFullResolutionLoaded(currentImagePath, requestId, currentWorkAbortController.signal);
    };

    const clearPreviewFallbackTimer = () => {
      if (previewFallbackTimer == null) {
        return;
      }

      window.clearTimeout(previewFallbackTimer);
      previewFallbackTimer = null;
    };

    const queuePreviewFallbackFullLoad = (
      imageMetadata: ImageMetadata | null,
      shouldUseTiles: boolean,
      shouldDeferFull: boolean
    ) => {
      if (shouldUseTiles || shouldDeferFull || !canRequestFullResolutionSafely(imageMetadata)) {
        return;
      }

      clearPreviewFallbackTimer();
      previewFallbackTimer = window.setTimeout(() => {
        previewFallbackTimer = null;
        if (previewSettled || !isCurrentRequest()) {
          return;
        }

        ensureFullResolutionLoaded(currentImagePath, requestId, currentWorkAbortController.signal);
      }, PREVIEW_STALL_FULL_RESOLUTION_DELAY_MS);
    };

    // Native previews are bounded generated assets. Start them beside metadata; only
    // fallback to the source image after metadata has established its safe render plan.
    const earlyPreview = loadPreviewForPath(currentImagePath, currentWorkAbortController.signal);
    void earlyPreview.then(
      (preview) => {
        if (isCurrentRequest()) {
          previewSettled = true;
          clearPreviewFallbackTimer();
          setPreviewAsset({ path: currentImagePath, url: preview, requestId });
        }
      },
      () => undefined
    );

    const loadCurrentPreview = async (
      shouldUseTiles: boolean,
      imageMetadata: ImageMetadata | null
    ) => {
      try {
        await earlyPreview;
      } catch (err) {
        if (isAbortError(err)) {
          return;
        }
        previewSettled = true;
        clearPreviewFallbackTimer();
        console.error('Failed to load preview image:', err);
        if (!imageMetadata && isCurrentRequest()) {
          setIsLoading(false);
          setImageDisplayError('Could not validate image metadata for safe fallback.');
          return;
        }
        if (shouldUseTiles && isCurrentRequest()) {
          setIsLoading(false);
          return;
        }
        if (
          !shouldUseTiles &&
          isCurrentRequest() &&
          !canRequestFullResolutionSafely(imageMetadata)
        ) {
          blockUnsafeFullResolutionLoad(imageMetadata);
          return;
        }
        if (!shouldUseTiles && isCurrentRequest()) {
          ensureFullResolutionLoaded(
            currentImagePath,
            requestId,
            currentWorkAbortController.signal
          );
        }
        return;
      }
    };

    const loadImage = async () => {
      const imageMetadata = await loadCurrentMetadata();
      const { shouldDeferFull, shouldRequestFull, shouldUseTiles } =
        getInitialRenderPlan(imageMetadata);
      queueInitialFullLoad(shouldRequestFull);
      if (!shouldRequestFull && !previewSettled) {
        queuePreviewFallbackFullLoad(imageMetadata, shouldUseTiles, shouldDeferFull);
      }
      await loadCurrentPreview(shouldUseTiles, imageMetadata);
    };

    void loadImage();

    return () => {
      cancelled = true;
      clearPreviewFallbackTimer();
      currentWorkAbortController.abort();
      if (activeWorkAbortControllerRef.current === currentWorkAbortController) {
        activeWorkAbortControllerRef.current = null;
      }
    };
  }, [
    cacheBuster,
    currentImagePath,
    ensureFullResolutionLoaded,
    isActiveRequest,
    blockUnsafeFullResolutionLoad,
    loadMetadataForPath,
    loadPreviewForPath,
    setImageDisplayError,
  ]);

  useEffect(() => {
    if (!currentImagePath || isFullResolutionReady) {
      return;
    }

    if (!shouldRequestFullResolution(zoomMode, zoomLevel)) {
      clearFullResolutionSafetyMessage();
      return;
    }

    if (!isMetadataResolved) {
      return;
    }

    if (
      !tileLoadFailed &&
      shouldUseTiledRenderer({
        metadata,
        filePath: currentImagePath,
        zoomMode,
        zoomLevel,
        rotation,
        isCropMode,
        hasPendingCropPreview: Boolean(pendingCropPreview),
      })
    ) {
      return;
    }

    if (
      shouldDeferFullResolutionForTiledCandidate({
        metadata,
        filePath: currentImagePath,
        zoomMode,
        zoomLevel,
        rotation,
        isCropMode,
        hasPendingCropPreview: Boolean(pendingCropPreview),
      })
    ) {
      return;
    }

    if (blockUnsafeFullResolutionLoad(metadata)) {
      return;
    }

    ensureFullResolutionLoaded(
      currentImagePath,
      activeRequestIdRef.current,
      activeWorkAbortControllerRef.current?.signal
    );
  }, [
    currentImagePath,
    clearFullResolutionSafetyMessage,
    ensureFullResolutionLoaded,
    isCropMode,
    isFullResolutionReady,
    isMetadataResolved,
    blockUnsafeFullResolutionLoad,
    metadata,
    pendingCropPreview,
    rotation,
    tileLoadFailed,
    zoomLevel,
    zoomMode,
  ]);

  useEffect(() => {
    const previousIndex = previousIndexRef.current;
    if (previousIndex == null || currentIndex < 0) {
      navigationDirectionRef.current = 'idle';
    } else if (currentIndex > previousIndex) {
      navigationDirectionRef.current = 'forward';
    } else if (currentIndex < previousIndex) {
      navigationDirectionRef.current = 'backward';
    }

    previousIndexRef.current = currentIndex >= 0 ? currentIndex : null;
  }, [currentIndex]);

  useEffect(() => {
    trimImageAssetCache(cacheRetentionPaths, Number.POSITIVE_INFINITY, { pruneMissing: true });
    pruneThumbnailsNotIn(cacheRetentionPaths);
  }, [cacheRetentionPaths]);

  // Preload adjacent images
  useEffect(() => {
    if (images.length === 0 || currentIndex < 0 || currentIndex >= images.length) return;

    let cancelled = false;
    const preloadAbortController = new AbortController();
    const { keepIndices, preloadIndices, leadingIndices } = getAdjacentPreloadPlan(
      currentIndex,
      images.length,
      navigationDirectionRef.current,
      performanceProfile.adjacentPreviousImages,
      performanceProfile.adjacentNextImages
    );
    const keepSet = new Set(currentImagePath ? [currentImagePath] : []);
    for (const index of keepIndices) {
      const image = images[index];
      if (image) {
        keepSet.add(image.path);
      }
    }
    setPreviewRetentionWindow(keepSet);
    trimFullImageAssetCache(keepSet, performanceProfile.maxFullAssetEntries);
    const scheduledLoadGeneration = loadGeneration;
    const canStore = () =>
      !cancelled &&
      !preloadAbortController.signal.aborted &&
      isMountedRef.current &&
      useViewerStore.getState().loadGeneration === scheduledLoadGeneration;

    // Debounce preloading so quick scanning does not flood cache requests.
    const timer = window.setTimeout(() => {
      if (!canStore()) {
        return;
      }

      const preloadPromises = preloadIndices
        .map((index) => images[index]?.path)
        .map((path, listIndex) => ({ path, index: preloadIndices[listIndex] }))
        .filter(
          (entry): entry is { path: string; index: number } =>
            Boolean(entry.path) && entry.path !== currentImagePath
        )
        .map(({ path, index }) => {
          const priority = leadingIndices.has(index)
            ? IMAGE_WORK_PRIORITY.adjacentDirectional
            : IMAGE_WORK_PRIORITY.backgroundPreload;
          // Historical dimensions cannot authorize another source decode after a file
          // was replaced outside the app. Speculative work stays on bounded previews.
          const preloadPromise = preloadPreviewAsset(path, PREVIEW_MAX_DIMENSION, {
            canStore,
            signal: preloadAbortController.signal,
            priority,
          });

          return preloadPromise.catch(() => {
            // Ignore preload failures
          });
        });

      void Promise.allSettled(preloadPromises).then(() => {
        if (!canStore()) {
          return;
        }

        trimImageAssetCache(keepSet, performanceProfile.maxFullAssetEntries, {
          pruneMissing: true,
          pruneMissingPaths: cacheRetentionPaths,
          cancelOutsidePaths: cacheRetentionPaths,
        });
      });
    }, NAVIGATION_CACHE_PRELOAD_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      preloadAbortController.abort();
      window.clearTimeout(timer);
    };
  }, [
    cacheRetentionPaths,
    currentImagePath,
    currentIndex,
    images,
    loadGeneration,
    performanceProfile,
  ]);

  const previewSrc = previewAsset?.url ?? '';
  const effectivePreviewSrc = previewDisplayFailed ? '' : previewSrc;
  const fullSrc = fullAsset?.url ?? '';
  const fullFallbackSrc = fullLoadFailed ? '' : fullSrc;
  const isTiledRendererActive =
    !tileLoadFailed &&
    shouldUseTiledRenderer({
      metadata,
      filePath: currentImagePath,
      zoomMode,
      zoomLevel,
      rotation,
      isCropMode,
      hasPendingCropPreview: Boolean(pendingCropPreview),
    });
  const imageSrc = isTiledRendererActive
    ? effectivePreviewSrc
    : isFullResolutionReady
      ? fullSrc
      : effectivePreviewSrc || fullFallbackSrc;
  const isImageLoading = isLoading && !effectivePreviewSrc && !isFullResolutionReady;

  useEffect(() => {
    if (!currentImagePath) {
      return;
    }
    if (isFullResolutionReady || isTiledRendererActive) {
      releaseRetainedPreviewHandle(currentImagePath);
    }
  }, [currentImagePath, isFullResolutionReady, isTiledRendererActive]);

  useEffect(() => {
    if (!currentImagePath || !imageSrc) {
      return;
    }

    const visibleSourcePath =
      imageSrc === fullSrc
        ? (fullAsset?.path ?? null)
        : imageSrc === previewSrc
          ? (previewAsset?.path ?? null)
          : imageSrc === fullFallbackSrc
            ? (fullAsset?.path ?? null)
            : null;

    if (visibleSourcePath !== currentImagePath) {
      return;
    }

    recordVisibleImageSourceUpdatedTelemetry(currentImagePath);
  }, [currentImagePath, fullAsset, fullFallbackSrc, fullSrc, imageSrc, previewAsset, previewSrc]);

  useEffect(() => {
    if (
      !previewDisplayFailed ||
      !currentImagePath ||
      !isMetadataResolved ||
      fullSrc ||
      isFullResolutionReady ||
      fullLoadFailed
    )
      return;
    if (!metadata) {
      setIsLoading(false);
      setImageDisplayError('Could not validate image metadata for safe fallback.');
      return;
    }
    const renderInput = {
      metadata,
      filePath: currentImagePath,
      zoomMode,
      zoomLevel,
      rotation,
      isCropMode,
      hasPendingCropPreview: Boolean(pendingCropPreview),
    };
    if (!tileLoadFailed && shouldUseTiledRenderer(renderInput)) return;
    // A working bounded preview can defer source decoding at low zoom. Once that
    // preview fails, use a freshly verified safe source if no tile renderer can paint.
    if (blockUnsafeFullResolutionLoad(metadata)) return;
    ensureFullResolutionLoaded(
      currentImagePath,
      activeRequestIdRef.current,
      activeWorkAbortControllerRef.current?.signal
    );
  }, [
    previewDisplayFailed,
    currentImagePath,
    isMetadataResolved,
    metadata,
    fullSrc,
    isFullResolutionReady,
    fullLoadFailed,
    zoomMode,
    zoomLevel,
    rotation,
    isCropMode,
    pendingCropPreview,
    tileLoadFailed,
    blockUnsafeFullResolutionLoad,
    ensureFullResolutionLoaded,
    setImageDisplayError,
  ]);

  const isCurrentImageEvent = useCallback(
    (event: SyntheticEvent<HTMLImageElement>) =>
      event.currentTarget.dataset.imageRequestId === String(activeRequestIdRef.current) &&
      useViewerStore.getState().currentImagePath === currentImagePath &&
      useViewerStore.getState().cacheBuster === cacheBuster,
    [currentImagePath, cacheBuster]
  );

  const handleFullResolutionLoad = useCallback(
    (loadedPath = fullAsset?.path ?? null) => {
      if (
        loadedPath !== currentImagePath ||
        fullAsset?.requestId !== activeRequestIdRef.current ||
        useViewerStore.getState().currentImagePath !== currentImagePath
      ) {
        return;
      }

      setFullLoadFailed(false);
      setIsFullResolutionReady(true);
      setIsLoading(false);
      if (loadedPath) {
        recordFullResolutionReadyTelemetry(loadedPath);
      }
      clearImageDisplayError();
    },
    [clearImageDisplayError, currentImagePath, fullAsset?.path, fullAsset?.requestId]
  );

  const handleFullResolutionError = useCallback(() => {
    if (
      fullAsset?.path !== currentImagePath ||
      fullAsset?.requestId !== activeRequestIdRef.current ||
      useViewerStore.getState().currentImagePath !== currentImagePath
    )
      return;
    setFullLoadFailed(true);
    setIsFullResolutionReady(false);
    setIsLoading(false);

    if ((!previewSrc || previewDisplayFailed) && currentImagePath) {
      setImageDisplayError(`Could not display image: ${currentImagePath}`);
    }
  }, [currentImagePath, fullAsset, previewDisplayFailed, previewSrc, setImageDisplayError]);

  const handleImageLoad = useCallback(
    (event: SyntheticEvent<HTMLImageElement>) => {
      if (!isCurrentImageEvent(event)) return;
      if (fullSrc && event.currentTarget.getAttribute('src') === fullSrc) {
        handleFullResolutionLoad(fullAsset?.path ?? null);
        return;
      }

      if (previewAsset?.path !== currentImagePath || !previewAsset?.path) {
        return;
      }

      setIsLoading(false);
      setPreviewDisplayFailed(false);
      recordPreviewVisibleTelemetry(previewAsset.path);
      if (imageDisplayErrorRef.current !== fullResolutionSafetyMessageRef.current) {
        clearImageDisplayError();
      }
    },
    [
      clearImageDisplayError,
      currentImagePath,
      fullAsset?.path,
      fullSrc,
      handleFullResolutionLoad,
      isCurrentImageEvent,
      previewAsset,
    ]
  );

  const handleImageError = useCallback(
    (event: SyntheticEvent<HTMLImageElement>) => {
      if (!isCurrentImageEvent(event)) return;
      if (fullSrc && event.currentTarget.getAttribute('src') === fullSrc) {
        handleFullResolutionError();
        return;
      }

      if (currentImagePath && fullSrc && !fullLoadFailed) {
        setPreviewDisplayFailed(true);
        setIsLoading(true);
        return;
      }

      if (currentImagePath && previewSrc && !isFullResolutionReady && !fullLoadFailed) {
        setPreviewDisplayFailed(true);
        setIsLoading(true);
        return;
      }

      setIsLoading(false);
      setPreviewDisplayFailed(true);
      if (currentImagePath) {
        setImageDisplayError(`Could not display image: ${currentImagePath}`);
      }
    },
    [
      currentImagePath,
      isCurrentImageEvent,
      fullLoadFailed,
      fullSrc,
      handleFullResolutionError,
      isFullResolutionReady,
      previewSrc,
      setImageDisplayError,
    ]
  );

  const handleTiledPreviewLoad = useCallback(() => {
    if (
      previewAsset?.path !== currentImagePath ||
      !previewAsset?.path ||
      previewAsset.requestId !== activeRequestIdRef.current ||
      useViewerStore.getState().currentImagePath !== currentImagePath
    ) {
      return;
    }

    setIsLoading(false);
    setPreviewDisplayFailed(false);
    recordPreviewVisibleTelemetry(previewAsset.path);
    if (imageDisplayErrorRef.current !== fullResolutionSafetyMessageRef.current) {
      clearImageDisplayError();
    }
  }, [clearImageDisplayError, currentImagePath, previewAsset]);

  const handleTiledPreviewError = useCallback(() => {
    if (
      previewAsset?.path !== currentImagePath ||
      previewAsset?.requestId !== activeRequestIdRef.current ||
      useViewerStore.getState().currentImagePath !== currentImagePath
    )
      return;
    setPreviewDisplayFailed(true);
    setIsLoading(false);
  }, [currentImagePath, previewAsset]);

  const handleTileLoadError = useCallback(() => {
    const authorization = fullAuthorizationRef.current;
    if (
      !currentImagePath ||
      authorization?.metadata !== metadata ||
      authorization?.requestId !== activeRequestIdRef.current ||
      useViewerStore.getState().currentImagePath !== currentImagePath
    ) {
      return;
    }

    setTileLoadFailed(true);
    if (blockUnsafeFullResolutionLoad(metadata)) {
      return;
    }

    ensureFullResolutionLoaded(
      currentImagePath,
      activeRequestIdRef.current,
      activeWorkAbortControllerRef.current?.signal
    );
  }, [blockUnsafeFullResolutionLoad, currentImagePath, ensureFullResolutionLoaded, metadata]);

  const shouldPreloadFullImage =
    !isTiledRendererActive &&
    Boolean(fullSrc) &&
    Boolean(effectivePreviewSrc) &&
    !isFullResolutionReady &&
    !fullLoadFailed;

  const isVirtualNavigationEnabled =
    Boolean(onVirtualNavNext && onVirtualNavPrev) &&
    !isCropMode &&
    !pendingCropPreview &&
    !isDragging &&
    zoomMode !== 'actual' &&
    zoomMode !== 'custom' &&
    zoomLevel <= 1;

  const clearVirtualNavGesture = useCallback(() => {
    virtualNavPointerStartRef.current = null;
    lastVirtualNavTapRef.current = null;
  }, []);

  useEffect(() => {
    window.addEventListener(CANCEL_CANVAS_DRAG_EVENT, clearVirtualNavGesture);
    return () => {
      window.removeEventListener(CANCEL_CANVAS_DRAG_EVENT, clearVirtualNavGesture);
    };
  }, [clearVirtualNavGesture]);

  const handleVirtualNavPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!isVirtualNavigationEnabled || event.pointerType !== 'touch') {
        virtualNavPointerStartRef.current = null;
        lastVirtualNavTapRef.current = null;
        suppressNextDoubleClickUntilRef.current = 0;
        return;
      }

      virtualNavPointerStartRef.current = {
        pointerId: event.pointerId,
        x: event.clientX,
        y: event.clientY,
      };
    },
    [isVirtualNavigationEnabled]
  );

  const handleVirtualNavPointerUp = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!isVirtualNavigationEnabled || event.pointerType !== 'touch') {
        lastVirtualNavTapRef.current = null;
        return;
      }

      const start = virtualNavPointerStartRef.current;
      virtualNavPointerStartRef.current = null;
      if (!start || start.pointerId !== event.pointerId) {
        lastVirtualNavTapRef.current = null;
        return;
      }

      const moveDistance = Math.hypot(event.clientX - start.x, event.clientY - start.y);
      if (moveDistance > VIRTUAL_NAV_MAX_MOVE_PX) {
        lastVirtualNavTapRef.current = null;
        return;
      }

      const now = event.timeStamp;
      const lastTap = lastVirtualNavTapRef.current;
      lastVirtualNavTapRef.current = {
        time: now,
        x: event.clientX,
        y: event.clientY,
      };

      if (
        !lastTap ||
        now - lastTap.time > VIRTUAL_NAV_DOUBLE_TAP_MS ||
        Math.hypot(event.clientX - lastTap.x, event.clientY - lastTap.y) >
          VIRTUAL_NAV_MAX_TAP_DISTANCE_PX
      ) {
        return;
      }

      const container = containerRef.current;
      if (!container) {
        return;
      }

      const { left, width } = container.getBoundingClientRect();
      const isLeftZone = event.clientX < left + width / 2;
      if (isLeftZone) {
        onVirtualNavPrev?.();
      } else {
        onVirtualNavNext?.();
      }

      suppressNextDoubleClickUntilRef.current = Date.now() + VIRTUAL_NAV_DOUBLE_CLICK_SUPPRESS_MS;
      lastVirtualNavTapRef.current = null;
      event.preventDefault();
      event.stopPropagation();
    },
    [isVirtualNavigationEnabled, onVirtualNavNext, onVirtualNavPrev]
  );

  const handleVirtualNavDoubleClick = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    if (Date.now() > suppressNextDoubleClickUntilRef.current) {
      suppressNextDoubleClickUntilRef.current = 0;
      return;
    }

    suppressNextDoubleClickUntilRef.current = 0;
    event.preventDefault();
    event.stopPropagation();
  }, []);

  const hasActiveAnalysisHud = useViewerAnalysisStore(
    (state) =>
      state.showHistogram ||
      state.showFocusPeaking ||
      state.showClippingOverlay ||
      state.showLoupe ||
      state.showLookPreview
  );
  const showLookPreview = useViewerAnalysisStore((state) => state.showLookPreview);
  const needsAnalysisBounds = useViewerAnalysisStore(
    (state) => state.showFocusPeaking || state.showClippingOverlay || state.showLoupe
  );
  const needsLayoutMeasurement =
    !isTiledRendererActive &&
    Boolean(imageSrc) &&
    (isCropMode || needsAnalysisBounds || Boolean(pendingCropPreview));

  const updateImageBounds = useCallback(() => {
    if (!needsLayoutMeasurement) {
      return;
    }
    const container = containerRef.current;
    const image = imgRef.current;
    if (!container || !image) {
      setImageBounds((prev) => (prev === null ? prev : null));
      setCropPreviewLayout((prev) => (prev === null ? prev : null));
      return;
    }

    const containerRect = container.getBoundingClientRect();
    const imageRect = image.getBoundingClientRect();
    const renderedBounds = getRenderedImageBounds({
      containerRect,
      image,
      imageRect,
      metadata,
      zoomMode,
      rotation,
    });
    const nextCropPreviewLayout = getCropPreviewLayout({
      containerRect,
      imageRect,
      renderedBounds,
      rotation,
    });
    setImageBounds((prev) =>
      prev &&
      prev.left === renderedBounds.left &&
      prev.top === renderedBounds.top &&
      prev.width === renderedBounds.width &&
      prev.height === renderedBounds.height
        ? prev
        : renderedBounds
    );
    setCropPreviewLayout((prev) =>
      prev &&
      prev.elementWidth === nextCropPreviewLayout.elementWidth &&
      prev.elementHeight === nextCropPreviewLayout.elementHeight &&
      prev.offsetLeftInElement === nextCropPreviewLayout.offsetLeftInElement &&
      prev.offsetTopInElement === nextCropPreviewLayout.offsetTopInElement &&
      prev.renderedWidth === nextCropPreviewLayout.renderedWidth &&
      prev.renderedHeight === nextCropPreviewLayout.renderedHeight
        ? prev
        : nextCropPreviewLayout
    );
  }, [metadata, needsLayoutMeasurement, rotation, zoomMode]);

  const updateImageBoundsRef = useRef(updateImageBounds);
  updateImageBoundsRef.current = updateImageBounds;

  useEffect(() => {
    if (!needsLayoutMeasurement) {
      return;
    }
    const handleResize = () => {
      updateImageBoundsRef.current();
    };
    window.addEventListener('resize', handleResize);
    const resizeObserver =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(handleResize) : null;
    if (resizeObserver) {
      if (containerRef.current) {
        resizeObserver.observe(containerRef.current);
      }
      if (imgRef.current) {
        resizeObserver.observe(imgRef.current);
      }
    }
    return () => {
      window.removeEventListener('resize', handleResize);
      resizeObserver?.disconnect();
    };
  }, [currentImagePath, imageSrc, isTiledRendererActive, needsLayoutMeasurement]);

  useEffect(() => {
    if (!needsLayoutMeasurement) {
      return;
    }
    updateImageBounds();
  }, [
    updateImageBounds,
    needsLayoutMeasurement,
    currentImagePath,
    imageSrc,
    isTiledRendererActive,
    zoomMode,
    zoomLevel,
    panX,
    panY,
    rotation,
    pendingCropPreview,
    isCropMode,
  ]);
  const lookAdjustments = useViewerAnalysisStore((state) => state.lookAdjustments);
  const lookPreviewFilter = useMemo(
    () => buildLookPreviewFilter(lookAdjustments),
    [lookAdjustments]
  );

  const containerClasses = [
    'image-canvas',
    isDragging ? 'dragging' : '',
    zoomMode === 'actual' || zoomMode === 'custom' ? 'zoomable' : '',
  ]
    .filter(Boolean)
    .join(' ');
  const baseImageStyle = getImageStyle({
    zoomMode,
    panX,
    panY,
    rotation,
    zoomLevel,
    isFullResolutionReady,
    metadata,
    pendingCropPreview,
    cropPreviewLayout,
    isCropMode,
  });
  const imageStyle = lookPreviewFilter
    ? { ...baseImageStyle, filter: lookPreviewFilter }
    : baseImageStyle;

  if (!currentImagePath) return null;

  return (
    <div
      ref={containerRef}
      className={containerClasses}
      onMouseDown={handleMouseDown}
      onMouseMove={handleMouseMove}
      onMouseUp={handleMouseUp}
      onMouseLeave={handleMouseUp}
      onPointerDown={handleVirtualNavPointerDown}
      onPointerUp={handleVirtualNavPointerUp}
      onPointerCancel={clearVirtualNavGesture}
      onDoubleClick={handleVirtualNavDoubleClick}
      onWheel={handleWheel}
    >
      {isTiledRendererActive && metadata && (
        <TiledImageRenderer
          key={`${currentImagePath}::${metadata.file_size_bytes}::${metadata.width}::${metadata.height}::${cacheBuster}`}
          cacheBuster={cacheBuster}
          containerRef={containerRef}
          filePath={currentImagePath}
          metadata={metadata}
          previewSrc={effectivePreviewSrc}
          zoomMode={zoomMode}
          zoomLevel={zoomLevel}
          panX={panX}
          panY={panY}
          lookPreviewFilter={lookPreviewFilter}
          performanceMode={performanceMode}
          onPreviewLoad={handleTiledPreviewLoad}
          onPreviewError={handleTiledPreviewError}
          onTileError={handleTileLoadError}
        />
      )}
      {!isTiledRendererActive && imageSrc && (
        <img
          key={`${currentImagePath}::${imageSrc === fullSrc ? fullAsset?.requestId : previewAsset?.requestId}`}
          data-image-request-id={
            imageSrc === fullSrc ? fullAsset?.requestId : previewAsset?.requestId
          }
          data-active-viewer-image="true"
          ref={imgRef}
          src={
            !animation.isPlaying && animation.pausedFrameSrc ? animation.pausedFrameSrc : imageSrc
          }
          alt=""
          crossOrigin="anonymous"
          className={`${zoomMode} ${isImageLoading ? 'loading' : ''}`}
          decoding="async"
          style={imageStyle}
          onLoad={(event) => {
            handleImageLoad(event);
            updateImageBounds();
          }}
          onError={handleImageError}
          draggable={false}
        />
      )}
      {!isTiledRendererActive &&
        !isCropMode &&
        animation.isAnimated &&
        animation.frameCount > 1 && (
          <AnimationControls
            frameCount={animation.frameCount}
            currentFrame={animation.currentFrame}
            isPlaying={animation.isPlaying}
            isLoadingFrame={animation.isLoadingFrame}
            onTogglePlayPause={animation.togglePlayPause}
            onStepPrev={animation.stepPrev}
            onStepNext={animation.stepNext}
            onSeekFrame={animation.seekFrame}
          />
        )}
      {shouldPreloadFullImage && (
        <img
          key={`${fullSrc}::${fullAsset?.requestId}`}
          data-image-request-id={fullAsset?.requestId}
          src={fullSrc}
          alt=""
          crossOrigin="anonymous"
          className="image-full-loader"
          decoding="async"
          onLoad={() => handleFullResolutionLoad(fullAsset?.path ?? null)}
          onError={handleFullResolutionError}
          aria-hidden="true"
          draggable={false}
        />
      )}
      {!isTiledRendererActive && isCropMode && cropRect && rotation === 0 && imageBounds && (
        <CropOverlay imageBounds={imageBounds} cropRect={cropRect} />
      )}
      {(!isTiledRendererActive ? hasActiveAnalysisHud : showLookPreview) &&
        !isCropMode &&
        (Boolean(imageSrc) || isTiledRendererActive) && (
          <Suspense fallback={null}>
            <ViewerAnalysisHud
              imgRef={imgRef}
              containerRef={containerRef}
              imageBounds={imageBounds}
              imageKey={`${currentImagePath}::${imageSrc}`}
              rotation={rotation}
              isTiledRendererActive={isTiledRendererActive}
            />
          </Suspense>
        )}
    </div>
  );
}
