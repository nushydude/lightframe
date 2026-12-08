import { create } from 'zustand';
import {
  autoTagImages,
  cancelAiJob,
  clearAiEmbeddingCache,
  deleteAiModel,
  detectFaces,
  downloadAiModel,
  extractTextFromImage,
  findDuplicateClusters,
  findSimilarImages,
  getAiJobs,
  getAiStatus,
  getFileName,
  rankBestShots,
  removeImageBackground,
  searchImagesByText,
  suggestSmartCrops,
  type AiJobSnapshot,
  type AiStatus,
  type BestShotScore,
  type DuplicateCluster,
  type ImageAutoTags,
  type ImageFaceAnalysis,
  type SimilarityMatch,
  type SmartCropSuggestion,
} from '../services/tauriCommands';
import type { BestShotSlice } from '../services/bestShotFilter';
import type { FaceFilterMode } from '../services/faceFilter';
import { useViewerStore } from './viewerStore';
import { useToastStore } from './toastStore';

interface ImageContextMenuState {
  x: number;
  y: number;
  imagePath: string;
}

type PendingAiRequest =
  | { kind: 'findSimilar'; targetPath: string }
  | { kind: 'semanticSearch'; query: string }
  | { kind: 'findDuplicates'; minSimilarity: number }
  | { kind: 'autoTag' }
  | { kind: 'rankBestShots' }
  | { kind: 'detectFaces' }
  | { kind: 'removeBackground'; targetPath: string };

type PendingJobRequest =
  | PendingAiRequest
  | { kind: 'extractText'; targetPath: string }
  | { kind: 'suggestSmartCrops'; imagePath: string };

interface SimilarityModeState {
  isActive: boolean;
  mode: 'similar' | 'semantic';
  targetPath: string | null;
  query: string | null;
  results: SimilarityMatch[];
  minScore: number;
}

interface DuplicateModeState {
  isActive: boolean;
  clusters: DuplicateCluster[];
  minSimilarity: number;
}

interface AutoTagModeState {
  isActive: boolean;
  results: ImageAutoTags[];
  selectedTag: string | null;
}

interface BestShotModeState {
  isActive: boolean;
  results: BestShotScore[];
  slice: BestShotSlice;
}

interface FaceModeState {
  isActive: boolean;
  results: ImageFaceAnalysis[];
  filter: FaceFilterMode;
}

interface SmartCropSuggestionsState {
  imagePath: string | null;
  suggestions: SmartCropSuggestion[];
}

export const DEFAULT_MIN_SIMILARITY_SCORE = 0.5;
export const DEFAULT_MIN_SEMANTIC_SCORE = 0.2;
export const DEFAULT_DUPLICATE_SIMILARITY_THRESHOLD = 0.88;
const MIN_DUPLICATE_SIMILARITY_THRESHOLD = 0.7;
const MAX_DUPLICATE_SIMILARITY_THRESHOLD = 0.99;
const MAX_SUPERSEDED_JOB_IDS = 32;

const EMPTY_SIMILARITY_MODE: SimilarityModeState = {
  isActive: false,
  mode: 'similar',
  targetPath: null,
  query: null,
  results: [],
  minScore: DEFAULT_MIN_SIMILARITY_SCORE,
};

const EMPTY_DUPLICATE_MODE: DuplicateModeState = {
  isActive: false,
  clusters: [],
  minSimilarity: DEFAULT_DUPLICATE_SIMILARITY_THRESHOLD,
};

const EMPTY_AUTO_TAG_MODE: AutoTagModeState = {
  isActive: false,
  results: [],
  selectedTag: null,
};

const EMPTY_BEST_SHOT_MODE: BestShotModeState = {
  isActive: false,
  results: [],
  slice: 'all',
};

const EMPTY_FACE_MODE: FaceModeState = {
  isActive: false,
  results: [],
  filter: 'all',
};

const EMPTY_SMART_CROP_SUGGESTIONS: SmartCropSuggestionsState = {
  imagePath: null,
  suggestions: [],
};

function clampDuplicateThreshold(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_DUPLICATE_SIMILARITY_THRESHOLD;
  }
  return Math.max(
    MIN_DUPLICATE_SIMILARITY_THRESHOLD,
    Math.min(MAX_DUPLICATE_SIMILARITY_THRESHOLD, value)
  );
}

function isActiveJobStatus(status: AiJobSnapshot['status']): boolean {
  return status === 'queued' || status === 'running';
}

