import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent,
  type PointerEvent as ReactPointerEvent,
  type UIEvent,
} from 'react';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { useViewerStore } from '../state/viewerStore';
import { useAiStore } from '../state/aiStore';
import { useCurationStore } from '../state/curationStore';
import { useSettingsStore } from '../state/settingsStore';
import {
  evictThumbnailsExcept,
  getCachedThumbnail,
  preloadThumbnails,
} from '../services/thumbnailCache';
import {
  closeSecondaryWindow,
  openSecondaryWindow,
  searchFolderCaptions,
  type AutoTagScore,
  type BestShotScore,
  type DuplicateCluster,
  type ImageAutoTags,
  type ImageFaceAnalysis,
} from '../services/tauriCommands';
import { useThumbnailRefreshSignal } from '../hooks/useThumbnailRefreshSignal';
import { useBurstGrouping } from '../hooks/useBurstAnalysis';
import { useProjectorState } from '../hooks/useProjectorState';
import { FolderSortMenu } from './FolderSortMenu';
import {
  applyMarqueeSelection,
  calculateAutoScrollVelocity,
  clampMarqueePoint,
  getIntersectingIndicesInLayout,
  hasExceededDragThreshold,
  normalizeMarqueeRect,
  resolveMarqueeSelectionMode,
  selectRangePaths,
  toggleSelectionPath,
  type MarqueePoint,
  type MarqueeRect,
  type MarqueeSelectionMode,
} from '../services/contactSheetSelection';
import {
  buildContactSheetResultIndex,
  extractCaptionSearchQuery,
  normalizeContactSheetPath,
  normalizeContactSheetQuery,
  createContactSheetSearch,
  type ContactSheetSearchContext,
  type ContactSheetSearchResult,
} from '../services/contactSheetSearch';
import {
  chooseQuickDestinationFolder,
  copyCurrentImage,
  copyCurrentImageFileName,
  copyCurrentImagePath,
  copyImagePaths,
  deleteImages,
  deleteCurrentImage,
  openCurrentImageInEditor,
  revealCurrentImage,
  showTransferResultMessage,
  transferImagesToDestination,
} from '../services/viewerActions';
import { getCurationFilterCountLabel } from '../services/curationFilter';
import type { QuickDestination } from '../types/settings';
import { CurationFilterMenu } from './CurationFilterMenu';
import { ContactSheetContextMenu } from './ContactSheetContextMenu';
import { ContactSheetQuickPreview } from './ContactSheetQuickPreview';
import { LongPressIndicator } from './LongPressIndicator';
import { useLongPressContextMenu } from '../hooks/useLongPressContextMenu';
import { getContextMenuPointerType, shouldUseTouchMenuPresentation } from '../services/longPress';
import { AutoTagModeBar } from './AutoTagModeBar';
import { BestShotModeBar } from './BestShotModeBar';
import { DuplicateModeBar } from './DuplicateModeBar';
import { FaceModeBar } from './FaceModeBar';
import { SimilarityModeBar } from './SimilarityModeBar';
import { ToolbarIcon } from './ToolbarIcon';
import {
  applyAutoTagFilter,
  buildAutoTagCounts,
  formatAutoTagBadgeLabel,
  type AutoTagCount,
} from '../services/autoTagFilter';
import {
  buildBestShotLookup,
  filterBestShotImages,
  formatBestShotBadgeLabel,
  type BestShotSlice,
} from '../services/bestShotFilter';
import {
  buildFaceLookup,
  computeFaceFilterCounts,
  filterFaceImages,
  formatFaceBadgeLabel,
  isFaceAnalysisSharp,
  type FaceFilterCounts,
  type FaceFilterMode,
} from '../services/faceFilter';
import {
  applyDuplicateClusterFilter,
  formatDuplicateBadgeLabel,
  type DuplicateClusterTileInfo,
} from '../services/duplicateFilter';
import { applySimilarityFilter, formatSimilarityPercent } from '../services/similarityFilter';
import { isInteractiveTargetOutsideGrid } from '../services/keyboardTarget';
import { toggleMarkFromUi } from '../services/directCurationActions';
import {
  calculateContactSheetLayout,
  CONTACT_SHEET_HORIZONTAL_PADDING,
  CONTACT_SHEET_TOP_PADDING,
  GRID_THUMBNAIL_MAX_SIZE,
  GRID_THUMBNAIL_MIN_SIZE,
  GRID_THUMBNAIL_STEP,
} from '../services/contactSheetLayout';

const THUMBNAIL_PRELOAD_IDLE_DELAY_MS = 100;
const SCROLL_FLING_PRELOAD_DEBOUNCE_MS = 50;
const CAPTION_SEARCH_DEBOUNCE_MS = 250;

interface MarqueeDragSession {
  pointerId: number | undefined;
  startClient: MarqueePoint;
  lastClient: MarqueePoint;
  startContent: MarqueePoint;
  baseSelectedPaths: string[];
  baseLastSelectedIndex: number | null;
  mode: MarqueeSelectionMode;
  active: boolean;
}

interface ContactSheetProps {
  onExitGridView: () => Promise<boolean>;
  onGoHome: () => void;
  onOpenFile: () => void;
  onOpenFolder: () => void;
  onRefreshFolder: () => void;
  onStartSlideshow: () => void | Promise<void>;
}

interface MultiSelectShortcutContext {
  selectedPaths: string[];
  curationByPath: Record<string, { favorite?: boolean } | undefined>;
  markedPathSet: ReadonlySet<string>;
  onBulkFavorite: (favorite: boolean) => void | Promise<void>;
  onBulkMark: (mark: boolean) => void;
  onBulkRating: (rating: number) => void | Promise<void>;
  onCopyPaths: (paths: string[]) => void | Promise<void>;
}

function isEditableKeyboardTarget(target: HTMLElement | null): boolean {
  if (!target) return false;
  return (
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT' ||
    target.isContentEditable
  );
}

function stopShortcutEvent(event: KeyboardEvent): void {
  event.preventDefault();
  event.stopPropagation();
  event.stopImmediatePropagation();
}

function isUnmodifiedKey(event: KeyboardEvent, lowerKey: string): boolean {
  return !event.ctrlKey && !event.metaKey && !event.altKey && event.key.toLowerCase() === lowerKey;
}

function isAltRatingKey(event: KeyboardEvent): boolean {
  return (
    !event.ctrlKey && !event.metaKey && event.altKey && !event.shiftKey && /^[0-5]$/.test(event.key)
  );
}

function isCopyPathsKey(event: KeyboardEvent): boolean {
  return (
    event.ctrlKey &&
    event.shiftKey &&
    !event.altKey &&
    !event.metaKey &&
    event.key.toLowerCase() === 'c'
  );
}

function dispatchContactSheetMultiSelectShortcut(
  event: KeyboardEvent,
  context: MultiSelectShortcutContext
): boolean {
  const { selectedPaths } = context;
  if (selectedPaths.length <= 1) return false;

  if (isUnmodifiedKey(event, 'f')) {
    const allFavorited = selectedPaths.every((path) =>
      Boolean(context.curationByPath[path]?.favorite)
    );
    stopShortcutEvent(event);
    void context.onBulkFavorite(!allFavorited);
    return true;
  }

  if (isUnmodifiedKey(event, 'm')) {
    const allMarked = selectedPaths.every((path) =>
      context.markedPathSet.has(normalizeContactSheetPath(path))
    );
    stopShortcutEvent(event);
    context.onBulkMark(!allMarked);
    return true;
  }

  if (isAltRatingKey(event)) {
    stopShortcutEvent(event);
    void context.onBulkRating(Number(event.key));
    return true;
  }

  if (isCopyPathsKey(event)) {
    stopShortcutEvent(event);
    void context.onCopyPaths(selectedPaths);
    return true;
  }

  return false;
}

function remapFilteredImagesToResults(
  baseResults: ContactSheetSearchResult[],
  filteredImages: readonly { path: string }[]
): ContactSheetSearchResult[] {
  const resultByPath = new Map<string, ContactSheetSearchResult>();
  for (const entry of baseResults) {
    resultByPath.set(entry.image.path, entry);
  }
  return filteredImages
    .map((image) => resultByPath.get(image.path))
    .filter((entry): entry is ContactSheetSearchResult => entry !== undefined);
}

function mapDuplicateResults(
  baseResults: ContactSheetSearchResult[],
  clusters: DuplicateCluster[]
): {
  results: ContactSheetSearchResult[];
  clusterByPath: Record<string, DuplicateClusterTileInfo>;
  duplicatePaths: string[];
  clusterCount: number;
} {
  const filtered = applyDuplicateClusterFilter(
    baseResults.map((entry) => entry.image),
    clusters
  );
  return {
    results: remapFilteredImagesToResults(baseResults, filtered.images),
    clusterByPath: filtered.clusterByPath,
    duplicatePaths: filtered.duplicatePaths,
    clusterCount: filtered.clusterCount,
  };
}

function mapAutoTagResults(
  baseResults: ContactSheetSearchResult[],
  tagResults: ImageAutoTags[],
  selectedTag: string | null
): {
  results: ContactSheetSearchResult[];
  topTagByPath: Record<string, AutoTagScore>;
  tagCounts: AutoTagCount[];
} {
  const baseImages = baseResults.map((entry) => entry.image);
  const tagCounts = buildAutoTagCounts(baseImages, tagResults);
  const filtered = applyAutoTagFilter(baseImages, tagResults, selectedTag);
  return {
    results: remapFilteredImagesToResults(baseResults, filtered.images),
    topTagByPath: filtered.topTagByPath,
    tagCounts,
  };
}

function mapBestShotResults(
  baseResults: ContactSheetSearchResult[],
  bestShotScores: BestShotScore[],
  slice: BestShotSlice
): {
  results: ContactSheetSearchResult[];
  scoreByPath: Record<string, BestShotScore>;
  rankedCount: number;
  visiblePaths: string[];
} {
  const baseImages = baseResults.map((entry) => entry.image);
  const lookup = buildBestShotLookup(bestShotScores);
  let rankedCount = 0;
  for (const image of baseImages) {
    if (lookup.has(normalizeContactSheetPath(image.path))) {
      rankedCount += 1;
    }
  }
  const filteredImages = filterBestShotImages(baseImages, bestShotScores, slice);
  const scoreByPath: Record<string, BestShotScore> = {};
  for (const image of filteredImages) {
    const score = lookup.get(normalizeContactSheetPath(image.path));
    if (score) {
      scoreByPath[image.path] = score;
    }
  }
  return {
    results: remapFilteredImagesToResults(baseResults, filteredImages),
    scoreByPath,
    rankedCount,
    visiblePaths: filteredImages.map((image) => image.path),
  };
}

function mapFaceResults(
  baseResults: ContactSheetSearchResult[],
  faceAnalyses: ImageFaceAnalysis[],
  filter: FaceFilterMode
): {
  results: ContactSheetSearchResult[];
  analysisByPath: Record<string, ImageFaceAnalysis>;
  counts: FaceFilterCounts;
} {
  const baseImages = baseResults.map((entry) => entry.image);
  const lookup = buildFaceLookup(faceAnalyses);
  const counts = computeFaceFilterCounts(baseImages, faceAnalyses);
  const filteredImages = filterFaceImages(baseImages, faceAnalyses, filter);
  const analysisByPath: Record<string, ImageFaceAnalysis> = {};
  for (const image of filteredImages) {
    const analysis = lookup.get(normalizeContactSheetPath(image.path));
    if (analysis) {
      analysisByPath[image.path] = analysis;
    }
  }
  return {
    results: remapFilteredImagesToResults(baseResults, filteredImages),
    analysisByPath,
    counts,
  };
}

interface ContactSheetTileProps {
  result: ContactSheetSearchResult;
  resultIndex: number;
  thumbnailUrl: string | undefined;
  isActive: boolean;
  isSelected: boolean;
  isMarked: boolean;
  isFavorite: boolean;
  rating: number;
  tabIndex: 0 | -1;
  burstBadgeClass: string | null;
  burstBadgeLabel: string | null;
  similarityScore: number | undefined;
  duplicateCluster: DuplicateClusterTileInfo | undefined;
  autoTag: AutoTagScore | undefined;
  bestShotScore: BestShotScore | undefined;
  faceAnalysis: ImageFaceAnalysis | undefined;
  onTileClick: (
    event: MouseEvent<HTMLButtonElement>,
    resultIndex: number,
    result: ContactSheetSearchResult
  ) => void;
  onTileDoubleClick: (
    event: MouseEvent<HTMLButtonElement>,
    result: ContactSheetSearchResult
  ) => void;
  onTileContextMenu: (
    event: MouseEvent<HTMLButtonElement>,
    result: ContactSheetSearchResult
  ) => void;
  onTileKeyDown: (
    event: ReactKeyboardEvent<HTMLButtonElement>,
    resultIndex: number,
    result: ContactSheetSearchResult
  ) => void;
}

