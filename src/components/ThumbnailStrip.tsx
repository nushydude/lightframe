import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type UIEvent,
  type WheelEvent,
} from 'react';
import { useViewerStore } from '../state/viewerStore';
import { useShallow } from 'zustand/react/shallow';
import {
  evictThumbnailsExcept,
  getCachedThumbnail,
  preloadThumbnails,
} from '../services/thumbnailCache';
import { useThumbnailRefreshSignal } from '../hooks/useThumbnailRefreshSignal';
import { useBurstGrouping } from '../hooks/useBurstAnalysis';

const THUMBNAIL_ITEM_SIZE = 70;
const THUMBNAIL_ITEM_GAP = 8;
const THUMBNAIL_ITEM_PITCH = THUMBNAIL_ITEM_SIZE + THUMBNAIL_ITEM_GAP;
const THUMBNAIL_STRIP_PADDING = 12;
const THUMBNAIL_OVERSCAN_ITEMS = 8;
const FALLBACK_VISIBLE_CAPACITY = 12;

type VirtualMetrics = {
  containerWidth: number;
  startIndex: number;
  endIndex: number;
};

function getTargetScrollLeft(currentIndex: number, containerWidth: number, maxScrollLeft: number) {
  if (currentIndex < 0) return 0;

  const viewportWidth =
    containerWidth > 0 ? containerWidth : FALLBACK_VISIBLE_CAPACITY * THUMBNAIL_ITEM_PITCH;
  const itemLeft = THUMBNAIL_STRIP_PADDING + currentIndex * THUMBNAIL_ITEM_PITCH;
  const targetLeft = itemLeft - (viewportWidth - THUMBNAIL_ITEM_SIZE) / 2;
  return Math.max(0, Math.min(targetLeft, maxScrollLeft));
}

function getStripWidth(containerWidth: number, imageCount: number): number {
  return Math.max(
    containerWidth,
    THUMBNAIL_STRIP_PADDING * 2 +
      Math.max(0, imageCount * THUMBNAIL_ITEM_PITCH - THUMBNAIL_ITEM_GAP)
  );
}

function getVirtualMetrics(
  scrollLeft: number,
  containerWidth: number,
  imageCount: number
): VirtualMetrics {
  const visibleCapacity =
    containerWidth > 0
      ? Math.ceil(containerWidth / THUMBNAIL_ITEM_PITCH)
      : FALLBACK_VISIBLE_CAPACITY;
  const startIndex = Math.max(
    0,
    Math.floor(Math.max(0, scrollLeft - THUMBNAIL_STRIP_PADDING) / THUMBNAIL_ITEM_PITCH) -
      THUMBNAIL_OVERSCAN_ITEMS
  );

  return {
    containerWidth,
    startIndex,
    endIndex: Math.min(imageCount, startIndex + visibleCapacity + THUMBNAIL_OVERSCAN_ITEMS * 2),
  };
}

function virtualMetricsEqual(left: VirtualMetrics, right: VirtualMetrics) {
  return (
    left.containerWidth === right.containerWidth &&
    left.startIndex === right.startIndex &&
    left.endIndex === right.endIndex
  );
}

function getCurrentIndexWindow(
  currentIndex: number,
  containerWidth: number,
  imageCount: number
): { scrollLeft: number; metrics: VirtualMetrics } {
  const maxScrollLeft = Math.max(0, getStripWidth(containerWidth, imageCount) - containerWidth);
  const scrollLeft = getTargetScrollLeft(currentIndex, containerWidth, maxScrollLeft);

  return {
    scrollLeft,
    metrics: getVirtualMetrics(scrollLeft, containerWidth, imageCount),
  };
}

/**
 * A high-performance horizontal strip of thumbnails for quick navigation.
 * Renders the scrolled viewport instead of the whole folder.
 */