function isTerminalJobStatus(status: AiJobSnapshot['status']): boolean {
  return status === 'completed' || status === 'cancelled' || status === 'failed';
}

function isSearchJobKind(kind: AiJobSnapshot['kind']): boolean {
  return (
    kind === 'findSimilar' ||
    kind === 'semanticSearch' ||
    kind === 'findDuplicates' ||
    kind === 'autoTag' ||
    kind === 'rankBestShots' ||
    kind === 'detectFaces'
  );
}

function isReplaceableJobKind(kind: AiJobSnapshot['kind']): boolean {
  return (
    isSearchJobKind(kind) ||
    kind === 'extractText' ||
    kind === 'suggestSmartCrops' ||
    kind === 'removeBackground'
  );
}

function recordSupersededJobId(existing: string[], jobId: string): string[] {
  if (existing.includes(jobId)) return existing;
  return [jobId, ...existing].slice(0, MAX_SUPERSEDED_JOB_IDS);
}

function notifyAiToast(message: string, kind: 'info' | 'error') {
  useToastStore.getState().pushToast({
    kind,
    title: 'CPU AI',
    message,
  });
}

function compactJobSnapshot(snapshot: AiJobSnapshot): AiJobSnapshot {
  if (!isTerminalJobStatus(snapshot.status)) {
    return snapshot;
  }
  if (
    snapshot.results === undefined &&
    snapshot.duplicateClusters === undefined &&
    snapshot.autoTags === undefined &&
    snapshot.bestShotScores === undefined &&
    snapshot.faceAnalyses === undefined &&
    snapshot.smartCropSuggestions === undefined &&
    snapshot.extractedText === undefined &&
    snapshot.cutoutPath === undefined
  ) {
    return snapshot;
  }
  const compacted: AiJobSnapshot = { ...snapshot };
  delete compacted.results;
  delete compacted.duplicateClusters;
  delete compacted.autoTags;
  delete compacted.bestShotScores;
  delete compacted.faceAnalyses;
  delete compacted.smartCropSuggestions;
  delete compacted.extractedText;
  delete compacted.cutoutPath;
  return compacted;
}

function upsertJob(jobs: AiJobSnapshot[], incoming: AiJobSnapshot): AiJobSnapshot[] {
  const stored = compactJobSnapshot(incoming);
  const index = jobs.findIndex((job) => job.jobId === stored.jobId);
  if (index === -1) {
    return [stored, ...jobs].slice(0, 20);
  }
  const next = [...jobs];
  next[index] = stored;
  return next;
}

interface AiStoreState {
  status: AiStatus | null;
  statusLoading: boolean;
  statusError: string | null;
  jobs: AiJobSnapshot[];
  activeJob: AiJobSnapshot | null;
  downloadPromptRequest: PendingAiRequest | null;
  resumeRequestAfterDownload: PendingAiRequest | null;
  pendingSearchRequest: PendingJobRequest | null;
  supersededJobIds: string[];
  similarityMode: SimilarityModeState;
  duplicateMode: DuplicateModeState;
  autoTagMode: AutoTagModeState;
  bestShotMode: BestShotModeState;
  faceMode: FaceModeState;
  smartCropSuggestions: SmartCropSuggestionsState;
  contextMenu: ImageContextMenuState | null;

  refreshStatus: () => Promise<AiStatus | null>;
  hydrateJobs: () => Promise<void>;
  applyJobUpdate: (snapshot: AiJobSnapshot) => void;
  requestFindSimilar: (targetPath: string) => Promise<void>;
  requestSemanticSearch: (query: string) => Promise<void>;
  requestFindDuplicates: (minSimilarity?: number) => Promise<void>;
  requestAutoTag: () => Promise<void>;
  requestRankBestShots: () => Promise<void>;
  requestDetectFaces: () => Promise<void>;
  requestExtractText: (targetPath: string) => Promise<void>;
  requestSmartCrops: (imagePath: string) => Promise<void>;
  requestRemoveBackground: (targetPath: string) => Promise<void>;
  clearSmartCropSuggestions: () => void;
  confirmDownloadAndContinue: () => Promise<void>;
  dismissDownloadPrompt: () => void;
  startDownloadModel: () => Promise<void>;
  removeModel: () => Promise<void>;
  clearEmbeddingCache: () => Promise<void>;
  cancelJob: (jobId: string) => Promise<void>;
  cancelActiveSimilarityJob: () => Promise<void>;
  setSimilarityMinScore: (minScore: number) => void;
  selectAutoTag: (label: string | null) => void;
  setBestShotSlice: (slice: BestShotSlice) => void;
  setFaceFilter: (filter: FaceFilterMode) => void;
  exitSimilarityMode: () => void;
  exitDuplicateMode: () => void;
  exitAutoTagMode: () => void;
  exitBestShotMode: () => void;
  exitFaceMode: () => void;
  openContextMenu: (x: number, y: number, imagePath: string) => void;
  closeContextMenu: () => void;
}