function ContactSheetTileAiBadges({
  similarityScore,
  duplicateCluster,
  autoTag,
  bestShotScore,
  faceAnalysis,
}: Pick<
  ContactSheetTileProps,
  'similarityScore' | 'duplicateCluster' | 'autoTag' | 'bestShotScore' | 'faceAnalysis'
>) {
  return (
    <>
      {similarityScore !== undefined && (
        <span
          className="grid-similarity-badge"
          title={`Similarity: ${formatSimilarityPercent(similarityScore)}`}
        >
          {formatSimilarityPercent(similarityScore)}
        </span>
      )}
      {duplicateCluster && (
        <span
          className={`grid-similarity-badge ${duplicateCluster.isBest ? 'grid-duplicate-badge--best' : ''}`}
          title={
            duplicateCluster.isBest
              ? `Cluster #${duplicateCluster.clusterId} sharpest photo`
              : `Cluster #${duplicateCluster.clusterId} near-duplicate`
          }
        >
          {formatDuplicateBadgeLabel(duplicateCluster)}
        </span>
      )}
      {autoTag && (
        <span
          className="grid-similarity-badge grid-autotag-badge"
          title={`AI tag: ${formatAutoTagBadgeLabel(autoTag)}`}
        >
          {formatAutoTagBadgeLabel(autoTag)}
        </span>
      )}
      {bestShotScore && (
        <span
          className={`grid-similarity-badge grid-bestshot-badge ${bestShotScore.rank === 1 ? 'grid-bestshot-badge--top' : ''}`}
          title={`Best shot rank #${bestShotScore.rank} (aesthetic ${formatSimilarityPercent(bestShotScore.aestheticScore)}, sharpness ${formatSimilarityPercent(bestShotScore.sharpnessScore)})`}
        >
          {formatBestShotBadgeLabel(bestShotScore)}
        </span>
      )}
      {faceAnalysis && faceAnalysis.faceCount > 0 && (
        <span
          className={`grid-similarity-badge grid-face-badge ${
            isFaceAnalysisSharp(faceAnalysis) ? 'grid-face-badge--sharp' : 'grid-face-badge--soft'
          }`}
          title={`Detected ${faceAnalysis.faceCount} ${
            faceAnalysis.faceCount === 1 ? 'face' : 'faces'
          } · best face sharpness ${Math.round(faceAnalysis.bestFaceSharpness)}`}
        >
          {formatFaceBadgeLabel(faceAnalysis)}
        </span>
      )}
    </>
  );
}

const ContactSheetTile = memo(function ContactSheetTile({
  result,
  resultIndex,
  thumbnailUrl,
  isActive,
  isSelected,
  isMarked,
  isFavorite,
  rating,
  tabIndex,
  burstBadgeClass,
  burstBadgeLabel,
  similarityScore,
  duplicateCluster,
  autoTag,
  bestShotScore,
  faceAnalysis,
  onTileClick,
  onTileDoubleClick,
  onTileContextMenu,
  onTileKeyDown,
}: ContactSheetTileProps) {
  const { image } = result;
  const accessibleStates = [
    isMarked ? 'Marked' : 'Not marked',
    isSelected ? 'Selected' : '',
    isActive ? 'Current image' : '',
    isFavorite ? 'Favourite' : '',
  ].filter(Boolean);

  return (
    <button
      className={`grid-item ${isActive ? 'active' : ''} ${isSelected ? 'selected' : ''} ${isMarked ? 'marked' : ''}`}
      onClick={(event) => onTileClick(event, resultIndex, result)}
      onDoubleClick={(event) => onTileDoubleClick(event, result)}
      onContextMenu={(event) => onTileContextMenu(event, result)}
      onKeyDown={(event) => onTileKeyDown(event, resultIndex, result)}
      data-image-path={image.path}
      role="gridcell"
      aria-label={image.file_name}
      aria-description={accessibleStates.join('. ')}
      aria-selected={isSelected}
      aria-current={isActive ? 'true' : undefined}
      tabIndex={tabIndex}
      type="button"
      title={image.file_name}
    >
      <div className="grid-thumbnail-wrapper">
        {isMarked && (
          <span className="grid-mark-badge" aria-hidden="true">
            ✓
          </span>
        )}
        {(isFavorite || rating > 0) && (
          <div className="grid-curation-badges" aria-hidden="true">
            {isFavorite && <span className="grid-curation-badge favorite">★</span>}
            {rating > 0 && <span className="grid-curation-badge rating">{rating}</span>}
          </div>
        )}
        {burstBadgeLabel && burstBadgeClass && (
          <span className={burstBadgeClass} aria-hidden="true">
            {burstBadgeLabel}
          </span>
        )}
        <ContactSheetTileAiBadges
          similarityScore={similarityScore}
          duplicateCluster={duplicateCluster}
          autoTag={autoTag}
          bestShotScore={bestShotScore}
          faceAnalysis={faceAnalysis}
        />
        {thumbnailUrl ? (
          <img src={thumbnailUrl} alt="" decoding="async" draggable={false} />
        ) : (
          <div className="grid-placeholder" />
        )}
      </div>
      <div className="grid-label" title={image.file_name}>
        {image.file_name}
      </div>
    </button>
  );
});

function resolveBurstBadgeProps(
  enabled: boolean,
  hasGroup: boolean,
  isSharpest: boolean
): { badgeClass: string | null; badgeLabel: string | null } {
  if (!enabled || !hasGroup) {
    return { badgeClass: null, badgeLabel: null };
  }
  return {
    badgeClass: `burst-badge grid-burst-badge ${isSharpest ? 'sharpest' : 'grouped'}`,
    badgeLabel: isSharpest ? 'Sharpest' : 'Burst',
  };
}

/**
 * A full-screen grid view of all images in the current folder.
 * Windowed rendering keeps large folders responsive.
 */