// fallow-ignore-next-line complexity -- preserve the v8.7.5 thumbnail navigation orchestration during rollback
export function ThumbnailStrip() {
  const { images, currentIndex, setCurrentIndex } = useViewerStore(
    useShallow((state) => ({
      images: state.images,
      currentIndex: state.currentIndex,
      setCurrentIndex: state.setCurrentIndex,
    }))
  );
  const thumbnailOwnerRef = useRef(Symbol('thumbnail-strip'));
  const containerRef = useRef<HTMLDivElement>(null);
  const scrollRafRef = useRef<number | null>(null);
  const rafTokenRef = useRef(0);
  const isMountedRef = useRef(true);
  const pendingKeyboardFocusRef = useRef(false);
  const initialWindow = getCurrentIndexWindow(currentIndex, 0, images.length);
  const pendingScrollLeftRef = useRef(initialWindow.scrollLeft);
  const virtualMetricsRef = useRef(initialWindow.metrics);
  const metricsImagesRef = useRef(images);
  const hasSyncedInitialScrollRef = useRef(false);
  const { handleThumbnailLoaded, isThumbnailConsumerActive } = useThumbnailRefreshSignal();
  const {
    enabled: burstEnabled,
    groupByPath: burstGroupByPath,
    sharpestPaths: burstSharpestPaths,
  } = useBurstGrouping();

  const [virtualMetrics, setVirtualMetrics] = useState<VirtualMetrics>(virtualMetricsRef.current);
  const renderMetrics =
    metricsImagesRef.current === images
      ? virtualMetrics
      : getCurrentIndexWindow(currentIndex, virtualMetrics.containerWidth, images.length).metrics;
  const { containerWidth, startIndex, endIndex } = renderMetrics;
  const visibleImages = useMemo(
    () => images.slice(startIndex, endIndex),
    [endIndex, images, startIndex]
  );

  const commitVirtualMetrics = useCallback(
    (nextScrollLeft: number, nextContainerWidth = virtualMetricsRef.current.containerWidth) => {
      const nextMetrics = getVirtualMetrics(nextScrollLeft, nextContainerWidth, images.length);
      metricsImagesRef.current = images;
      if (virtualMetricsEqual(virtualMetricsRef.current, nextMetrics)) {
        return;
      }

      virtualMetricsRef.current = nextMetrics;
      setVirtualMetrics(nextMetrics);
    },
    [images]
  );

  const cancelScheduledVirtualMetrics = useCallback(() => {
    rafTokenRef.current += 1;
    if (scrollRafRef.current !== null) {
      window.cancelAnimationFrame(scrollRafRef.current);
      scrollRafRef.current = null;
    }
  }, []);

  const scheduleVirtualMetricsUpdate = useCallback(
    (nextScrollLeft: number, nextContainerWidth = virtualMetricsRef.current.containerWidth) => {
      pendingScrollLeftRef.current = nextScrollLeft;
      if (scrollRafRef.current !== null) return;

      const scheduledToken = rafTokenRef.current;
      const scheduledImages = images;
      scrollRafRef.current = window.requestAnimationFrame(() => {
        scrollRafRef.current = null;
        if (
          !isMountedRef.current ||
          rafTokenRef.current !== scheduledToken ||
          metricsImagesRef.current !== scheduledImages
        ) {
          return;
        }
        commitVirtualMetrics(
          pendingScrollLeftRef.current,
          containerRef.current?.clientWidth ?? nextContainerWidth
        );
      });
    },
    [commitVirtualMetrics, images]
  );

  const syncScrollToCurrentIndex = useCallback(
    (container: HTMLDivElement, nextContainerWidth = container.clientWidth) => {
      const { scrollLeft: nextScrollLeft } = getCurrentIndexWindow(
        currentIndex,
        nextContainerWidth,
        images.length
      );

      container.scrollTo({
        left: nextScrollLeft,
        behavior: 'auto',
      });
      pendingScrollLeftRef.current = nextScrollLeft;
      commitVirtualMetrics(nextScrollLeft, nextContainerWidth);
    },
    [commitVirtualMetrics, currentIndex, images.length]
  );

  useLayoutEffect(() => {
    if (metricsImagesRef.current === images) return;

    cancelScheduledVirtualMetrics();
    const container = containerRef.current;
    const nextContainerWidth = container?.clientWidth ?? virtualMetricsRef.current.containerWidth;
    const { scrollLeft: nextScrollLeft, metrics: nextMetrics } = getCurrentIndexWindow(
      currentIndex,
      nextContainerWidth,
      images.length
    );

    if (container) {
      container.scrollTo({
        left: nextScrollLeft,
        behavior: 'auto',
      });
    }

    pendingScrollLeftRef.current = nextScrollLeft;
    metricsImagesRef.current = images;
    virtualMetricsRef.current = nextMetrics;
    setVirtualMetrics((currentMetrics) =>
      virtualMetricsEqual(currentMetrics, nextMetrics) ? currentMetrics : nextMetrics
    );
  }, [cancelScheduledVirtualMetrics, currentIndex, images]);

  useEffect(() => {
    preloadThumbnails(
      visibleImages.map((image) => ({
        path: image.path,
        sizeBytes: image.size_bytes,
        modifiedAt: image.modified_at,
      })),
      {
        onLoaded: handleThumbnailLoaded,
        isActive: isThumbnailConsumerActive,
      }
    );
    const visiblePaths = visibleImages.map((image) => image.path);
    const firstVisible = Math.max(
      0,
      Math.floor((pendingScrollLeftRef.current - THUMBNAIL_STRIP_PADDING) / THUMBNAIL_ITEM_PITCH)
    );
    const capacity = Math.max(
      1,
      Math.ceil(
        (containerWidth || FALLBACK_VISIBLE_CAPACITY * THUMBNAIL_ITEM_PITCH) / THUMBNAIL_ITEM_PITCH
      ) + 1
    );
    const protectedPaths = new Set(
      images.slice(firstVisible, firstVisible + capacity).map((image) => image.path)
    );
    evictThumbnailsExcept(
      new Set(visiblePaths),
      undefined,
      protectedPaths,
      thumbnailOwnerRef.current
    );
  }, [containerWidth, images, handleThumbnailLoaded, isThumbnailConsumerActive, visibleImages]);

  useEffect(() => {
    const owner = thumbnailOwnerRef.current;
    return () => evictThumbnailsExcept(new Set(), undefined, new Set(), owner);
  }, []);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const updateMetrics = () => {
      if (!hasSyncedInitialScrollRef.current) {
        hasSyncedInitialScrollRef.current = true;
        syncScrollToCurrentIndex(container);
        return;
      }

      pendingScrollLeftRef.current = container.scrollLeft;
      commitVirtualMetrics(container.scrollLeft, container.clientWidth);
    };
    updateMetrics();

    const observer = new ResizeObserver(updateMetrics);
    observer.observe(container);

    return () => observer.disconnect();
  }, [commitVirtualMetrics, syncScrollToCurrentIndex]);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      cancelScheduledVirtualMetrics();
    };
  }, [cancelScheduledVirtualMetrics]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || currentIndex < 0) return;

    syncScrollToCurrentIndex(container);
  }, [containerWidth, currentIndex, syncScrollToCurrentIndex]);

  const handleScroll = (event: UIEvent<HTMLDivElement>) => {
    scheduleVirtualMetricsUpdate(event.currentTarget.scrollLeft, event.currentTarget.clientWidth);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'PageUp' && event.key !== 'PageDown') return;

    const container = containerRef.current;
    if (!container) return;

    event.preventDefault();
    event.stopPropagation();

    const viewportWidth =
      container.clientWidth > 0
        ? container.clientWidth
        : FALLBACK_VISIBLE_CAPACITY * THUMBNAIL_ITEM_PITCH;
    const maxScrollLeft = Math.max(
      0,
      getStripWidth(container.clientWidth, images.length) - container.clientWidth
    );
    const direction = event.key === 'PageDown' ? 1 : -1;
    const nextScrollLeft = Math.max(
      0,
      Math.min(maxScrollLeft, container.scrollLeft + direction * viewportWidth)
    );

    container.scrollTo({
      left: nextScrollLeft,
      behavior: 'auto',
    });
    container.focus({ preventScroll: true });
    scheduleVirtualMetricsUpdate(nextScrollLeft, container.clientWidth);
  };

  const handleWheel = (event: WheelEvent<HTMLDivElement>) => {
    const container = containerRef.current;
    if (!container) return;

    const scrollDelta =
      Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    if (scrollDelta === 0) return;

    event.preventDefault();
    container.scrollLeft += scrollDelta;
    scheduleVirtualMetricsUpdate(container.scrollLeft, container.clientWidth);
  };

  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    const activeElement = document.activeElement;
    if (activeElement === container) return;

    const isFocusedInsideStripOption = Boolean(
      activeElement && container.contains(activeElement) && activeElement.matches('[role="option"]')
    );
    if (!pendingKeyboardFocusRef.current && !isFocusedInsideStripOption) {
      return;
    }

    const activePath = images[currentIndex]?.path;
    const activeButton = Array.from(
      container.querySelectorAll<HTMLButtonElement>('[role="option"]')
    ).find((button) => button.dataset.imagePath === activePath);
    if (activeButton) {
      pendingKeyboardFocusRef.current = false;
      if (activeButton !== activeElement) {
        activeButton.focus({ preventScroll: true });
      }
    }
  }, [currentIndex, endIndex, images, startIndex]);

  if (images.length <= 1) return null;

  const stripWidth = getStripWidth(containerWidth, images.length);

  return (
    <div
      className="thumbnail-strip-container"
      ref={containerRef}
      role="listbox"
      aria-label="Folder images"
      tabIndex={-1}
      onKeyDown={handleKeyDown}
      onScroll={handleScroll}
      onWheel={handleWheel}
    >
      <div className="thumbnail-strip" style={{ width: stripWidth }}>
        {visibleImages.map((image, visibleIndex) => {
          const index = startIndex + visibleIndex;
          const isActive = index === currentIndex;
          const url = getCachedThumbnail({
            path: image.path,
            sizeBytes: image.size_bytes,
            modifiedAt: image.modified_at,
          });

          return (
            <button
              key={image.path}
              className={`thumbnail-item ${isActive ? 'active' : ''}`}
              data-image-path={image.path}
              onClick={() => setCurrentIndex(index)}
              onKeyDown={(event) => {
                const nextIndex =
                  event.key === 'ArrowLeft'
                    ? Math.max(0, index - 1)
                    : event.key === 'ArrowRight'
                      ? Math.min(images.length - 1, index + 1)
                      : event.key === 'Home'
                        ? 0
                        : event.key === 'End'
                          ? images.length - 1
                          : null;
                if (nextIndex !== null) {
                  event.preventDefault();
                  event.stopPropagation();
                  if (nextIndex !== currentIndex) {
                    pendingKeyboardFocusRef.current = true;
                    setCurrentIndex(nextIndex);
                  }
                }
              }}
              role="option"
              aria-label={image.file_name}
              aria-selected={isActive}
              tabIndex={isActive ? 0 : -1}
              type="button"
              style={{ left: THUMBNAIL_STRIP_PADDING + index * THUMBNAIL_ITEM_PITCH }}
              title={image.file_name}
            >
              {url ? (
                <img src={url} alt="" decoding="async" draggable={false} />
              ) : (
                <div className="thumbnail-placeholder" />
              )}
              {burstEnabled && burstGroupByPath[image.path] && (
                <span
                  className={`burst-badge ${burstSharpestPaths.has(image.path) ? 'sharpest' : 'grouped'}`}
                  aria-hidden="true"
                >
                  {burstSharpestPaths.has(image.path) ? 'Sharpest' : 'Burst'}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
}