async function startFindSimilarScan(
  targetPath: string,
  onMissingModel: (request: PendingAiRequest) => void
): Promise<void> {
  try {
    await findSimilarImages(targetPath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('AI_MODEL_NOT_INSTALLED')) {
      onMissingModel({ kind: 'findSimilar', targetPath });
      return;
    }
    notifyAiToast(`Could not start similarity scan: ${message}`, 'error');
  }
}

async function startSemanticSearchScan(
  query: string,
  onMissingModel: (request: PendingAiRequest) => void
): Promise<void> {
  const sessionId = useViewerStore.getState().sessionId;
  if (!sessionId) {
    notifyAiToast('Open a folder before running AI search.', 'info');
    return;
  }

  try {
    await searchImagesByText(sessionId, query);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('AI_MODEL_NOT_INSTALLED')) {
      onMissingModel({ kind: 'semanticSearch', query });
      return;
    }
    notifyAiToast(`Could not start AI search: ${message}`, 'error');
  }
}

async function startFindDuplicatesScan(
  minSimilarity: number,
  onMissingModel: (request: PendingAiRequest) => void
): Promise<void> {
  const sessionId = useViewerStore.getState().sessionId;
  if (!sessionId) {
    notifyAiToast('Open a folder before scanning for duplicates.', 'info');
    return;
  }

  try {
    await findDuplicateClusters(sessionId, minSimilarity);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('AI_MODEL_NOT_INSTALLED')) {
      onMissingModel({ kind: 'findDuplicates', minSimilarity });
      return;
    }
    notifyAiToast(`Could not start duplicate scan: ${message}`, 'error');
  }
}

async function startAutoTagScan(
  onMissingModel: (request: PendingAiRequest) => void
): Promise<void> {
  const sessionId = useViewerStore.getState().sessionId;
  if (!sessionId) {
    notifyAiToast('Open a folder before auto-tagging photos.', 'info');
    return;
  }

  try {
    await autoTagImages(sessionId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('AI_MODEL_NOT_INSTALLED')) {
      onMissingModel({ kind: 'autoTag' });
      return;
    }
    notifyAiToast(`Could not start auto-tagging: ${message}`, 'error');
  }
}

async function startRankBestShotsScan(
  onMissingModel: (request: PendingAiRequest) => void
): Promise<void> {
  const sessionId = useViewerStore.getState().sessionId;
  if (!sessionId) {
    notifyAiToast('Open a folder before ranking best shots.', 'info');
    return;
  }

  try {
    await rankBestShots(sessionId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('AI_MODEL_NOT_INSTALLED')) {
      onMissingModel({ kind: 'rankBestShots' });
      return;
    }
    notifyAiToast(`Could not start best shot ranking: ${message}`, 'error');
  }
}

async function startDetectFacesScan(
  onMissingModel: (request: PendingAiRequest) => void
): Promise<void> {
  const sessionId = useViewerStore.getState().sessionId;
  if (!sessionId) {
    notifyAiToast('Open a folder before detecting faces.', 'info');
    return;
  }

  try {
    await detectFaces(sessionId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('AI_MODEL_NOT_INSTALLED')) {
      onMissingModel({ kind: 'detectFaces' });
      return;
    }
    notifyAiToast(`Could not start face detection: ${message}`, 'error');
  }
}