// fallow-ignore-next-line complexity -- contact-sheet interaction orchestration
export function ContactSheet({
  onExitGridView,
  onGoHome,
  onOpenFile,
  onOpenFolder,
  onRefreshFolder,
  onStartSlideshow,
}: ContactSheetProps) {
  const images = useViewerStore((state) => state.images);
  const sessionId = useViewerStore((state) => state.sessionId);
  const currentIndex = useViewerStore((state) => state.currentIndex);
  const isFullscreen = useViewerStore((state) => state.isFullscreen);
  const rotation = useViewerStore((state) => state.rotation);
  const pendingCropPreview = useViewerStore((state) => state.pendingCropPreview);
  const curationFilter = useViewerStore((state) => state.curationFilter);
  const markedPaths = useViewerStore((state) => state.markedPaths);
  const gridPreviewPath = useViewerStore((state) => state.gridPreviewPath);
  const gridThumbnailSize = useViewerStore((state) => state.gridThumbnailSize);
  const setCurrentIndex = useViewerStore((state) => state.setCurrentIndex);
  const setFullscreen = useViewerStore((state) => state.setFullscreen);
  const setViewMode = useViewerStore((state) => state.setViewMode);
  const setGridPreviewPath = useViewerStore((state) => state.setGridPreviewPath);
  const setCurationFilter = useViewerStore((state) => state.setCurationFilter);
  const setGridThumbnailSize = useViewerStore((state) => state.setGridThumbnailSize);
  const setShowSettings = useViewerStore((state) => state.setShowSettings);
  const enterCompareMode = useViewerStore((state) => state.enterCompareMode);
  const enterCropMode = useViewerStore((state) => state.enterCropMode);
  const curationByPath = useCurationStore((state) => state.curationByPath);
  const toggleFavorite = useCurationStore((state) => state.toggleFavorite);
  const setFavoriteForPaths = useCurationStore((state) => state.setFavoriteForPaths);
  const setRatingForPaths = useCurationStore((state) => state.setRatingForPaths);
  const quickDestinations = useSettingsStore((state) => state.settings.quickDestinations);
  const externalEditorPath = useSettingsStore((state) => state.settings.externalEditorPath);
  const externalEditorLabel = useSettingsStore((state) => state.settings.externalEditorLabel);
  const openProjectorInGridView = useSettingsStore(
    (state) => state.settings.openProjectorInGridView
  );
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(0);
  const [contentWidth, setContentWidth] = useState(0);
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
  const [lastSelectedIndex, setLastSelectedIndex] = useState<number | null>(null);
  const [marqueeRect, setMarqueeRect] = useState<MarqueeRect | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchMode, setSearchMode] = useState<'filename' | 'ai'>('filename');
  const [aiSearchQuery, setAiSearchQuery] = useState('');
  const [captionMatchedPaths, setCaptionMatchedPaths] = useState<ReadonlySet<string> | undefined>(
    undefined
  );
  const captionSearchRequestIdRef = useRef(0);
  const [bulkCurationPending, setBulkCurationPending] = useState(false);
  const [markingMode, setMarkingMode] = useState(false);
  const [markedTransferMenuMode, setMarkedTransferMenuMode] = useState<'copy' | 'move' | null>(
    null
  );
  const [quickPreviewOpenedAt, setQuickPreviewOpenedAt] = useState<number | null>(null);
  const [tileContextMenu, setTileContextMenu] = useState<{
    x: number;
    y: number;
    result: ContactSheetSearchResult;
    touchFriendly: boolean;
  } | null>(null);
  const { isProjectorOpen, refreshProjectorState } = useProjectorState();

  const thumbnailOwnerRef = useRef(Symbol('contact-sheet'));
  const contactSheetRootRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const markedActionsMenuRef = useRef<HTMLDetailsElement>(null);
  const scrollRafRef = useRef<number | null>(null);
  const thumbnailPreloadTimeoutRef = useRef<number | null>(null);
  const foregroundPreloadTimeoutRef = useRef<number | null>(null);
  const lastScrollRowCommitRef = useRef<{ row: number; timestamp: number }>({
    row: -1,
    timestamp: Number.NEGATIVE_INFINITY,
  });
  const pendingScrollTopRef = useRef(0);
  const visibleThumbnailPathsRef = useRef<ReadonlySet<string>>(new Set());
  const bulkCurationPendingRef = useRef(false);
  const pendingGridAnchorRef = useRef<{ path: string; fractionalOffset: number } | null>(null);
  const gridLayoutRef = useRef<ReturnType<typeof calculateContactSheetLayout> | null>(null);
  const hasMeasuredGridRef = useRef(false);
  const gridLayoutInputRef = useRef({
    desiredItemSize: gridThumbnailSize,
    contentWidth,
    viewportHeight,
    resultCount: 0,
  });
  const searchResultsRef = useRef<ContactSheetSearchResult[]>([]);
  const selectedPathsRef = useRef<string[]>([]);
  const lastSelectedIndexRef = useRef<number | null>(null);
  const marqueeSessionRef = useRef<MarqueeDragSession | null>(null);
  const marqueeMoveRafRef = useRef<number | null>(null);
  const marqueeAutoScrollRafRef = useRef<number | null>(null);
  const marqueeCleanupListenersRef = useRef<(() => void) | null>(null);
  const suppressClickCleanupRef = useRef<(() => void) | null>(null);
  const suppressClickReleaseCleanupRef = useRef<(() => void) | null>(null);
  const lastRevealedCurrentPathRef = useRef<string | null>(null);
  const initialRevealPendingRef = useRef(true);
  selectedPathsRef.current = selectedPaths;
  lastSelectedIndexRef.current = lastSelectedIndex;
  const { handleThumbnailLoaded, isThumbnailConsumerActive } = useThumbnailRefreshSignal();
  const {
    enabled: burstEnabled,
    groupByPath: burstGroupByPath,
    sharpestPaths: burstSharpestPaths,
  } = useBurstGrouping();

  const normalizedQuery = useMemo(() => normalizeContactSheetQuery(searchQuery), [searchQuery]);
  const captionQuery = useMemo(() => extractCaptionSearchQuery(searchQuery), [searchQuery]);

  useEffect(() => {
    let cancelled = false;
    const requestId = captionSearchRequestIdRef.current + 1;
    captionSearchRequestIdRef.current = requestId;

    if (!sessionId || !captionQuery) {
      setCaptionMatchedPaths(undefined);
      return () => {
        cancelled = true;
        captionSearchRequestIdRef.current += 1;
      };
    }

    const timer = window.setTimeout(() => {
      void searchFolderCaptions(sessionId, captionQuery)
        .then((paths) => {
          if (!cancelled && captionSearchRequestIdRef.current === requestId) {
            setCaptionMatchedPaths(paths.length > 0 ? new Set(paths) : undefined);
          }
        })
        .catch(() => {
          if (!cancelled && captionSearchRequestIdRef.current === requestId) {
            setCaptionMatchedPaths(undefined);
          }
        });
    }, CAPTION_SEARCH_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      captionSearchRequestIdRef.current += 1;
      window.clearTimeout(timer);
    };
  }, [captionQuery, sessionId]);

  const searchContext = useMemo<ContactSheetSearchContext | undefined>(() => {
    if (!normalizedQuery) return undefined;
    return {
      curationByPath,
      captionMatchedPaths,
    };
  }, [captionMatchedPaths, curationByPath, normalizedQuery]);

  const similarityMode = useAiStore((state) => state.similarityMode);
  const duplicateMode = useAiStore((state) => state.duplicateMode);
  const autoTagMode = useAiStore((state) => state.autoTagMode);
  const bestShotMode = useAiStore((state) => state.bestShotMode);
  const faceMode = useAiStore((state) => state.faceMode);
  const requestFindDuplicates = useAiStore((state) => state.requestFindDuplicates);
  const requestAutoTag = useAiStore((state) => state.requestAutoTag);
  const exitAutoTagMode = useAiStore((state) => state.exitAutoTagMode);
  const requestRankBestShots = useAiStore((state) => state.requestRankBestShots);
  const exitBestShotMode = useAiStore((state) => state.exitBestShotMode);
  const requestDetectFaces = useAiStore((state) => state.requestDetectFaces);
  const exitFaceMode = useAiStore((state) => state.exitFaceMode);
  useEffect(() => {
    if (!similarityMode.isActive) return;
    pendingScrollTopRef.current = 0;
    setScrollTop(0);
    if (contentRef.current) {
      contentRef.current.scrollTop = 0;
    }
  }, [similarityMode.isActive, similarityMode.targetPath, similarityMode.query]);
  useEffect(() => {
    if (!duplicateMode.isActive) return;
    pendingScrollTopRef.current = 0;
    setScrollTop(0);
    if (contentRef.current) {
      contentRef.current.scrollTop = 0;
    }
  }, [duplicateMode.isActive, duplicateMode.clusters]);
  useEffect(() => {
    if (!autoTagMode.isActive) return;
    pendingScrollTopRef.current = 0;
    setScrollTop(0);
    if (contentRef.current) {
      contentRef.current.scrollTop = 0;
    }
  }, [autoTagMode.isActive, autoTagMode.results, autoTagMode.selectedTag]);
  useEffect(() => {
    if (!bestShotMode.isActive) return;
    pendingScrollTopRef.current = 0;
    setScrollTop(0);
    if (contentRef.current) {
      contentRef.current.scrollTop = 0;
    }
  }, [bestShotMode.isActive, bestShotMode.results, bestShotMode.slice]);
  useEffect(() => {
    if (!faceMode.isActive) return;
    pendingScrollTopRef.current = 0;
    setScrollTop(0);
    if (contentRef.current) {
      contentRef.current.scrollTop = 0;
    }
  }, [faceMode.isActive, faceMode.results, faceMode.filter]);
  const searchCatalog = useMemo(() => createContactSheetSearch(images), [images]);
  const baseSearchResults = useMemo(
    () => searchCatalog(normalizedQuery, searchContext),
    [searchCatalog, normalizedQuery, searchContext]
  );
  const duplicateFilterResult = useMemo(() => {
    if (!duplicateMode.isActive) {
      return {
        results: baseSearchResults,
        clusterByPath: {} as Record<string, DuplicateClusterTileInfo>,
        duplicatePaths: [] as string[],
        clusterCount: 0,
      };
    }
    return mapDuplicateResults(baseSearchResults, duplicateMode.clusters);
  }, [baseSearchResults, duplicateMode.clusters, duplicateMode.isActive]);
  const autoTagFilterResult = useMemo(() => {
    if (!autoTagMode.isActive) {
      return {
        results: baseSearchResults,
        topTagByPath: {} as Record<string, AutoTagScore>,
        tagCounts: [] as AutoTagCount[],
      };
    }
    return mapAutoTagResults(baseSearchResults, autoTagMode.results, autoTagMode.selectedTag);
  }, [autoTagMode.isActive, autoTagMode.results, autoTagMode.selectedTag, baseSearchResults]);
  const bestShotFilterResult = useMemo(() => {
    if (!bestShotMode.isActive) {
      return {
        results: baseSearchResults,
        scoreByPath: {} as Record<string, BestShotScore>,
        rankedCount: 0,
        visiblePaths: [] as string[],
      };
    }
    return mapBestShotResults(baseSearchResults, bestShotMode.results, bestShotMode.slice);
  }, [baseSearchResults, bestShotMode.isActive, bestShotMode.results, bestShotMode.slice]);
  const faceFilterResult = useMemo(() => {
    if (!faceMode.isActive) {
      return {
        results: baseSearchResults,
        analysisByPath: {} as Record<string, ImageFaceAnalysis>,
        counts: {
          all: 0,
          withFaces: 0,
          sharpFaces: 0,
          softFaces: 0,
          softFacePaths: [] as string[],
        },
      };
    }
    return mapFaceResults(baseSearchResults, faceMode.results, faceMode.filter);
  }, [baseSearchResults, faceMode.filter, faceMode.isActive, faceMode.results]);
  const { results: searchResults, scoreByPath: similarityScoreByPath } = useMemo(() => {
    if (duplicateMode.isActive) {
      return { results: duplicateFilterResult.results, scoreByPath: new Map<string, number>() };
    }
    if (autoTagMode.isActive) {
      return { results: autoTagFilterResult.results, scoreByPath: new Map<string, number>() };
    }
    if (bestShotMode.isActive) {
      return { results: bestShotFilterResult.results, scoreByPath: new Map<string, number>() };
    }
    if (faceMode.isActive) {
      return { results: faceFilterResult.results, scoreByPath: new Map<string, number>() };
    }
    if (!similarityMode.isActive) {
      return { results: baseSearchResults, scoreByPath: new Map<string, number>() };
    }
    return applySimilarityFilter(
      baseSearchResults,
      similarityMode.results,
      similarityMode.minScore
    );
  }, [
    autoTagFilterResult.results,
    autoTagMode.isActive,
    baseSearchResults,
    bestShotFilterResult.results,
    bestShotMode.isActive,
    duplicateFilterResult.results,
    duplicateMode.isActive,
    faceFilterResult.results,
    faceMode.isActive,
    similarityMode,
  ]);
  const resultIndexByPath = useMemo(
    () => buildContactSheetResultIndex(searchResults),
    [searchResults]
  );
  const isAiFiltered =
    similarityMode.isActive ||
    duplicateMode.isActive ||
    autoTagMode.isActive ||
    bestShotMode.isActive ||
    faceMode.isActive;
  const displayedImages = useMemo(
    () => (normalizedQuery || isAiFiltered ? searchResults.map(({ image }) => image) : images),
    [images, isAiFiltered, normalizedQuery, searchResults]
  );
  const handleSelectDuplicates = useCallback((paths: string[]) => {
    setSelectedPaths(paths);
    setLastSelectedIndex(paths.length > 0 ? 0 : null);
  }, []);
  const currentResultIndex =
    resultIndexByPath.get(normalizeContactSheetPath(images[currentIndex]?.path ?? '')) ?? -1;
  const layout = useMemo(
    () =>
      calculateContactSheetLayout({
        desiredItemSize: gridThumbnailSize,
        contentWidth,
        viewportHeight,
        scrollTop,
        resultCount: searchResults.length,
      }),
    [contentWidth, gridThumbnailSize, scrollTop, searchResults.length, viewportHeight]
  );
  const columns = layout.columns;
  const activeRow = currentResultIndex >= 0 ? Math.floor(currentResultIndex / columns) : 0;
  const visibleRange = {
    startIndex: layout.startIndex,
    endIndex: layout.endIndex,
    topHeight: layout.topSpacerHeight,
    bottomHeight: layout.bottomSpacerHeight,
  };
  gridLayoutRef.current = layout;
  searchResultsRef.current = searchResults;
  gridLayoutInputRef.current = {
    desiredItemSize: gridThumbnailSize,
    contentWidth,
    viewportHeight,
    resultCount: searchResults.length,
  };
  const rememberGridAnchor = useCallback(() => {
    const currentLayout = gridLayoutRef.current;
    if (!currentLayout || searchResultsRef.current.length === 0) return;
    const scrollContainer = contentRef.current;
    const layoutInput = gridLayoutInputRef.current;
    const anchorLayout = calculateContactSheetLayout({
      ...layoutInput,
      scrollTop: scrollContainer?.scrollTop ?? pendingScrollTopRef.current,
    });
    const anchorResult =
      searchResultsRef.current[anchorLayout.firstVisibleRow * anchorLayout.columns];
    if (anchorResult) {
      pendingGridAnchorRef.current = {
        path: anchorResult.image.path,
        fractionalOffset: anchorLayout.fractionalRowOffset,
      };
    }
  }, []);

  const visibleResults = useMemo(
    () => searchResults.slice(visibleRange.startIndex, visibleRange.endIndex),
    [searchResults, visibleRange.endIndex, visibleRange.startIndex]
  );
  const visibleThumbnailPaths = useMemo(
    () => new Set(visibleResults.map(({ image }) => image.path)),
    [visibleResults]
  );
  visibleThumbnailPathsRef.current = visibleThumbnailPaths;
  const handleVisibleThumbnailLoaded = useCallback(
    (path: string) => {
      if (visibleThumbnailPathsRef.current.has(path)) {
        handleThumbnailLoaded();
      }
    },
    [handleThumbnailLoaded]
  );
  const currentImagePath = currentIndex >= 0 ? (images[currentIndex]?.path ?? null) : null;
  const initialCurrentPathRef = useRef(currentImagePath);
  const currentCuration = currentImagePath ? curationByPath[currentImagePath] : undefined;
  const isFavorite = Boolean(currentCuration?.favorite);
  const canEnterCompareMode = images.length > 1;
  const canStartSlideshow = images.length > 1;
  const cropDisabledByRotation = rotation !== 0;
  const selectedPathSet = useMemo(() => new Set(selectedPaths), [selectedPaths]);
  const markedPathSet = useMemo(
    () => new Set(markedPaths.map(normalizeContactSheetPath)),
    [markedPaths]
  );
  const isCurrentMarked = currentImagePath
    ? markedPathSet.has(normalizeContactSheetPath(currentImagePath))
    : false;
  const hasSelection = selectedPaths.length > 0;

  useLayoutEffect(() => {
    const activeElement = document.activeElement;
    if (
      activeElement === searchInputRef.current ||
      (activeElement !== document.body &&
        !gridRef.current?.contains(activeElement) &&
        !activeElement?.matches('[role="gridcell"]'))
    ) {
      return;
    }

    const focusPath = searchResults[currentResultIndex]?.image.path ?? displayedImages[0]?.path;
    const activeCell = Array.from(
      gridRef.current?.querySelectorAll<HTMLButtonElement>('[role="gridcell"]') ?? []
    ).find((cell) => cell.dataset.imagePath === focusPath);
    activeCell?.focus({ preventScroll: true });
  }, [
    currentResultIndex,
    displayedImages,
    searchResults,
    visibleRange.endIndex,
    visibleRange.startIndex,
  ]);

  const contentWidthRef = useRef(contentWidth);
  const viewportHeightRef = useRef(viewportHeight);
  const rememberGridAnchorRef = useRef(rememberGridAnchor);
  contentWidthRef.current = contentWidth;
  viewportHeightRef.current = viewportHeight;
  rememberGridAnchorRef.current = rememberGridAnchor;

  useEffect(() => {
    const content = contentRef.current;
    if (!content) return;

    const updateMetrics = () => {
      const currentWidth = contentWidthRef.current;
      const currentHeight = viewportHeightRef.current;
      const nextWidth = content.clientWidth || currentWidth;
      const nextHeight = content.clientHeight;
      if (nextWidth > 0 && nextHeight > 0) {
        hasMeasuredGridRef.current = true;
      }
      if (nextWidth !== currentWidth || nextHeight !== currentHeight) {
        rememberGridAnchorRef.current();
        contentWidthRef.current = nextWidth;
        viewportHeightRef.current = nextHeight;
        setContentWidth(nextWidth);
      }
      setViewportHeight(nextHeight);
      pendingScrollTopRef.current = content.scrollTop;
      setScrollTop(content.scrollTop);
    };

    updateMetrics();
    const observer = new ResizeObserver(updateMetrics);
    observer.observe(content);

    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!content) return;

    const anchor = pendingGridAnchorRef.current;
    let requestedScrollTop = pendingScrollTopRef.current;
    if (anchor) {
      const anchorIndex = resultIndexByPath.get(normalizeContactSheetPath(anchor.path));
      if (anchorIndex !== undefined) {
        const anchorRow = Math.floor(anchorIndex / columns);
        requestedScrollTop =
          CONTACT_SHEET_TOP_PADDING +
          anchorRow * layout.rowPitch +
          anchor.fractionalOffset * layout.rowPitch;
      }
      pendingGridAnchorRef.current = null;
    }
    const domMaxScrollTop = content.scrollHeight - content.clientHeight;
    const maxScrollTop =
      content.scrollHeight > 0
        ? Math.max(0, domMaxScrollTop)
        : calculateContactSheetLayout({
            desiredItemSize: gridThumbnailSize,
            contentWidth: content.clientWidth || contentWidth,
            viewportHeight: content.clientHeight || viewportHeight,
            scrollTop: requestedScrollTop,
            resultCount: searchResults.length,
          }).maxScrollTop;
    const nextScrollTop = Math.min(requestedScrollTop, maxScrollTop);
    if (nextScrollTop === content.scrollTop && nextScrollTop === pendingScrollTopRef.current)
      return;

    content.scrollTop = nextScrollTop;
    pendingScrollTopRef.current = nextScrollTop;
    setScrollTop((current) => (current === nextScrollTop ? current : nextScrollTop));
  }, [
    columns,
    contentWidth,
    gridThumbnailSize,
    layout.rowPitch,
    resultIndexByPath,
    searchResults.length,
    viewportHeight,
  ]);

  useEffect(() => {
    // Wait for the first real measurement before revealing the image that was current when the
    // grid mounted. A later explicit navigation still reveals immediately, even in a test or
    // hidden layout with zero dimensions. Zoom changes retain the same path guard, so they only
    // restore the captured scroll anchor and do not reveal the current image again.
    if (!contentRef.current || currentIndex < 0) return;
    if (
      initialRevealPendingRef.current &&
      currentImagePath === initialCurrentPathRef.current &&
      (!hasMeasuredGridRef.current || contentWidth <= 0 || viewportHeight <= 0)
    )
      return;
    if (
      initialRevealPendingRef.current &&
      currentImagePath === initialCurrentPathRef.current &&
      (contentWidth <= 0 || viewportHeight <= 0)
    )
      return;
    initialRevealPendingRef.current = false;
    if (lastRevealedCurrentPathRef.current === currentImagePath) return;
    lastRevealedCurrentPathRef.current = currentImagePath;

    const targetTop = CONTACT_SHEET_TOP_PADDING + activeRow * layout.rowPitch;
    const targetBottom = targetTop + layout.itemHeight;
    const viewTop = contentRef.current.scrollTop;
    const viewBottom = viewTop + contentRef.current.clientHeight;

    if (targetTop < viewTop || targetBottom > viewBottom) {
      const nextScrollTop = Math.max(0, targetTop - layout.rowPitch);
      contentRef.current.scrollTo({
        top: nextScrollTop,
        behavior: 'auto',
      });
      pendingScrollTopRef.current = nextScrollTop;
      setScrollTop(nextScrollTop);
    }
  }, [
    activeRow,
    contentWidth,
    currentImagePath,
    currentIndex,
    layout.itemHeight,
    layout.rowPitch,
    viewportHeight,
  ]);

  useEffect(() => {
    const viewportStart = layout.firstVisibleRow * columns;
    const visibleRowSpan = Math.max(1, Math.ceil(viewportHeight / layout.rowPitch) + 1);
    const viewportEnd = Math.min(
      searchResults.length,
      (layout.firstVisibleRow + visibleRowSpan) * columns
    );
    const immediateResults = searchResults.slice(viewportStart, viewportEnd);
    const immediatePaths = new Set(immediateResults.map(({ image }) => image.path));
    evictThumbnailsExcept(
      new Set(visibleResults.map(({ image }) => image.path)),
      undefined,
      immediatePaths,
      thumbnailOwnerRef.current
    );
    const toRequest = ({ image }: ContactSheetSearchResult) => ({
      path: image.path,
      sizeBytes: image.size_bytes,
      modifiedAt: image.modified_at,
    });
    const admitImmediate = () => {
      preloadThumbnails(immediateResults.map(toRequest), {
        onLoaded: handleVisibleThumbnailLoaded,
        isActive: isThumbnailConsumerActive,
        priority: 'foreground-thumbnail',
      });
    };

    if (foregroundPreloadTimeoutRef.current !== null) {
      window.clearTimeout(foregroundPreloadTimeoutRef.current);
      foregroundPreloadTimeoutRef.current = null;
    }

    const now = Date.now();
    const lastCommit = lastScrollRowCommitRef.current;
    const isScrollFling =
      lastCommit.row >= 0 &&
      lastCommit.row !== layout.firstVisibleRow &&
      now - lastCommit.timestamp < SCROLL_FLING_PRELOAD_DEBOUNCE_MS;
    if (lastCommit.row !== layout.firstVisibleRow) {
      lastScrollRowCommitRef.current = {
        row: layout.firstVisibleRow,
        timestamp: lastCommit.row < 0 ? Number.NEGATIVE_INFINITY : now,
      };
    }

    if (isScrollFling) {
      foregroundPreloadTimeoutRef.current = window.setTimeout(() => {
        foregroundPreloadTimeoutRef.current = null;
        admitImmediate();
      }, SCROLL_FLING_PRELOAD_DEBOUNCE_MS);
    } else {
      admitImmediate();
    }

    if (thumbnailPreloadTimeoutRef.current !== null) {
      window.clearTimeout(thumbnailPreloadTimeoutRef.current);
    }
    thumbnailPreloadTimeoutRef.current = window.setTimeout(() => {
      thumbnailPreloadTimeoutRef.current = null;
      preloadThumbnails(
        visibleResults.filter(({ image }) => !immediatePaths.has(image.path)).map(toRequest),
        {
          onLoaded: handleVisibleThumbnailLoaded,
          isActive: isThumbnailConsumerActive,
          priority: 'visible-thumbnail',
        }
      );
    }, THUMBNAIL_PRELOAD_IDLE_DELAY_MS);

    return () => {
      if (foregroundPreloadTimeoutRef.current !== null) {
        window.clearTimeout(foregroundPreloadTimeoutRef.current);
        foregroundPreloadTimeoutRef.current = null;
      }
      if (thumbnailPreloadTimeoutRef.current !== null) {
        window.clearTimeout(thumbnailPreloadTimeoutRef.current);
        thumbnailPreloadTimeoutRef.current = null;
      }
    };
  }, [
    columns,
    layout.firstVisibleRow,
    layout.rowPitch,
    viewportHeight,
    handleVisibleThumbnailLoaded,
    images,
    isThumbnailConsumerActive,
    searchResults,
    visibleResults,
    visibleRange.endIndex,
    visibleRange.startIndex,
  ]);

  const stopMarqueeAutoScroll = useCallback(() => {
    if (marqueeAutoScrollRafRef.current !== null) {
      window.cancelAnimationFrame(marqueeAutoScrollRafRef.current);
      marqueeAutoScrollRafRef.current = null;
    }
  }, []);

  const clearSuppressedClick = useCallback(() => {
    suppressClickCleanupRef.current?.();
    suppressClickCleanupRef.current = null;
    suppressClickReleaseCleanupRef.current?.();
    suppressClickReleaseCleanupRef.current = null;
  }, []);

  const armSuppressNextClick = useCallback(() => {
    clearSuppressedClick();
    const handleClickCapture = (event: globalThis.MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      clearSuppressedClick();
    };
    const timer = window.setTimeout(() => {
      clearSuppressedClick();
    }, 0);
    window.addEventListener('click', handleClickCapture, true);
    suppressClickCleanupRef.current = () => {
      window.removeEventListener('click', handleClickCapture, true);
      window.clearTimeout(timer);
    };
  }, [clearSuppressedClick]);

  const armSuppressClickOnRelease = useCallback(
    (pointerId: number | undefined) => {
      clearSuppressedClick();
      const handleRelease = (releaseEvent: PointerEvent) => {
        if (releaseEvent.pointerId !== pointerId) {
          return;
        }
        armSuppressNextClick();
      };
      const handleCancel = (cancelEvent: PointerEvent) => {
        if (cancelEvent.pointerId !== pointerId) {
          return;
        }
        clearSuppressedClick();
      };
      const handleBlur = () => {
        clearSuppressedClick();
      };
      window.addEventListener('pointerup', handleRelease);
      window.addEventListener('pointercancel', handleCancel);
      window.addEventListener('blur', handleBlur);
      suppressClickReleaseCleanupRef.current = () => {
        window.removeEventListener('pointerup', handleRelease);
        window.removeEventListener('pointercancel', handleCancel);
        window.removeEventListener('blur', handleBlur);
      };
    },
    [armSuppressNextClick, clearSuppressedClick]
  );

  const endMarqueeSession = useCallback(
    (
      options: {
        restoreSelection?: boolean;
        suppressClick?: boolean;
        suppressClickOnRelease?: boolean;
        skipStateUpdate?: boolean;
      } = {}
    ) => {
      const session = marqueeSessionRef.current;
      marqueeSessionRef.current = null;
      if (marqueeMoveRafRef.current !== null) {
        window.cancelAnimationFrame(marqueeMoveRafRef.current);
        marqueeMoveRafRef.current = null;
      }
      stopMarqueeAutoScroll();
      marqueeCleanupListenersRef.current?.();
      marqueeCleanupListenersRef.current = null;

      if (!options.skipStateUpdate) {
        setMarqueeRect(null);
        if (options.restoreSelection && session) {
          setSelectedPaths(session.baseSelectedPaths);
          setLastSelectedIndex(session.baseLastSelectedIndex);
        }
      }
      if (options.suppressClick && session?.active) {
        armSuppressNextClick();
      } else if (options.suppressClickOnRelease && session?.active) {
        armSuppressClickOnRelease(session.pointerId);
      }
    },
    [armSuppressClickOnRelease, armSuppressNextClick, stopMarqueeAutoScroll]
  );

  const updateMarqueeSelection = useCallback((session: MarqueeDragSession) => {
    const content = contentRef.current;
    const currentLayout = gridLayoutRef.current;
    if (!content || !currentLayout) {
      return;
    }

    const rect = content.getBoundingClientRect();
    const measuredWidth = content.clientWidth || gridLayoutInputRef.current.contentWidth;
    const maxWidth = Math.max(
      content.scrollWidth,
      measuredWidth,
      currentLayout.itemSize + CONTACT_SHEET_HORIZONTAL_PADDING
    );
    const maxHeight = Math.max(
      content.scrollHeight,
      content.clientHeight,
      currentLayout.totalContentHeight
    );
    const currentContent = clampMarqueePoint(
      {
        x: session.lastClient.x - rect.left + content.scrollLeft,
        y: session.lastClient.y - rect.top + content.scrollTop,
      },
      maxWidth,
      maxHeight
    );
    const nextRect = normalizeMarqueeRect(session.startContent, currentContent);
    setMarqueeRect(nextRect);

    const results = searchResultsRef.current;
    const intersectingIndices = getIntersectingIndicesInLayout(
      nextRect,
      currentLayout,
      measuredWidth,
      results.length
    );
    const intersectingPaths = intersectingIndices.map((index) => results[index].image.path);
    setSelectedPaths(
      applyMarqueeSelection(session.baseSelectedPaths, intersectingPaths, session.mode)
    );
    if (intersectingIndices.length > 0) {
      setLastSelectedIndex(intersectingIndices[intersectingIndices.length - 1]);
    } else if (session.mode === 'replace') {
      setLastSelectedIndex(null);
    }
  }, []);

  const startMarqueeAutoScrollIfNeeded = useCallback(() => {
    if (marqueeAutoScrollRafRef.current !== null) {
      return;
    }

    const step = () => {
      marqueeAutoScrollRafRef.current = null;
      const session = marqueeSessionRef.current;
      const content = contentRef.current;
      if (!session?.active || !content) {
        return;
      }

      const rect = content.getBoundingClientRect();
      const velocity = calculateAutoScrollVelocity(session.lastClient.y, rect.top, rect.bottom);
      if (velocity === 0) {
        return;
      }

      const domMaxScrollTop = content.scrollHeight - content.clientHeight;
      const maxScrollTop =
        content.scrollHeight > 0
          ? Math.max(0, domMaxScrollTop)
          : (gridLayoutRef.current?.maxScrollTop ?? 0);
      const previousScrollTop = content.scrollTop;
      const nextScrollTop = Math.max(0, Math.min(maxScrollTop, previousScrollTop + velocity));
      if (nextScrollTop === previousScrollTop) {
        return;
      }

      content.scrollTop = nextScrollTop;
      const appliedScrollTop = content.scrollTop;
      if (appliedScrollTop === previousScrollTop) {
        return;
      }

      pendingScrollTopRef.current = appliedScrollTop;
      setScrollTop(appliedScrollTop);
      updateMarqueeSelection(session);
      marqueeAutoScrollRafRef.current = window.requestAnimationFrame(step);
    };

    const session = marqueeSessionRef.current;
    const content = contentRef.current;
    if (!session?.active || !content) {
      return;
    }
    const rect = content.getBoundingClientRect();
    if (calculateAutoScrollVelocity(session.lastClient.y, rect.top, rect.bottom) !== 0) {
      marqueeAutoScrollRafRef.current = window.requestAnimationFrame(step);
    }
  }, [updateMarqueeSelection]);

  const handleContentPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    clearSuppressedClick();
    if (event.button !== 0 || event.isPrimary === false || event.pointerType === 'touch') {
      return;
    }

    const content = contentRef.current;
    const currentLayout = gridLayoutRef.current;
    if (!content || !currentLayout || searchResultsRef.current.length === 0) {
      return;
    }

    const rect = content.getBoundingClientRect();
    const localX = event.clientX - rect.left;
    const localY = event.clientY - rect.top;
    if (
      (content.clientWidth > 0 && localX > content.clientWidth) ||
      (content.clientHeight > 0 && localY > content.clientHeight)
    ) {
      return;
    }

    endMarqueeSession();

    const measuredWidth = content.clientWidth || gridLayoutInputRef.current.contentWidth;
    const maxWidth = Math.max(
      content.scrollWidth,
      measuredWidth,
      currentLayout.itemSize + CONTACT_SHEET_HORIZONTAL_PADDING
    );
    const maxHeight = Math.max(
      content.scrollHeight,
      content.clientHeight,
      currentLayout.totalContentHeight
    );
    const startClient: MarqueePoint = { x: event.clientX, y: event.clientY };
    const startContent = clampMarqueePoint(
      {
        x: localX + content.scrollLeft,
        y: localY + content.scrollTop,
      },
      maxWidth,
      maxHeight
    );
    const session: MarqueeDragSession = {
      pointerId: event.pointerId,
      startClient,
      lastClient: startClient,
      startContent,
      baseSelectedPaths: [...selectedPathsRef.current],
      baseLastSelectedIndex: lastSelectedIndexRef.current,
      mode: resolveMarqueeSelectionMode(event),
      active: false,
    };
    marqueeSessionRef.current = session;

    const handlePointerMove = (moveEvent: PointerEvent) => {
      if (moveEvent.pointerId !== session.pointerId) {
        return;
      }
      session.lastClient = { x: moveEvent.clientX, y: moveEvent.clientY };
      if (!session.active) {
        if (!hasExceededDragThreshold(session.startClient, session.lastClient)) {
          return;
        }
        session.active = true;
        window.getSelection?.()?.removeAllRanges?.();
        updateMarqueeSelection(session);
        startMarqueeAutoScrollIfNeeded();
        return;
      }
      if (marqueeMoveRafRef.current === null) {
        marqueeMoveRafRef.current = window.requestAnimationFrame(() => {
          marqueeMoveRafRef.current = null;
          if (marqueeSessionRef.current === session && session.active) {
            updateMarqueeSelection(session);
            startMarqueeAutoScrollIfNeeded();
          }
        });
      }
    };

    const handlePointerUp = (upEvent: PointerEvent) => {
      if (upEvent.pointerId !== session.pointerId) {
        return;
      }
      if (marqueeMoveRafRef.current !== null) {
        window.cancelAnimationFrame(marqueeMoveRafRef.current);
        marqueeMoveRafRef.current = null;
        if (session.active) {
          updateMarqueeSelection(session);
        }
      }
      endMarqueeSession({ suppressClick: session.active });
    };

    const handlePointerCancel = (cancelEvent: PointerEvent) => {
      if (cancelEvent.pointerId !== session.pointerId) {
        return;
      }
      endMarqueeSession({ restoreSelection: session.active });
    };

    const handleWindowBlur = () => {
      endMarqueeSession();
    };

    const handleEscapeKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key === 'Escape' && session.active) {
        keyEvent.preventDefault();
        keyEvent.stopPropagation();
        keyEvent.stopImmediatePropagation();
        endMarqueeSession({ restoreSelection: true, suppressClickOnRelease: true });
      }
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerCancel);
    window.addEventListener('blur', handleWindowBlur);
    window.addEventListener('keydown', handleEscapeKeyDown, true);
    marqueeCleanupListenersRef.current = () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerCancel);
      window.removeEventListener('blur', handleWindowBlur);
      window.removeEventListener('keydown', handleEscapeKeyDown, true);
    };
  };

  useEffect(() => {
    const owner = thumbnailOwnerRef.current;
    return () => {
      evictThumbnailsExcept(new Set(), undefined, new Set(), owner);
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
      }
      endMarqueeSession({ skipStateUpdate: true });
      clearSuppressedClick();
    };
  }, [clearSuppressedClick, endMarqueeSession]);

  useEffect(() => {
    const visiblePaths = new Set(searchResults.map(({ image }) => image.path));
    setSelectedPaths((current) => current.filter((path) => visiblePaths.has(path)));
    setLastSelectedIndex(null);
  }, [searchResults]);

  useEffect(() => {
    pendingScrollTopRef.current = 0;
    setScrollTop(0);
    if (contentRef.current) {
      contentRef.current.scrollTop = 0;
    }
  }, [normalizedQuery]);

  const handleScroll = (event: UIEvent<HTMLDivElement>) => {
    if (tileContextMenu) {
      setTileContextMenu(null);
    }
    const nextScrollTop = event.currentTarget.scrollTop;
    pendingScrollTopRef.current = nextScrollTop;
    if (scrollRafRef.current !== null) return;

    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      setScrollTop(pendingScrollTopRef.current);
    });
  };

  const handlePageScroll = useCallback(
    (event: KeyboardEvent) => {
      if (event.key !== 'PageUp' && event.key !== 'PageDown') return;

      const content = contentRef.current;
      if (!content) return;

      event.preventDefault();
      event.stopPropagation();

      const pageHeight = content.clientHeight || layout.rowPitch;
      const direction = event.key === 'PageDown' ? 1 : -1;
      const maxScrollTop = Math.max(0, content.scrollHeight - content.clientHeight);
      const nextScrollTop = Math.max(
        0,
        Math.min(maxScrollTop, content.scrollTop + direction * pageHeight)
      );

      content.scrollTo({
        top: nextScrollTop,
        behavior: 'auto',
      });
      pendingScrollTopRef.current = nextScrollTop;
      setScrollTop(nextScrollTop);
    },
    [layout.rowPitch]
  );

  const handleSelect = useCallback(
    (result: ContactSheetSearchResult) => {
      setCurrentIndex(result.sourceIndex);
      setViewMode('viewer');
    },
    [setCurrentIndex, setViewMode]
  );

  const handleOpenInViewer = useCallback(
    (result: ContactSheetSearchResult) => {
      setQuickPreviewOpenedAt(null);
      setCurrentIndex(result.sourceIndex);
      if (isProjectorOpen) {
        void onExitGridView();
        return;
      }
      setViewMode('viewer');
    },
    [isProjectorOpen, onExitGridView, setCurrentIndex, setViewMode]
  );

  const handleSelectForProjector = (result: ContactSheetSearchResult) => {
    setCurrentIndex(result.sourceIndex);
  };

  const handleGridItemClick = (
    event: MouseEvent<HTMLButtonElement>,
    resultIndex: number,
    result: ContactSheetSearchResult
  ) => {
    if (tileContextMenu) {
      setTileContextMenu(null);
    }

    if (event.shiftKey) {
      if (lastSelectedIndex === null) {
        setSelectedPaths([result.image.path]);
        setLastSelectedIndex(resultIndex);
        setCurrentIndex(result.sourceIndex);
        return;
      }
      setSelectedPaths((current) =>
        selectRangePaths(displayedImages, lastSelectedIndex, resultIndex, current)
      );
      setLastSelectedIndex(resultIndex);
      setCurrentIndex(result.sourceIndex);
      return;
    }

    if (event.ctrlKey || event.metaKey) {
      setSelectedPaths((current) => toggleSelectionPath(current, result.image.path));
      setLastSelectedIndex(resultIndex);
      setCurrentIndex(result.sourceIndex);
      return;
    }

    if (markingMode) {
      setLastSelectedIndex(resultIndex);
      setCurrentIndex(result.sourceIndex);
      useViewerStore.getState().toggleMarkedPath(result.image.path);
      return;
    }

    if (isProjectorOpen) {
      handleSelectForProjector(result);
      return;
    }

    setCurrentIndex(result.sourceIndex);
    setQuickPreviewOpenedAt(Date.now());
    setGridPreviewPath(result.image.path);
  };

  const handleGridItemDoubleClick = (
    event: MouseEvent<HTMLButtonElement>,
    result: ContactSheetSearchResult
  ) => {
    event.preventDefault();
    event.stopPropagation();
    handleOpenInViewer(result);
  };

  const resolveGridLongPressTarget = useCallback((event: PointerEvent) => {
    const content = contentRef.current;
    const target = event.target as HTMLElement | null;
    if (!content || !target) {
      return null;
    }

    const rect = content.getBoundingClientRect();
    const localX = event.clientX - rect.left;
    const localY = event.clientY - rect.top;
    if (localX > content.clientWidth || localY > content.clientHeight) {
      return null;
    }

    const gridItem = target.closest('.grid-item');
    const imagePath = gridItem?.getAttribute('data-image-path');
    if (!imagePath) {
      return null;
    }

    return searchResultsRef.current.find((entry) => entry.image.path === imagePath) ?? null;
  }, []);

  const handleGridLongPress = useCallback(
    ({ x, y, resolved }: { x: number; y: number; resolved: ContactSheetSearchResult }) => {
      endMarqueeSession({ restoreSelection: Boolean(marqueeSessionRef.current?.active) });
      contactSheetRootRef.current
        ?.querySelectorAll('details[open]')
        .forEach((menu) => ((menu as HTMLDetailsElement).open = false));
      setTileContextMenu({
        x,
        y,
        result: resolved,
        touchFriendly: true,
      });
    },
    [endMarqueeSession]
  );

  const { holdFeedback: longPressFeedback, shouldSuppressNativeContextMenu } =
    useLongPressContextMenu({
      enabled: !gridPreviewPath,
      containerRef: contentRef,
      resolveTarget: resolveGridLongPressTarget,
      onLongPress: handleGridLongPress,
    });

  const handleGridItemContextMenu = (
    event: MouseEvent<HTMLButtonElement>,
    result: ContactSheetSearchResult
  ) => {
    event.preventDefault();
    event.stopPropagation();
    if (shouldSuppressNativeContextMenu()) {
      return;
    }
    contactSheetRootRef.current
      ?.querySelectorAll('details[open]')
      .forEach((menu) => ((menu as HTMLDetailsElement).open = false));
    setTileContextMenu({
      x: event.clientX,
      y: event.clientY,
      result,
      touchFriendly: shouldUseTouchMenuPresentation(
        'contextmenu',
        getContextMenuPointerType(event.nativeEvent as PointerEvent)
      ),
    });
  };

  const removeMovedImages = (paths: string[]) => {
    useViewerStore.getState().removeImagesByPaths(paths);
  };

  const handleTransferPaths = async (
    targetPaths: string[],
    destination: QuickDestination,
    mode: 'copy' | 'move'
  ) => {
    if (targetPaths.length === 0) {
      return;
    }

    const result = await transferImagesToDestination(targetPaths, destination, mode);
    if (mode === 'move') {
      const movedPaths = new Set(result.successes.map((success) => success.sourcePath));
      if (movedPaths.size > 0) {
        removeMovedImages([...movedPaths]);
        setSelectedPaths((current) => current.filter((path) => !movedPaths.has(path)));
      }
    }
    showTransferResultMessage(result, destination, mode);
  };

  const handleBulkTransfer = async (destination: QuickDestination, mode: 'copy' | 'move') => {
    const activeImagePath =
      currentIndex >= 0 && currentIndex < images.length ? images[currentIndex]?.path : undefined;
    const targetPaths =
      selectedPaths.length > 0 ? selectedPaths : activeImagePath ? [activeImagePath] : [];
    await handleTransferPaths(targetPaths, destination, mode);
  };

  const handleChooseTransferFolderForPaths = async (
    targetPaths: string[],
    mode: 'copy' | 'move'
  ) => {
    const destination = await chooseQuickDestinationFolder();
    if (!destination) {
      return;
    }

    await handleTransferPaths(targetPaths, destination, mode);
  };

  const handleChooseTransferFolder = async (mode: 'copy' | 'move') => {
    const destination = await chooseQuickDestinationFolder();
    if (!destination) {
      return;
    }

    await handleBulkTransfer(destination, mode);
  };

  const handleSelectAll = () => {
    setSelectedPaths(displayedImages.map((image) => image.path));
    setLastSelectedIndex(Math.max(0, currentResultIndex));
  };

  const handleClearSelection = () => {
    setSelectedPaths([]);
    setLastSelectedIndex(null);
  };

  const runBulkCurationAction = useCallback(
    async (action: () => Promise<void>) => {
      if (!hasSelection || bulkCurationPendingRef.current) {
        return;
      }

      bulkCurationPendingRef.current = true;
      setBulkCurationPending(true);
      try {
        await action();
      } finally {
        bulkCurationPendingRef.current = false;
        setBulkCurationPending(false);
      }
    },
    [hasSelection]
  );

  const handleBulkFavorite = useCallback(
    async (favorite: boolean) => {
      await runBulkCurationAction(() => setFavoriteForPaths([...selectedPaths], favorite));
    },
    [runBulkCurationAction, selectedPaths, setFavoriteForPaths]
  );

  const handleBulkRating = useCallback(
    async (rating: number) => {
      await runBulkCurationAction(() => setRatingForPaths([...selectedPaths], rating));
    },
    [runBulkCurationAction, selectedPaths, setRatingForPaths]
  );

  const handleBulkMark = useCallback(
    (mark: boolean) => {
      const selectedSnapshot = [...selectedPaths];
      useViewerStore.getState().updateMarkedPaths(selectedSnapshot, mark);
    },
    [selectedPaths]
  );

  const closeMarkedActionsMenu = () => {
    if (markedActionsMenuRef.current) markedActionsMenuRef.current.open = false;
    setMarkedTransferMenuMode(null);
  };

  const handleMarkAllVisible = () => {
    useViewerStore.getState().updateMarkedPaths(
      displayedImages.map((image) => image.path),
      true
    );
  };

  const handleJumpToLastMarked = () => {
    const currentMarkedPaths = useViewerStore.getState().markedPaths;
    const lastMarkedPath = currentMarkedPaths[currentMarkedPaths.length - 1];
    if (!lastMarkedPath) return;

    setSearchQuery('');
    const state = useViewerStore.getState();
    if (state.curationFilter !== 'all') state.setCurationFilter('all');
    const allImages = useViewerStore.getState().images;
    const targetKey = normalizeContactSheetPath(lastMarkedPath);
    const targetIndex = allImages.findIndex(
      (image) => normalizeContactSheetPath(image.path) === targetKey
    );
    if (targetIndex < 0) return;

    useViewerStore.getState().setCurrentIndex(targetIndex);
    closeMarkedActionsMenu();
  };

  const handleDeleteMarked = async () => {
    const markedSnapshot = [...useViewerStore.getState().markedPaths];
    if (markedSnapshot.length === 0) return;

    await deleteImages({
      imagePaths: markedSnapshot,
      removeImagesByPaths: useViewerStore.getState().removeImagesByPaths,
    });
    closeMarkedActionsMenu();
  };

  const handleMarkedTransfer = async (destination: QuickDestination, mode: 'copy' | 'move') => {
    const markedSnapshot = [...useViewerStore.getState().markedPaths];
    if (markedSnapshot.length === 0) return;

    const result = await transferImagesToDestination(markedSnapshot, destination, mode);
    const successfulPaths = new Set(result.successes.map((success) => success.sourcePath));
    const failedPaths = markedSnapshot.filter((path) => !successfulPaths.has(path));
    if (mode === 'move' && successfulPaths.size > 0) {
      useViewerStore.getState().removeImagesByPaths([...successfulPaths]);
    }
    useViewerStore.getState().setMarkedPaths(failedPaths);
    showTransferResultMessage(result, destination, mode);
    closeMarkedActionsMenu();
  };

  const handleChooseMarkedTransferFolder = async (mode: 'copy' | 'move') => {
    const destination = await chooseQuickDestinationFolder();
    if (!destination) return;
    await handleMarkedTransfer(destination, mode);
  };

  const renderMarkedTransferSubmenu = (mode: 'copy' | 'move') => {
    const isExpanded = markedTransferMenuMode === mode;
    const isCopy = mode === 'copy';
    const summaryLabel = isCopy ? 'Copy to Folder...' : 'Move to Folder...';
    const summaryAriaLabel = `${isCopy ? 'Copy' : 'Move'} marked images to a destination`;
    const toggleSubmenu = (event: MouseEvent<HTMLElement>) => {
      event.preventDefault();
      setMarkedTransferMenuMode((current) => (current === mode ? null : mode));
    };

    return (
      <details className="top-bar-submenu marked-actions-transfer-submenu" open={isExpanded}>
        <summary
          className="top-bar-menu-item marked-actions-menu-item"
          aria-expanded={isExpanded}
          aria-label={summaryAriaLabel}
          onClick={toggleSubmenu}
        >
          <span>{summaryLabel}</span>
          <span className="marked-actions-disclosure" aria-hidden="true">
            ▾
          </span>
        </summary>
        <div className="top-bar-submenu-panel">
          {quickDestinations.map((destination) => (
            <button
              key={`${mode}:${destination.id}`}
              className="top-bar-menu-item"
              onClick={() => void handleMarkedTransfer(destination, mode)}
              type="button"
            >
              {destination.label}
            </button>
          ))}
          {quickDestinations.length === 0 && (
            <span className="top-bar-menu-empty">
              No destinations configured yet. Use Choose Folder or add saved folders in Settings.
            </span>
          )}
          <button
            className="top-bar-menu-item"
            onClick={() => void handleChooseMarkedTransferFolder(mode)}
            type="button"
          >
            Choose Folder...
          </button>
        </div>
      </details>
    );
  };

  const handleGridThumbnailSizeChange = (nextSize: number) => {
    rememberGridAnchor();
    setGridThumbnailSize(nextSize);
  };

  const handleCopyCurrent = async () => {
    await copyCurrentImage(currentImagePath);
  };

  const handleCopyCurrentPath = async () => {
    await copyCurrentImagePath(currentImagePath);
  };

  const handleDeleteCurrent = useCallback(
    async (options?: { skipConfirmation?: boolean }) => {
      await deleteCurrentImage({
        currentImagePath,
        removeImagesByPaths: useViewerStore.getState().removeImagesByPaths,
        skipConfirmation: options?.skipConfirmation,
      });
    },
    [currentImagePath]
  );

  const handleDeleteSelected = useCallback(
    async (options?: { skipConfirmation?: boolean }) => {
      if (selectedPaths.length === 0) {
        return;
      }

      await deleteImages({
        imagePaths: selectedPaths,
        removeImagesByPaths: useViewerStore.getState().removeImagesByPaths,
        skipConfirmation: options?.skipConfirmation,
      });
      const remainingPaths = new Set(useViewerStore.getState().images.map((image) => image.path));
      setSelectedPaths((current) => current.filter((path) => remainingPaths.has(path)));
    },
    [selectedPaths]
  );

  const handleOpenInEditor = async () => {
    await openCurrentImageInEditor(currentImagePath, externalEditorPath, externalEditorLabel);
  };

  const handleReveal = async () => {
    await revealCurrentImage(currentImagePath);
  };

  const handleToggleFavorite = async () => {
    if (!currentImagePath) {
      return;
    }

    await toggleFavorite(currentImagePath);
  };

  const handleToggleFullscreen = async () => {
    try {
      const appWindow = getCurrentWindow();
      const nextFullscreen = !isFullscreen;
      await appWindow.setFullscreen(nextFullscreen);
      setFullscreen(nextFullscreen);
    } catch (err) {
      console.error('Failed to toggle fullscreen:', err);
    }
  };

  const handleToggleCrop = () => {
    if (cropDisabledByRotation) {
      return;
    }

    if (pendingCropPreview) {
      useViewerStore.getState().clearCropPreview();
    }
    void onExitGridView().then((didExit) => {
      if (!didExit) {
        return;
      }
      enterCropMode();
    });
  };

  const handleStartSlideshow = async () => {
    const didExit = await onExitGridView();
    if (!didExit) {
      return;
    }

    await onStartSlideshow();
  };

  const renderQuickDestinationMenu = (mode: 'copy' | 'move') => (
    <div className="top-bar-submenu-panel">
      {quickDestinations.length === 0 ? (
        <span className="top-bar-menu-empty">
          No destinations configured yet. Use Choose Folder or add saved folders in Settings.
        </span>
      ) : (
        quickDestinations.map((destination) => (
          <button
            key={destination.id}
            className="top-bar-menu-item"
            onClick={() => void handleBulkTransfer(destination, mode)}
            type="button"
          >
            {destination.label}
          </button>
        ))
      )}
      <button
        className="top-bar-menu-item"
        onClick={() => void handleChooseTransferFolder(mode)}
        type="button"
      >
        Choose Folder...
      </button>
      <button className="top-bar-menu-item" onClick={() => setShowSettings(true)} type="button">
        Manage Saved Folders
      </button>
    </div>
  );

  const renderBulkQuickDestinationMenu = (mode: 'copy' | 'move') => (
    <details className="top-bar-submenu contact-sheet-bulk-menu">
      <summary
        className="top-bar-menu-item"
        aria-label={`${mode === 'copy' ? 'Copy' : 'Move'} selected images`}
      >
        {mode === 'copy' ? 'Copy To' : 'Move To'}
      </summary>
      {renderQuickDestinationMenu(mode)}
    </details>
  );

  const handleCloseProjector = async () => {
    await closeSecondaryWindow();
    await refreshProjectorState();
  };

  const handleToggleProjector = async () => {
    if (isProjectorOpen) {
      await handleCloseProjector();
      return;
    }

    await openSecondaryWindow();
    if (openProjectorInGridView && useViewerStore.getState().viewMode !== 'grid') {
      useViewerStore.getState().setViewMode('grid');
    }
    await refreshProjectorState();
  };

  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target) {
        return;
      }

      const menuRoot = target.closest('.top-bar-menu, .top-bar-submenu');
      if (menuRoot && contactSheetRootRef.current?.contains(menuRoot)) {
        return;
      }

      contactSheetRootRef.current
        ?.querySelectorAll('details[open]')
        .forEach((menu) => ((menu as HTMLDetailsElement).open = false));
    };

    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  }, []);

  const quickPreviewResolution = useMemo(() => {
    if (!gridPreviewPath) {
      return null;
    }
    const normalizedPreviewPath = normalizeContactSheetPath(gridPreviewPath);
    const searchIndex = resultIndexByPath.get(normalizedPreviewPath);
    if (searchIndex !== undefined && searchResults[searchIndex]) {
      return {
        result: searchResults[searchIndex],
        resultIndex: searchIndex,
        totalResults: searchResults.length,
      };
    }
    const imageIndex = images.findIndex(
      (image) => normalizeContactSheetPath(image.path) === normalizedPreviewPath
    );
    if (imageIndex >= 0 && images[imageIndex]) {
      return {
        result: { image: images[imageIndex], sourceIndex: imageIndex },
        resultIndex: -1,
        totalResults: searchResults.length,
      };
    }
    return null;
  }, [gridPreviewPath, images, resultIndexByPath, searchResults]);

  const focusGridCellByPath = useCallback((path: string | null) => {
    if (!path) {
      return;
    }
    const targetCell = Array.from(
      gridRef.current?.querySelectorAll<HTMLButtonElement>('[role="gridcell"]') ?? []
    ).find((cell) => cell.dataset.imagePath === path);
    targetCell?.focus({ preventScroll: true });
  }, []);

  const handleCloseQuickPreview = useCallback(() => {
    const returnPath = gridPreviewPath ?? currentImagePath;
    setQuickPreviewOpenedAt(null);
    setGridPreviewPath(null);
    focusGridCellByPath(returnPath);
  }, [currentImagePath, focusGridCellByPath, gridPreviewPath, setGridPreviewPath]);

  const handleStepQuickPreview = useCallback(
    (direction: -1 | 1) => {
      if (!quickPreviewResolution || searchResults.length === 0) {
        return;
      }
      const nextIndex =
        quickPreviewResolution.resultIndex >= 0
          ? quickPreviewResolution.resultIndex + direction
          : direction > 0
            ? 0
            : searchResults.length - 1;
      const nextResult = searchResults[nextIndex];
      if (!nextResult) {
        return;
      }
      setQuickPreviewOpenedAt(null);
      setCurrentIndex(nextResult.sourceIndex);
      setGridPreviewPath(nextResult.image.path, { recordHistory: false });
    },
    [quickPreviewResolution, searchResults, setCurrentIndex, setGridPreviewPath]
  );

  const handleCloseTileContextMenu = useCallback(() => {
    setTileContextMenu(null);
  }, []);

  useEffect(() => {
    if (selectedPaths.length <= 1) return;

    const handleMultiSelectKeyDown = (event: KeyboardEvent) => {
      if (tileContextMenu || gridPreviewPath) return;
      const { showSettings, showCommandPalette } = useViewerStore.getState();
      if (showSettings || showCommandPalette) return;

      const target = event.target as HTMLElement | null;
      if (target === searchInputRef.current || isEditableKeyboardTarget(target)) return;
      if (isInteractiveTargetOutsideGrid(event.target, gridRef.current)) return;

      dispatchContactSheetMultiSelectShortcut(event, {
        selectedPaths,
        curationByPath,
        markedPathSet,
        onBulkFavorite: handleBulkFavorite,
        onBulkMark: handleBulkMark,
        onBulkRating: handleBulkRating,
        onCopyPaths: copyImagePaths,
      });
    };

    window.addEventListener('keydown', handleMultiSelectKeyDown, true);
    return () => window.removeEventListener('keydown', handleMultiSelectKeyDown, true);
  }, [
    curationByPath,
    gridPreviewPath,
    handleBulkFavorite,
    handleBulkMark,
    handleBulkRating,
    markedPathSet,
    selectedPaths,
    tileContextMenu,
  ]);

  useEffect(() => {
    // fallow-ignore-next-line complexity -- keyboard grid navigation boundary
    const handleKeyDown = (e: KeyboardEvent) => {
      const { showSettings, showCommandPalette } = useViewerStore.getState();
      if (showSettings || showCommandPalette) {
        return;
      }

      const target = e.target as HTMLElement | null;
      const isSearchInput = target === searchInputRef.current;

      if (e.key.toLowerCase() === 'f' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        return;
      }

      if (e.key === 'Escape') {
        if (tileContextMenu) {
          e.preventDefault();
          setTileContextMenu(null);
          return;
        }
        if (gridPreviewPath) {
          e.preventDefault();
          handleCloseQuickPreview();
          return;
        }
        const openDetailsList = contactSheetRootRef.current?.querySelectorAll('details[open]');
        const openDetails = openDetailsList?.[openDetailsList.length - 1];
        if (openDetails instanceof HTMLDetailsElement) {
          e.preventDefault();
          openDetails.open = false;
          const summary = openDetails.querySelector('summary');
          if (summary instanceof HTMLElement) {
            summary.focus();
          }
          return;
        }
        if (searchMode === 'ai' && aiSearchQuery.trim() !== '') {
          e.preventDefault();
          setAiSearchQuery('');
          searchInputRef.current?.focus();
          return;
        }
        if (normalizedQuery !== '') {
          e.preventDefault();
          setSearchQuery('');
          searchInputRef.current?.focus();
          return;
        }
        e.preventDefault();
        void onExitGridView();
        return;
      }

      if (tileContextMenu || gridPreviewPath) {
        return;
      }

      if (isSearchInput) {
        return;
      }

      if (e.altKey) {
        return;
      }

      if (isInteractiveTargetOutsideGrid(e.target, gridRef.current)) return;
      if (e.key === 'Enter') {
        if (target?.closest('[role="gridcell"]')) {
          e.preventDefault();
          const result = searchResults[currentResultIndex];
          if (result) handleSelect(result);
        }
        return;
      }

      const resultIndex = currentResultIndex >= 0 ? currentResultIndex : 0;
      const moveTo = (destination: number) => {
        const result = searchResults[destination];
        if (!result) return;
        if (e.shiftKey) {
          const anchor = lastSelectedIndex ?? resultIndex;
          setSelectedPaths((current) =>
            selectRangePaths(displayedImages, anchor, destination, current)
          );
          setLastSelectedIndex(anchor);
        }
        setCurrentIndex(result.sourceIndex);
      };
      if (e.key === 'ArrowRight') {
        e.preventDefault();
        moveTo(Math.min(searchResults.length - 1, resultIndex + 1));
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        moveTo(Math.max(0, resultIndex - 1));
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        moveTo(Math.min(searchResults.length - 1, resultIndex + columns));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        moveTo(Math.max(0, resultIndex - columns));
      } else if (e.key === 'Home') {
        e.preventDefault();
        if (searchResults[0]) setCurrentIndex(searchResults[0].sourceIndex);
      } else if (e.key === 'End') {
        e.preventDefault();
        const result = searchResults[searchResults.length - 1];
        if (result) setCurrentIndex(result.sourceIndex);
      } else if (e.key === 'PageUp' || e.key === 'PageDown') {
        handlePageScroll(e);
      } else if (e.key === 'Delete' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        if (selectedPaths.length > 0) {
          void handleDeleteSelected({ skipConfirmation: e.shiftKey });
        } else {
          void handleDeleteCurrent({ skipConfirmation: e.shiftKey });
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    aiSearchQuery,
    columns,
    currentResultIndex,
    currentIndex,
    displayedImages,
    gridPreviewPath,
    handleCloseQuickPreview,
    handleDeleteCurrent,
    handleDeleteSelected,
    handlePageScroll,
    handleSelect,
    normalizedQuery,
    onExitGridView,
    searchMode,
    searchResults,
    selectedPaths.length,
    layout.rowPitch,
    lastSelectedIndex,
    setCurrentIndex,
    tileContextMenu,
  ]);

  const tileHandlersRef = useRef({
    onClick: handleGridItemClick,
    onDoubleClick: handleGridItemDoubleClick,
    onContextMenu: handleGridItemContextMenu,
    onSelect: handleSelect,
  });
  tileHandlersRef.current = {
    onClick: handleGridItemClick,
    onDoubleClick: handleGridItemDoubleClick,
    onContextMenu: handleGridItemContextMenu,
    onSelect: handleSelect,
  };

  const handleMemoTileClick = useCallback(
    (
      event: MouseEvent<HTMLButtonElement>,
      resultIndex: number,
      result: ContactSheetSearchResult
    ) => {
      tileHandlersRef.current.onClick(event, resultIndex, result);
    },
    []
  );

  const handleMemoTileDoubleClick = useCallback(
    (event: MouseEvent<HTMLButtonElement>, result: ContactSheetSearchResult) => {
      tileHandlersRef.current.onDoubleClick(event, result);
    },
    []
  );

  const handleMemoTileContextMenu = useCallback(
    (event: MouseEvent<HTMLButtonElement>, result: ContactSheetSearchResult) => {
      tileHandlersRef.current.onContextMenu(event, result);
    },
    []
  );

  const handleMemoTileKeyDown = useCallback(
    (
      event: ReactKeyboardEvent<HTMLButtonElement>,
      resultIndex: number,
      result: ContactSheetSearchResult
    ) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        tileHandlersRef.current.onSelect(result);
      } else if (event.key === ' ') {
        event.preventDefault();
        event.stopPropagation();
        setSelectedPaths((current) => toggleSelectionPath(current, result.image.path));
        setLastSelectedIndex(resultIndex);
      }
    },
    []
  );

  const focusableTilePath =
    searchResults[currentResultIndex]?.image.path ?? displayedImages[0]?.path;

  return (
    <div className="contact-sheet-overlay" ref={contactSheetRootRef}>
      <div className="contact-sheet-header">
        <div className="header-left">
          <h2>Contact Sheet</h2>
          <span className="image-count">
            {normalizedQuery || isAiFiltered
              ? `${searchResults.length} of ${images.length} images`
              : `${images.length} ${getCurationFilterCountLabel(curationFilter)}`}
          </span>
          {selectedPaths.length > 0 && (
            <span className="image-count">{selectedPaths.length} selected</span>
          )}
          <span className="image-count" aria-live="polite">
            {markedPaths.length} marked
          </span>
        </div>
        <div className="contact-sheet-search">
          <div className="contact-sheet-search-mode" role="group" aria-label="Search mode">
            <button
              type="button"
              className={`contact-sheet-search-mode-btn ${searchMode === 'filename' ? 'active' : ''}`}
              aria-pressed={searchMode === 'filename'}
              onClick={() => {
                setSearchMode('filename');
                searchInputRef.current?.focus();
              }}
            >
              Filename
            </button>
            <button
              type="button"
              className={`contact-sheet-search-mode-btn ${searchMode === 'ai' ? 'active' : ''}`}
              aria-pressed={searchMode === 'ai'}
              onClick={() => {
                setSearchMode('ai');
                searchInputRef.current?.focus();
              }}
            >
              AI
            </button>
          </div>
          <label htmlFor="contact-sheet-search-input">
            {searchMode === 'ai' ? 'AI semantic search' : 'Search filenames'}
          </label>
          <div className="contact-sheet-search-control">
            {searchMode === 'filename' ? (
              <>
                <input
                  ref={searchInputRef}
                  id="contact-sheet-search-input"
                  type="search"
                  value={searchQuery}
                  onChange={(event) => setSearchQuery(event.target.value)}
                  placeholder="Search name, EXIF, prompt, caption, rating:4+..."
                  aria-label="Search filenames"
                />
                {searchQuery !== '' && (
                  <button
                    type="button"
                    className="contact-sheet-search-clear"
                    aria-label="Clear filename search"
                    onClick={() => {
                      setSearchQuery('');
                      searchInputRef.current?.focus();
                    }}
                  >
                    ×
                  </button>
                )}
              </>
            ) : (
              <>
                <input
                  ref={searchInputRef}
                  id="contact-sheet-search-input"
                  type="search"
                  className="contact-sheet-ai-search-input"
                  value={aiSearchQuery}
                  onChange={(event) => setAiSearchQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      event.stopPropagation();
                      void useAiStore.getState().requestSemanticSearch(aiSearchQuery);
                    }
                  }}
                  placeholder="Describe what you're looking for (Enter to search)..."
                  aria-label="AI semantic search"
                />
                {aiSearchQuery !== '' && (
                  <button
                    type="button"
                    className="contact-sheet-search-clear contact-sheet-search-clear--ai"
                    aria-label="Clear AI search"
                    onClick={() => {
                      setAiSearchQuery('');
                      searchInputRef.current?.focus();
                    }}
                  >
                    ×
                  </button>
                )}
                <button
                  type="button"
                  className="contact-sheet-ai-search-submit"
                  aria-label="Run AI search"
                  disabled={aiSearchQuery.trim() === ''}
                  onClick={() => void useAiStore.getState().requestSemanticSearch(aiSearchQuery)}
                >
                  Search
                </button>
              </>
            )}
          </div>
        </div>
        <div className="contact-sheet-grid-controls">
          <div className="contact-sheet-mark-mode">
            <button
              className={`contact-sheet-mode-toggle ${markingMode ? 'active' : ''}`}
              type="button"
              aria-pressed={markingMode}
              onClick={() => setMarkingMode((enabled) => !enabled)}
            >
              Mark images
            </button>
            <button
              className={`contact-sheet-mode-toggle ${duplicateMode.isActive ? 'active' : ''}`}
              type="button"
              aria-pressed={duplicateMode.isActive}
              disabled={images.length < 2}
              title="Find near-duplicate photo clusters"
              onClick={() => void requestFindDuplicates()}
            >
              Duplicates
            </button>
            <button
              className={`contact-sheet-mode-toggle ${autoTagMode.isActive ? 'active' : ''}`}
              type="button"
              aria-pressed={autoTagMode.isActive}
              disabled={images.length === 0}
              title="Auto-tag photos by category"
              onClick={() => (autoTagMode.isActive ? exitAutoTagMode() : void requestAutoTag())}
            >
              Tags
            </button>
            <button
              className={`contact-sheet-mode-toggle ${bestShotMode.isActive ? 'active' : ''}`}
              type="button"
              aria-pressed={bestShotMode.isActive}
              disabled={images.length === 0}
              title="Rank best shots by aesthetic quality and sharpness"
              onClick={() =>
                bestShotMode.isActive ? exitBestShotMode() : void requestRankBestShots()
              }
            >
              Best
            </button>
            <button
              className={`contact-sheet-mode-toggle ${faceMode.isActive ? 'active' : ''}`}
              type="button"
              aria-pressed={faceMode.isActive}
              disabled={images.length === 0}
              title="Detect faces and score face focus sharpness"
              onClick={() => (faceMode.isActive ? exitFaceMode() : void requestDetectFaces())}
            >
              Faces
            </button>
            {markingMode && (
              <span className="contact-sheet-mark-help">
                Click images to mark or unmark. Enter opens the image.
              </span>
            )}
          </div>
          <div className="contact-sheet-zoom" role="group" aria-label="Grid zoom">
            <span className="contact-sheet-zoom-label">Grid zoom</span>
            <button
              className="contact-sheet-zoom-button"
              type="button"
              aria-label="Zoom grid out"
              disabled={gridThumbnailSize <= GRID_THUMBNAIL_MIN_SIZE}
              onClick={() => handleGridThumbnailSizeChange(gridThumbnailSize - GRID_THUMBNAIL_STEP)}
            >
              −
            </button>
            <input
              type="range"
              min={GRID_THUMBNAIL_MIN_SIZE}
              max={GRID_THUMBNAIL_MAX_SIZE}
              step={GRID_THUMBNAIL_STEP}
              value={gridThumbnailSize}
              aria-label="Grid thumbnail size"
              onChange={(event) => handleGridThumbnailSizeChange(Number(event.target.value))}
            />
            <button
              className="contact-sheet-zoom-button"
              type="button"
              aria-label="Zoom grid in"
              disabled={gridThumbnailSize >= GRID_THUMBNAIL_MAX_SIZE}
              onClick={() => handleGridThumbnailSizeChange(gridThumbnailSize + GRID_THUMBNAIL_STEP)}
            >
              +
            </button>
            <output className="contact-sheet-zoom-value">{gridThumbnailSize} px</output>
          </div>
        </div>
        <div className="top-bar-right header-actions">
          <div className="top-bar-group" aria-label="Navigation actions">
            <button
              className="top-bar-btn top-bar-btn--labeled has-tooltip"
              onClick={onGoHome}
              data-tooltip="Return to start screen"
              title="Return to start screen"
              aria-label="Return to start screen"
              id="btn-home-grid"
            >
              <span className="top-bar-btn-icon">⌂</span>
              <span className="top-bar-btn-label">Start</span>
            </button>
            <button
              className="top-bar-btn top-bar-btn--labeled has-tooltip"
              onClick={onOpenFile}
              data-tooltip="Open file (Ctrl+O)"
              title="Open file (Ctrl+O)"
              aria-label="Open file"
            >
              <span className="top-bar-btn-icon">📄</span>
              <span className="top-bar-btn-label">Open</span>
            </button>
            <button
              className="top-bar-btn top-bar-btn--labeled has-tooltip"
              onClick={onOpenFolder}
              data-tooltip="Open folder"
              title="Open folder"
              aria-label="Open folder"
            >
              <span className="top-bar-btn-icon">📁</span>
              <span className="top-bar-btn-label">Folder</span>
            </button>
          </div>

          <div className="top-bar-separator" aria-hidden="true" />

          <div className="top-bar-group" aria-label="Primary actions">
            <button
              className={`top-bar-btn top-bar-btn--labeled has-tooltip ${isFavorite ? 'active' : ''}`}
              onClick={() => void handleToggleFavorite()}
              data-tooltip={isFavorite ? 'Remove favorite (F)' : 'Mark as favorite (F)'}
              title={isFavorite ? 'Remove favorite (F)' : 'Mark as favorite (F)'}
              aria-label="Toggle favorite"
            >
              <span className="top-bar-btn-icon">
                <ToolbarIcon name="favorite" />
              </span>
              <span className="top-bar-btn-label">Favorite</span>
            </button>
            <button
              className={`top-bar-btn top-bar-btn--labeled has-tooltip ${isCurrentMarked ? 'active' : ''}`}
              onClick={() => {
                if (currentImagePath) toggleMarkFromUi(currentImagePath);
              }}
              data-tooltip={isCurrentMarked ? 'Unmark current image (M)' : 'Mark current image (M)'}
              title={isCurrentMarked ? 'Unmark current image (M)' : 'Mark current image (M)'}
              aria-label={isCurrentMarked ? 'Unmark current image' : 'Mark current image'}
              disabled={!currentImagePath}
            >
              <span className="top-bar-btn-icon">+</span>
              <span className="top-bar-btn-label">{isCurrentMarked ? 'Marked' : 'Mark'}</span>
            </button>
            <details
              className="top-bar-menu marked-actions-trigger"
              ref={markedActionsMenuRef}
              onToggle={(event) => {
                if (!event.currentTarget.open) setMarkedTransferMenuMode(null);
              }}
            >
              <summary
                className="image-counter marked-actions-summary"
                aria-label="Marked image actions"
                role="button"
              >
                More
              </summary>
              <div
                className="top-bar-menu-panel marked-actions-panel"
                role="toolbar"
                aria-label="Marked image actions"
              >
                <div className="marked-actions-panel-status" aria-live="polite">
                  <span className="marked-actions-panel-count">{markedPaths.length} marked</span>
                  {isCurrentMarked && (
                    <span className="marked-actions-panel-note">Current image marked</span>
                  )}
                </div>
                <section className="top-bar-menu-section" aria-label="Marking actions">
                  <div className="top-bar-menu-section-label">Marking</div>
                  <button
                    className="top-bar-menu-item marked-actions-menu-item"
                    onClick={handleMarkAllVisible}
                    type="button"
                    disabled={displayedImages.length === 0}
                  >
                    Mark All Visible Images
                  </button>
                </section>
                <section className="top-bar-menu-section" aria-label="Navigation actions">
                  <div className="top-bar-menu-section-label">Navigate</div>
                  <button
                    className="top-bar-menu-item marked-actions-menu-item"
                    onClick={handleJumpToLastMarked}
                    type="button"
                    disabled={markedPaths.length === 0}
                  >
                    Go to Last Marked
                  </button>
                  <button
                    className="top-bar-menu-item marked-actions-menu-item"
                    onClick={() => useViewerStore.getState().clearMarkedPaths()}
                    type="button"
                    disabled={markedPaths.length === 0}
                  >
                    Clear Marked
                  </button>
                </section>
                <section className="top-bar-menu-section" aria-label="File operations">
                  <div className="top-bar-menu-section-label">Files</div>
                  {renderMarkedTransferSubmenu('copy')}
                  {renderMarkedTransferSubmenu('move')}
                </section>
                <section className="top-bar-menu-section" aria-label="Destructive actions">
                  <div className="top-bar-menu-section-label">Danger</div>
                  <button
                    className="top-bar-menu-item top-bar-menu-item--danger marked-actions-menu-item"
                    onClick={() => void handleDeleteMarked()}
                    type="button"
                    disabled={markedPaths.length === 0}
                  >
                    Delete Marked
                  </button>
                </section>
              </div>
            </details>
            <CurationFilterMenu currentFilter={curationFilter} onSelect={setCurationFilter} />
            <button
              className="top-bar-btn top-bar-btn--labeled has-tooltip"
              onClick={() => void handleStartSlideshow()}
              data-tooltip="Start slideshow (F5)"
              title="Start slideshow (F5)"
              aria-label="Start slideshow"
              disabled={!canStartSlideshow}
            >
              <span className="top-bar-btn-icon">
                <ToolbarIcon name="slideshow" />
              </span>
              <span className="top-bar-btn-label">Slideshow</span>
            </button>
            <button
              className="top-bar-btn top-bar-btn--labeled has-tooltip"
              onClick={() => void handleToggleFullscreen()}
              data-tooltip="Toggle fullscreen (F11)"
              title="Toggle fullscreen (F11)"
              aria-label="Toggle fullscreen"
            >
              <span className="top-bar-btn-icon">{isFullscreen ? '🗗' : '⛶'}</span>
              <span className="top-bar-btn-label">Full</span>
            </button>
            <button
              className="top-bar-btn top-bar-btn--labeled has-tooltip active"
              onClick={() => void onExitGridView()}
              data-tooltip="Grid view (G)"
              title="Grid view (G)"
              aria-label="Toggle grid view"
            >
              <span className="top-bar-btn-icon">▦</span>
              <span className="top-bar-btn-label">Grid</span>
            </button>
            <button
              className="top-bar-btn top-bar-btn--labeled has-tooltip"
              onClick={() => {
                if (!canEnterCompareMode) {
                  return;
                }
                enterCompareMode();
              }}
              title={
                canEnterCompareMode ? 'Compare view' : 'Compare view requires at least two images'
              }
              data-tooltip={
                canEnterCompareMode ? 'Compare view' : 'Compare view requires at least two images'
              }
              aria-label="Toggle compare view"
              disabled={!canEnterCompareMode}
            >
              <span className="top-bar-btn-icon">≡</span>
              <span className="top-bar-btn-label">Compare</span>
            </button>
            <button
              className="top-bar-btn top-bar-btn--labeled has-tooltip"
              onClick={handleToggleCrop}
              data-tooltip={
                cropDisabledByRotation
                  ? 'Crop is unavailable while rotation preview is active'
                  : 'Crop image'
              }
              title={
                cropDisabledByRotation
                  ? 'Crop is unavailable while rotation preview is active'
                  : 'Crop image'
              }
              aria-label="Toggle crop mode"
              disabled={cropDisabledByRotation}
            >
              <span className="top-bar-btn-icon">✂</span>
              <span className="top-bar-btn-label">Crop</span>
            </button>
            <details className="top-bar-menu">
              <summary
                className="top-bar-btn top-bar-btn--labeled has-tooltip"
                aria-label="More actions"
                data-tooltip="More actions"
                title="More actions"
              >
                <span className="top-bar-btn-icon">...</span>
                <span className="top-bar-btn-label">More</span>
              </summary>
              <div className="top-bar-menu-panel top-bar-menu-panel--stacked">
                <FolderSortMenu />
                <button className="top-bar-menu-item" onClick={onRefreshFolder} type="button">
                  Refresh
                </button>
                <button
                  className="top-bar-menu-item"
                  onClick={() => void handleReveal()}
                  type="button"
                  disabled={!currentImagePath}
                >
                  Reveal
                </button>
                <button
                  className="top-bar-menu-item"
                  onClick={() => void handleCopyCurrent()}
                  type="button"
                  disabled={!currentImagePath}
                >
                  Copy
                </button>
                <button
                  className="top-bar-menu-item"
                  onClick={() => void handleCopyCurrentPath()}
                  type="button"
                  disabled={!currentImagePath}
                >
                  Copy Path
                </button>
                <details className="top-bar-submenu">
                  <summary className="top-bar-menu-item" aria-label="Copy image to destination">
                    Copy To
                  </summary>
                  {renderQuickDestinationMenu('copy')}
                </details>
                <details className="top-bar-submenu">
                  <summary className="top-bar-menu-item" aria-label="Move image to destination">
                    Move To
                  </summary>
                  {renderQuickDestinationMenu('move')}
                </details>
                <button
                  className="top-bar-menu-item"
                  onClick={() => void handleOpenInEditor()}
                  type="button"
                  disabled={!currentImagePath}
                >
                  {externalEditorLabel ? `Edit in ${externalEditorLabel}` : 'Edit'}
                </button>
                <button
                  className="top-bar-menu-item"
                  onClick={() =>
                    void (selectedPaths.length > 1 ? handleDeleteSelected() : handleDeleteCurrent())
                  }
                  type="button"
                  disabled={selectedPaths.length <= 1 && !currentImagePath}
                >
                  {selectedPaths.length > 1
                    ? `Delete (${selectedPaths.length} selected)`
                    : 'Delete'}
                </button>
                <button
                  className="top-bar-menu-item"
                  onClick={() => void handleToggleProjector()}
                  type="button"
                  disabled={!currentImagePath}
                  aria-label={isProjectorOpen ? 'Close projector mode' : 'Open projector mode'}
                >
                  {isProjectorOpen ? 'Projector Off' : 'Projector'}
                </button>
                <button
                  className="top-bar-menu-item"
                  onClick={() => setShowSettings(true)}
                  type="button"
                >
                  Settings
                </button>
              </div>
            </details>
          </div>
        </div>
      </div>
      {hasSelection && (
        <div
          className="contact-sheet-bulk-bar"
          role="toolbar"
          aria-label="Selected image actions"
          aria-busy={bulkCurationPending}
        >
          <span className="contact-sheet-bulk-count">{selectedPaths.length} selected</span>
          <button className="top-bar-menu-item" type="button" onClick={handleSelectAll}>
            Select All
          </button>
          <button className="top-bar-menu-item" type="button" onClick={handleClearSelection}>
            Clear
          </button>
          <button className="top-bar-menu-item" type="button" onClick={() => handleBulkMark(true)}>
            Mark selected
          </button>
          <button className="top-bar-menu-item" type="button" onClick={() => handleBulkMark(false)}>
            Unmark selected
          </button>
          <span className="contact-sheet-bulk-divider" aria-hidden="true" />
          <button
            className="top-bar-menu-item"
            type="button"
            onClick={() => void handleBulkFavorite(true)}
            disabled={bulkCurationPending}
          >
            Favorite
          </button>
          <button
            className="top-bar-menu-item"
            type="button"
            onClick={() => void handleBulkFavorite(false)}
            disabled={bulkCurationPending}
          >
            Unfavorite
          </button>
          <div className="contact-sheet-bulk-rating" role="group" aria-label="Rate selected images">
            {[0, 1, 2, 3, 4, 5].map((rating) => (
              <button
                key={rating}
                className="top-bar-menu-item contact-sheet-rating-btn"
                type="button"
                onClick={() => void handleBulkRating(rating)}
                disabled={bulkCurationPending}
                aria-label={rating === 0 ? 'Clear selected ratings' : `Rate selected ${rating}`}
              >
                {rating}
              </button>
            ))}
          </div>
          <span className="contact-sheet-bulk-divider" aria-hidden="true" />
          {renderBulkQuickDestinationMenu('copy')}
          {renderBulkQuickDestinationMenu('move')}
          <button
            className="top-bar-menu-item"
            type="button"
            onClick={() => void handleDeleteSelected()}
          >
            Delete
          </button>
        </div>
      )}
      {similarityMode.isActive && <SimilarityModeBar matchCount={searchResults.length} />}
      {duplicateMode.isActive && (
        <DuplicateModeBar
          clusterCount={duplicateFilterResult.clusterCount}
          duplicatePaths={duplicateFilterResult.duplicatePaths}
          totalClusteredCount={duplicateFilterResult.results.length}
          onSelectDuplicates={handleSelectDuplicates}
        />
      )}
      {autoTagMode.isActive && (
        <AutoTagModeBar
          tagCounts={autoTagFilterResult.tagCounts}
          totalCount={baseSearchResults.length}
        />
      )}
      {bestShotMode.isActive && (
        <BestShotModeBar
          rankedCount={bestShotFilterResult.rankedCount}
          visiblePaths={bestShotFilterResult.visiblePaths}
          onSelectTop={handleSelectDuplicates}
        />
      )}
      {faceMode.isActive && (
        <FaceModeBar counts={faceFilterResult.counts} onSelectSoftFaces={handleSelectDuplicates} />
      )}
      <div
        className={`contact-sheet-content ${marqueeRect ? 'is-marquee-dragging' : ''}`}
        ref={contentRef}
        onScroll={handleScroll}
        onPointerDown={handleContentPointerDown}
        style={{ overflowAnchor: 'none' }}
      >
        {searchResults.length === 0 && (normalizedQuery || isAiFiltered) ? (
          <div className="contact-sheet-empty">
            {duplicateMode.isActive
              ? 'No near-duplicate clusters found at the current threshold.'
              : autoTagMode.isActive
                ? 'No images match the selected category tag.'
                : bestShotMode.isActive
                  ? 'No ranked photos match the current filter.'
                  : faceMode.isActive
                    ? 'No photos match the selected face filter.'
                    : similarityMode.isActive
                      ? similarityMode.mode === 'semantic'
                        ? 'No images meet the current AI match threshold.'
                        : 'No images meet the current similarity threshold.'
                      : `No filenames match “${searchQuery.trim()}”.`}
          </div>
        ) : (
          <div
            className="contact-sheet-grid"
            ref={gridRef}
            role="grid"
            aria-label="Folder contact sheet"
            style={{
              gridTemplateColumns: `repeat(${columns}, ${layout.itemSize}px)`,
            }}
          >
            {visibleRange.topHeight > 0 && (
              <div className="grid-spacer" style={{ height: visibleRange.topHeight }} />
            )}
            {visibleResults.map((result, visibleIndex) => {
              const resultIndex = visibleRange.startIndex + visibleIndex;
              const { image } = result;
              const curation = curationByPath[image.path];
              const burstBadge = resolveBurstBadgeProps(
                burstEnabled,
                Boolean(burstGroupByPath[image.path]),
                burstSharpestPaths.has(image.path)
              );

              return (
                <ContactSheetTile
                  key={image.path}
                  result={result}
                  resultIndex={resultIndex}
                  thumbnailUrl={getCachedThumbnail({
                    path: image.path,
                    sizeBytes: image.size_bytes,
                    modifiedAt: image.modified_at,
                  })}
                  isActive={image.path === currentImagePath && currentResultIndex >= 0}
                  isSelected={selectedPathSet.has(image.path)}
                  isMarked={markedPathSet.has(normalizeContactSheetPath(image.path))}
                  isFavorite={Boolean(curation?.favorite)}
                  rating={curation?.rating ?? 0}
                  tabIndex={image.path === focusableTilePath ? 0 : -1}
                  burstBadgeClass={burstBadge.badgeClass}
                  burstBadgeLabel={burstBadge.badgeLabel}
                  similarityScore={
                    similarityMode.isActive ? similarityScoreByPath.get(image.path) : undefined
                  }
                  duplicateCluster={
                    duplicateMode.isActive
                      ? duplicateFilterResult.clusterByPath[image.path]
                      : undefined
                  }
                  autoTag={
                    autoTagMode.isActive ? autoTagFilterResult.topTagByPath[image.path] : undefined
                  }
                  bestShotScore={
                    bestShotMode.isActive ? bestShotFilterResult.scoreByPath[image.path] : undefined
                  }
                  faceAnalysis={
                    faceMode.isActive ? faceFilterResult.analysisByPath[image.path] : undefined
                  }
                  onTileClick={handleMemoTileClick}
                  onTileDoubleClick={handleMemoTileDoubleClick}
                  onTileContextMenu={handleMemoTileContextMenu}
                  onTileKeyDown={handleMemoTileKeyDown}
                />
              );
            })}
            {visibleRange.bottomHeight > 0 && (
              <div className="grid-spacer" style={{ height: visibleRange.bottomHeight }} />
            )}
          </div>
        )}
        {marqueeRect && (
          <div
            className="contact-sheet-marquee"
            data-testid="contact-sheet-marquee"
            aria-hidden="true"
            style={{
              left: `${marqueeRect.left}px`,
              top: `${marqueeRect.top}px`,
              width: `${marqueeRect.width}px`,
              height: `${marqueeRect.height}px`,
            }}
          />
        )}
      </div>
      {quickPreviewResolution && (
        <ContactSheetQuickPreview
          result={quickPreviewResolution.result}
          resultIndex={quickPreviewResolution.resultIndex}
          totalResults={quickPreviewResolution.totalResults}
          isFavorite={Boolean(curationByPath[quickPreviewResolution.result.image.path]?.favorite)}
          isMarked={markedPathSet.has(
            normalizeContactSheetPath(quickPreviewResolution.result.image.path)
          )}
          openedFromTileAt={quickPreviewOpenedAt}
          onClose={handleCloseQuickPreview}
          onOpenInViewer={handleOpenInViewer}
          onStep={handleStepQuickPreview}
          onToggleFavorite={(path) => toggleFavorite(path)}
          onToggleMark={(path) => toggleMarkFromUi(path)}
          onCopyImage={(path) => copyCurrentImage(path)}
          onCopyPath={(path) => copyCurrentImagePath(path)}
        />
      )}
      <LongPressIndicator feedback={longPressFeedback} />
      {tileContextMenu &&
        (() => {
          const targetResult = tileContextMenu.result;
          const targetPath = targetResult.image.path;
          const isTargetMarked = markedPathSet.has(normalizeContactSheetPath(targetPath));
          const isTargetFavorite = Boolean(curationByPath[targetPath]?.favorite);
          const isBulkTarget = selectedPaths.length > 1 && selectedPathSet.has(targetPath);
          const bulkTargetPaths = isBulkTarget ? [...selectedPaths] : [targetPath];

          return (
            <ContactSheetContextMenu
              x={tileContextMenu.x}
              y={tileContextMenu.y}
              touchFriendly={tileContextMenu.touchFriendly}
              fileName={targetResult.image.file_name}
              isMarked={isTargetMarked}
              isFavorite={isTargetFavorite}
              bulkTargetCount={bulkTargetPaths.length}
              externalEditorLabel={externalEditorLabel}
              quickDestinations={quickDestinations}
              onClose={handleCloseTileContextMenu}
              onQuickPreview={() => {
                setCurrentIndex(targetResult.sourceIndex);
                setQuickPreviewOpenedAt(null);
                setGridPreviewPath(targetPath);
              }}
              onOpenInViewer={() => handleOpenInViewer(targetResult)}
              onFindSimilar={() => useAiStore.getState().requestFindSimilar(targetPath)}
              onRemoveBackground={() => useAiStore.getState().requestRemoveBackground(targetPath)}
              onCopyImage={() => copyCurrentImage(targetPath)}
              onCopyText={() => useAiStore.getState().requestExtractText(targetPath)}
              onCopyFullPath={() => copyCurrentImagePath(targetPath)}
              onCopySelectedPaths={() => copyImagePaths(bulkTargetPaths)}
              onCopyFilename={() => copyCurrentImageFileName(targetPath)}
              onToggleMark={() => {
                if (isBulkTarget) {
                  useViewerStore.getState().updateMarkedPaths(bulkTargetPaths, !isTargetMarked);
                  return;
                }
                toggleMarkFromUi(targetPath);
              }}
              onToggleFavorite={async () => {
                if (isBulkTarget) {
                  await setFavoriteForPaths(bulkTargetPaths, !isTargetFavorite);
                  return;
                }
                await toggleFavorite(targetPath);
              }}
              onRevealInExplorer={() => revealCurrentImage(targetPath)}
              onOpenInEditor={() =>
                openCurrentImageInEditor(targetPath, externalEditorPath, externalEditorLabel)
              }
              onTransferToDestination={(destination, mode) =>
                handleTransferPaths(bulkTargetPaths, destination, mode)
              }
              onChooseTransferFolder={(mode) =>
                handleChooseTransferFolderForPaths(bulkTargetPaths, mode)
              }
              onDelete={async () => {
                if (isBulkTarget) {
                  await deleteImages({
                    imagePaths: bulkTargetPaths,
                    removeImagesByPaths: useViewerStore.getState().removeImagesByPaths,
                  });
                } else {
                  await deleteCurrentImage({
                    currentImagePath: targetPath,
                    removeImagesByPaths: useViewerStore.getState().removeImagesByPaths,
                  });
                }
                const remainingPaths = new Set(
                  useViewerStore.getState().images.map((image) => image.path)
                );
                setSelectedPaths((current) => current.filter((path) => remainingPaths.has(path)));
              }}
            />
          );
        })()}
    </div>
  );
}