async function startExtractTextScan(targetPath: string): Promise<void> {
  try {
    await extractTextFromImage(targetPath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    notifyAiToast(`Could not extract text: ${message}`, 'error');
  }
}

async function startSuggestSmartCropsScan(imagePath: string): Promise<void> {
  try {
    await suggestSmartCrops(imagePath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    notifyAiToast(`Could not suggest smart crops: ${message}`, 'error');
  }
}

async function startRemoveBackgroundScan(
  targetPath: string,
  onMissingModel: (request: PendingAiRequest) => void
): Promise<void> {
  try {
    await removeImageBackground(targetPath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('AI_MODEL_NOT_INSTALLED')) {
      onMissingModel({ kind: 'removeBackground', targetPath });
      return;
    }
    notifyAiToast(`Could not start subject cutout: ${message}`, 'error');
  }
}

async function startPendingRequest(
  request: PendingJobRequest,
  onMissingModel: (missing: PendingAiRequest) => void
): Promise<void> {
  if (request.kind === 'findSimilar') {
    await startFindSimilarScan(request.targetPath, onMissingModel);
  } else if (request.kind === 'semanticSearch') {
    await startSemanticSearchScan(request.query, onMissingModel);
  } else if (request.kind === 'findDuplicates') {
    await startFindDuplicatesScan(request.minSimilarity, onMissingModel);
  } else if (request.kind === 'autoTag') {
    await startAutoTagScan(onMissingModel);
  } else if (request.kind === 'rankBestShots') {
    await startRankBestShotsScan(onMissingModel);
  } else if (request.kind === 'detectFaces') {
    await startDetectFacesScan(onMissingModel);
  } else if (request.kind === 'removeBackground') {
    await startRemoveBackgroundScan(request.targetPath, onMissingModel);
  } else if (request.kind === 'suggestSmartCrops') {
    await startSuggestSmartCropsScan(request.imagePath);
  } else {
    await startExtractTextScan(request.targetPath);
  }
}

async function queueOrStartSearchRequest(
  request: PendingAiRequest,
  isReady: (status: AiStatus | null) => boolean,
  get: () => AiStoreState,
  set: (partial: Partial<AiStoreState> | ((state: AiStoreState) => Partial<AiStoreState>)) => void
): Promise<void> {
  const status = get().status ?? (await get().refreshStatus());
  if (!isReady(status)) {
    set({ downloadPromptRequest: request });
    return;
  }

  const existing = get().activeJob;
  if (existing && isReplaceableJobKind(existing.kind)) {
    set((state) => ({
      pendingSearchRequest: request,
      supersededJobIds: recordSupersededJobId(state.supersededJobIds, existing.jobId),
    }));
    await get().cancelJob(existing.jobId);
    return;
  }

  await startPendingRequest(request, (missing) => set({ downloadPromptRequest: missing }));
}

export const useAiStore = create<AiStoreState>((set, get) => ({
  status: null,
  statusLoading: false,
  statusError: null,
  jobs: [],
  activeJob: null,
  downloadPromptRequest: null,
  resumeRequestAfterDownload: null,
  pendingSearchRequest: null,
  supersededJobIds: [],
  similarityMode: EMPTY_SIMILARITY_MODE,
  duplicateMode: EMPTY_DUPLICATE_MODE,
  autoTagMode: EMPTY_AUTO_TAG_MODE,
  bestShotMode: EMPTY_BEST_SHOT_MODE,
  faceMode: EMPTY_FACE_MODE,
  smartCropSuggestions: EMPTY_SMART_CROP_SUGGESTIONS,
  contextMenu: null,

  refreshStatus: async () => {
    set({ statusLoading: true, statusError: null });
    try {
      const status = await getAiStatus();
      set({ status, statusLoading: false });
      return status;
    } catch (error) {
      set({
        statusLoading: false,
        statusError: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  },

  hydrateJobs: async () => {
    try {
      const jobs = (await getAiJobs()).map(compactJobSnapshot);
      const activeJob = jobs.find((job) => isActiveJobStatus(job.status)) ?? null;
      set({ jobs, activeJob });
    } catch {
      // Ignore hydration errors in secondary windows or non-Tauri environments.
    }
  },

  applyJobUpdate: (snapshot) => {
    const nextJobs = upsertJob(get().jobs, snapshot);
    const activeJob = nextJobs.find((job) => isActiveJobStatus(job.status)) ?? null;
    set({ jobs: nextJobs, activeJob });

    if (snapshot.kind === 'downloadModel') {
      handleDownloadJobUpdate(snapshot, get, set);
      return;
    }

    if (isReplaceableJobKind(snapshot.kind) && isTerminalJobStatus(snapshot.status)) {
      handleSearchTerminalUpdate(snapshot, get, set);
    }
  },

  requestFindSimilar: async (targetPath) => {
    set({ contextMenu: null });
    await queueOrStartSearchRequest(
      { kind: 'findSimilar', targetPath },
      (status) => Boolean(status?.ready),
      get,
      set
    );
  },

  requestSemanticSearch: async (rawQuery) => {
    const query = rawQuery.trim();
    if (!query) {
      return;
    }

    await queueOrStartSearchRequest(
      { kind: 'semanticSearch', query },
      (status) => Boolean(status?.semanticSearchReady),
      get,
      set
    );
  },

  requestFindDuplicates: async (minSimilarity) => {
    set({ contextMenu: null });
    const threshold = clampDuplicateThreshold(minSimilarity ?? get().duplicateMode.minSimilarity);
    set((state) => ({
      duplicateMode: {
        ...state.duplicateMode,
        minSimilarity: threshold,
      },
    }));

    await queueOrStartSearchRequest(
      { kind: 'findDuplicates', minSimilarity: threshold },
      (status) => Boolean(status?.ready),
      get,
      set
    );
  },

  requestAutoTag: async () => {
    set({ contextMenu: null });
    await queueOrStartSearchRequest(
      { kind: 'autoTag' },
      (status) => Boolean(status?.semanticSearchReady),
      get,
      set
    );
  },

  requestRankBestShots: async () => {
    set({ contextMenu: null });
    await queueOrStartSearchRequest(
      { kind: 'rankBestShots' },
      (status) => Boolean(status?.semanticSearchReady),
      get,
      set
    );
  },

  requestDetectFaces: async () => {
    set({ contextMenu: null });
    await queueOrStartSearchRequest(
      { kind: 'detectFaces' },
      (status) => Boolean(status?.faceDetectionReady),
      get,
      set
    );
  },

  requestExtractText: async (targetPath) => {
    set({ contextMenu: null });
    const existing = get().activeJob;
    if (existing && existing.kind === 'downloadModel') {
      notifyAiToast('Wait for model download to finish or cancel it first.', 'info');
      return;
    }
    if (existing && isReplaceableJobKind(existing.kind)) {
      set((state) => ({
        pendingSearchRequest: { kind: 'extractText', targetPath },
        supersededJobIds: recordSupersededJobId(state.supersededJobIds, existing.jobId),
      }));
      await get().cancelJob(existing.jobId);
      return;
    }
    await startExtractTextScan(targetPath);
  },

  requestSmartCrops: async (imagePath) => {
    set({ contextMenu: null });
    const existing = get().activeJob;
    if (existing && existing.kind === 'downloadModel') {
      notifyAiToast('Wait for model download to finish or cancel it first.', 'info');
      return;
    }
    if (existing && isReplaceableJobKind(existing.kind)) {
      set((state) => ({
        pendingSearchRequest: { kind: 'suggestSmartCrops', imagePath },
        supersededJobIds: recordSupersededJobId(state.supersededJobIds, existing.jobId),
      }));
      await get().cancelJob(existing.jobId);
      return;
    }
    await startSuggestSmartCropsScan(imagePath);
  },

  requestRemoveBackground: async (targetPath) => {
    set({ contextMenu: null });
    await queueOrStartSearchRequest(
      { kind: 'removeBackground', targetPath },
      (status) => Boolean(status?.cutoutReady),
      get,
      set
    );
  },

  clearSmartCropSuggestions: () => {
    const current = get().smartCropSuggestions;
    if (current.imagePath !== null || current.suggestions.length > 0) {
      set({ smartCropSuggestions: EMPTY_SMART_CROP_SUGGESTIONS });
    }
  },

  confirmDownloadAndContinue: async () => {
    const request = get().downloadPromptRequest;
    set({
      downloadPromptRequest: null,
      resumeRequestAfterDownload: request,
    });
    await get().startDownloadModel();
  },

  dismissDownloadPrompt: () => {
    set({ downloadPromptRequest: null, resumeRequestAfterDownload: null });
  },

  startDownloadModel: async () => {
    try {
      await downloadAiModel();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      set({ resumeRequestAfterDownload: null });
      notifyAiToast(`Could not start AI download: ${message}`, 'error');
    }
  },

  removeModel: async () => {
    try {
      const status = await deleteAiModel();
      set({
        status,
        similarityMode: EMPTY_SIMILARITY_MODE,
        duplicateMode: EMPTY_DUPLICATE_MODE,
        autoTagMode: EMPTY_AUTO_TAG_MODE,
        bestShotMode: EMPTY_BEST_SHOT_MODE,
        faceMode: EMPTY_FACE_MODE,
      });
      notifyAiToast('Removed local CPU AI models and runtime.', 'info');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      notifyAiToast(`Could not remove AI model: ${message}`, 'error');
    }
  },

  clearEmbeddingCache: async () => {
    try {
      const status = await clearAiEmbeddingCache();
      set({ status });
      notifyAiToast('Cleared local AI embedding cache.', 'info');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      notifyAiToast(`Could not clear embedding cache: ${message}`, 'error');
    }
  },

  cancelJob: async (jobId) => {
    try {
      await cancelAiJob(jobId);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      notifyAiToast(`Could not cancel AI job: ${message}`, 'error');
    }
  },

  cancelActiveSimilarityJob: async () => {
    const active = get().activeJob;
    set((state) => ({
      pendingSearchRequest: null,
      supersededJobIds:
        active && isSearchJobKind(active.kind)
          ? recordSupersededJobId(state.supersededJobIds, active.jobId)
          : state.supersededJobIds,
    }));
    if (active && isSearchJobKind(active.kind)) {
      await get().cancelJob(active.jobId);
    }
  },

  setSimilarityMinScore: (minScore) => {
    const clamped = Math.max(0, Math.min(1, Number.isFinite(minScore) ? minScore : 0.5));
    set((state) => ({
      similarityMode: {
        ...state.similarityMode,
        minScore: clamped,
      },
    }));
  },

  selectAutoTag: (label) => {
    set((state) => ({
      autoTagMode: {
        ...state.autoTagMode,
        selectedTag: label,
      },
    }));
  },

  setBestShotSlice: (slice) => {
    set((state) => ({
      bestShotMode: {
        ...state.bestShotMode,
        slice,
      },
    }));
  },

  setFaceFilter: (filter) => {
    set((state) => ({
      faceMode: {
        ...state.faceMode,
        filter,
      },
    }));
  },

  exitSimilarityMode: () => {
    set({ similarityMode: EMPTY_SIMILARITY_MODE });
  },

  exitDuplicateMode: () => {
    set({ duplicateMode: EMPTY_DUPLICATE_MODE });
  },

  exitAutoTagMode: () => {
    set({ autoTagMode: EMPTY_AUTO_TAG_MODE });
  },

  exitBestShotMode: () => {
    set({ bestShotMode: EMPTY_BEST_SHOT_MODE });
  },

  exitFaceMode: () => {
    set({ faceMode: EMPTY_FACE_MODE });
  },

  openContextMenu: (x, y, imagePath) => {
    set({ contextMenu: { x, y, imagePath } });
  },

  closeContextMenu: () => {
    if (get().contextMenu !== null) {
      set({ contextMenu: null });
    }
  },
}));

function handleDownloadJobUpdate(
  snapshot: AiJobSnapshot,
  get: () => AiStoreState,
  set: (partial: Partial<AiStoreState>) => void
) {
  if (snapshot.status === 'completed') {
    const resumeRequest = get().resumeRequestAfterDownload;
    set({ resumeRequestAfterDownload: null, downloadPromptRequest: null });
    void get()
      .refreshStatus()
      .then(() => {
        if (!resumeRequest) return;
        if (resumeRequest.kind === 'findSimilar') {
          void get().requestFindSimilar(resumeRequest.targetPath);
        } else if (resumeRequest.kind === 'semanticSearch') {
          void get().requestSemanticSearch(resumeRequest.query);
        } else if (resumeRequest.kind === 'findDuplicates') {
          void get().requestFindDuplicates(resumeRequest.minSimilarity);
        } else if (resumeRequest.kind === 'rankBestShots') {
          void get().requestRankBestShots();
        } else if (resumeRequest.kind === 'detectFaces') {
          void get().requestDetectFaces();
        } else if (resumeRequest.kind === 'removeBackground') {
          void get().requestRemoveBackground(resumeRequest.targetPath);
        } else {
          void get().requestAutoTag();
        }
      });
    return;
  }

  if (snapshot.status === 'cancelled' || snapshot.status === 'failed') {
    set({ resumeRequestAfterDownload: null });
    if (snapshot.status === 'failed' && snapshot.error) {
      notifyAiToast(`AI download failed: ${snapshot.error}`, 'error');
    }
    void get().refreshStatus();
  }
}

function handleExtractTextTerminalUpdate(snapshot: AiJobSnapshot) {
  if (snapshot.status === 'completed') {
    notifyAiToast(
      snapshot.message ||
        (snapshot.extractedText ? 'Copied text to clipboard.' : 'No text found in image.'),
      'info'
    );
    return;
  }
  if (snapshot.status === 'cancelled') {
    notifyAiToast('Text extraction cancelled.', 'info');
    return;
  }
  if (snapshot.status === 'failed') {
    notifyAiToast(snapshot.error || 'Failed to extract text from image.', 'error');
  }
}

function handleRemoveBackgroundTerminalUpdate(snapshot: AiJobSnapshot) {
  if (snapshot.status === 'completed') {
    const fileName = snapshot.cutoutPath ? getFileName(snapshot.cutoutPath) : null;
    notifyAiToast(
      snapshot.message || (fileName ? `Saved cutout as ${fileName}` : 'Saved subject cutout.'),
      'info'
    );
    return;
  }
  if (snapshot.status === 'cancelled') {
    notifyAiToast('Subject cutout cancelled.', 'info');
    return;
  }
  if (snapshot.status === 'failed') {
    notifyAiToast(
      snapshot.error ? `Subject cutout failed: ${snapshot.error}` : 'Subject cutout failed.',
      'error'
    );
  }
}

function handleSmartCropTerminalUpdate(
  snapshot: AiJobSnapshot,
  set: (partial: Partial<AiStoreState> | ((state: AiStoreState) => Partial<AiStoreState>)) => void
) {
  if (snapshot.status === 'completed') {
    const suggestions = snapshot.smartCropSuggestions ?? [];
    set({
      smartCropSuggestions: {
        imagePath: snapshot.targetPath ?? null,
        suggestions,
      },
    });
    return;
  }
  if (snapshot.status === 'failed' && snapshot.error) {
    notifyAiToast(`Smart crop failed: ${snapshot.error}`, 'error');
  }
}

function handleFindDuplicatesTerminalUpdate(
  snapshot: AiJobSnapshot,
  get: () => AiStoreState,
  set: (partial: Partial<AiStoreState> | ((state: AiStoreState) => Partial<AiStoreState>)) => void
) {
  if (snapshot.status === 'completed') {
    const clusters = snapshot.duplicateClusters ?? [];
    set((state) => ({
      similarityMode: EMPTY_SIMILARITY_MODE,
      autoTagMode: EMPTY_AUTO_TAG_MODE,
      bestShotMode: EMPTY_BEST_SHOT_MODE,
      faceMode: EMPTY_FACE_MODE,
      duplicateMode: {
        isActive: true,
        clusters,
        minSimilarity: state.duplicateMode.minSimilarity,
      },
    }));
    useViewerStore.getState().setViewMode('grid');
    if (clusters.length === 0) {
      notifyAiToast('No near-duplicates found at this threshold.', 'info');
    }
    void get().refreshStatus();
    return;
  }

  if (snapshot.status === 'failed' && snapshot.error) {
    notifyAiToast(`Duplicate scan failed: ${snapshot.error}`, 'error');
  }
}

function handleAutoTagTerminalUpdate(
  snapshot: AiJobSnapshot,
  get: () => AiStoreState,
  set: (partial: Partial<AiStoreState> | ((state: AiStoreState) => Partial<AiStoreState>)) => void
) {
  if (snapshot.status === 'completed') {
    const results = snapshot.autoTags ?? [];
    set({
      similarityMode: EMPTY_SIMILARITY_MODE,
      duplicateMode: EMPTY_DUPLICATE_MODE,
      bestShotMode: EMPTY_BEST_SHOT_MODE,
      faceMode: EMPTY_FACE_MODE,
      autoTagMode: {
        isActive: true,
        results,
        selectedTag: null,
      },
    });
    useViewerStore.getState().setViewMode('grid');
    if (!results.some((entry) => entry.tags.length > 0)) {
      notifyAiToast('No matching categories found.', 'info');
    }
    void get().refreshStatus();
    return;
  }

  if (snapshot.status === 'failed' && snapshot.error) {
    notifyAiToast(`Auto-tagging failed: ${snapshot.error}`, 'error');
  }
}

function handleBestShotTerminalUpdate(
  snapshot: AiJobSnapshot,
  get: () => AiStoreState,
  set: (partial: Partial<AiStoreState> | ((state: AiStoreState) => Partial<AiStoreState>)) => void
) {
  if (snapshot.status === 'completed') {
    const results = snapshot.bestShotScores ?? [];
    set({
      similarityMode: EMPTY_SIMILARITY_MODE,
      duplicateMode: EMPTY_DUPLICATE_MODE,
      autoTagMode: EMPTY_AUTO_TAG_MODE,
      faceMode: EMPTY_FACE_MODE,
      bestShotMode: {
        isActive: true,
        results,
        slice: 'all',
      },
    });
    useViewerStore.getState().setViewMode('grid');
    if (results.length === 0) {
      notifyAiToast('No readable photos to rank.', 'info');
    }
    void get().refreshStatus();
    return;
  }

  if (snapshot.status === 'failed' && snapshot.error) {
    notifyAiToast(`Best shot ranking failed: ${snapshot.error}`, 'error');
  }
}

function handleDetectFacesTerminalUpdate(
  snapshot: AiJobSnapshot,
  get: () => AiStoreState,
  set: (partial: Partial<AiStoreState> | ((state: AiStoreState) => Partial<AiStoreState>)) => void
) {
  if (snapshot.status === 'completed') {
    const results = snapshot.faceAnalyses ?? [];
    set({
      similarityMode: EMPTY_SIMILARITY_MODE,
      duplicateMode: EMPTY_DUPLICATE_MODE,
      autoTagMode: EMPTY_AUTO_TAG_MODE,
      bestShotMode: EMPTY_BEST_SHOT_MODE,
      faceMode: {
        isActive: true,
        results,
        filter: 'all',
      },
    });
    useViewerStore.getState().setViewMode('grid');
    if (!results.some((entry) => entry.faceCount > 0)) {
      notifyAiToast('No faces detected in this folder.', 'info');
    }
    void get().refreshStatus();
    return;
  }

  if (snapshot.status === 'failed' && snapshot.error) {
    notifyAiToast(`Face detection failed: ${snapshot.error}`, 'error');
  }
}

function handleSimilarityTerminalUpdate(
  snapshot: AiJobSnapshot,
  get: () => AiStoreState,
  set: (partial: Partial<AiStoreState> | ((state: AiStoreState) => Partial<AiStoreState>)) => void
) {
  if (snapshot.status === 'completed' && snapshot.results) {
    const nextMode = snapshot.kind === 'semanticSearch' ? 'semantic' : 'similar';
    const defaultMinScore =
      nextMode === 'semantic' ? DEFAULT_MIN_SEMANTIC_SCORE : DEFAULT_MIN_SIMILARITY_SCORE;

    set((state) => ({
      duplicateMode: EMPTY_DUPLICATE_MODE,
      autoTagMode: EMPTY_AUTO_TAG_MODE,
      bestShotMode: EMPTY_BEST_SHOT_MODE,
      faceMode: EMPTY_FACE_MODE,
      similarityMode: {
        isActive: true,
        mode: nextMode,
        targetPath:
          nextMode === 'similar' ? (snapshot.targetPath ?? state.similarityMode.targetPath) : null,
        query: nextMode === 'semantic' ? (snapshot.query ?? state.similarityMode.query) : null,
        results: snapshot.results ?? [],
        minScore:
          state.similarityMode.isActive && state.similarityMode.mode === nextMode
            ? state.similarityMode.minScore
            : defaultMinScore,
      },
    }));
    useViewerStore.getState().setViewMode('grid');
    void get().refreshStatus();
    return;
  }

  if (snapshot.status === 'failed' && snapshot.error) {
    const label = snapshot.kind === 'semanticSearch' ? 'AI search' : 'Find similar images';
    notifyAiToast(`${label} failed: ${snapshot.error}`, 'error');
  }
}

function handleSearchTerminalUpdate(
  snapshot: AiJobSnapshot,
  get: () => AiStoreState,
  set: (partial: Partial<AiStoreState> | ((state: AiStoreState) => Partial<AiStoreState>)) => void
) {
  const { supersededJobIds, pendingSearchRequest } = get();
  const isSuperseded = supersededJobIds.includes(snapshot.jobId);

  if (pendingSearchRequest) {
    set({ pendingSearchRequest: null });
    void startPendingRequest(pendingSearchRequest, (missing) =>
      set({ downloadPromptRequest: missing })
    );
    return;
  }

  if (isSuperseded) {
    return;
  }

  switch (snapshot.kind) {
    case 'extractText':
      handleExtractTextTerminalUpdate(snapshot);
      return;
    case 'removeBackground':
      handleRemoveBackgroundTerminalUpdate(snapshot);
      return;
    case 'suggestSmartCrops':
      handleSmartCropTerminalUpdate(snapshot, set);
      return;
    case 'findDuplicates':
      handleFindDuplicatesTerminalUpdate(snapshot, get, set);
      return;
    case 'autoTag':
      handleAutoTagTerminalUpdate(snapshot, get, set);
      return;
    case 'rankBestShots':
      handleBestShotTerminalUpdate(snapshot, get, set);
      return;
    case 'detectFaces':
      handleDetectFacesTerminalUpdate(snapshot, get, set);
      return;
    case 'findSimilar':
    case 'semanticSearch':
      handleSimilarityTerminalUpdate(snapshot, get, set);
      return;
    case 'downloadModel':
      return;
  }
}
