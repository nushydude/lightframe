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

interface TrackedActiveJob {
  jobId: string;
  kind: AiJobSnapshot['kind'];
  sessionId: string | null;
  minSimilarity?: number;
}

interface ResumeRequestContext {
  sessionId: string | null;
  folderPath: string | null;
}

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

function isSessionScopedJobKind(kind: AiJobSnapshot['kind']): boolean {
  return kind !== 'downloadModel';
}

function isReplaceableJobKind(kind: AiJobSnapshot['kind']): boolean {
  return isSessionScopedJobKind(kind);
}

function isSnapshotForCurrentSession(
  snapshot: AiJobSnapshot,
  currentSessionId: string | null
): boolean {
  if (!isSessionScopedJobKind(snapshot.kind) || snapshot.sessionId == null) {
    return true;
  }
  return snapshot.sessionId === currentSessionId;
}

function shouldAcceptSnapshot(
  existing: AiJobSnapshot | undefined,
  incoming: AiJobSnapshot
): boolean {
  if (!existing) {
    return true;
  }
  if (
    typeof existing.revision === 'number' &&
    Number.isFinite(existing.revision) &&
    typeof incoming.revision === 'number' &&
    Number.isFinite(incoming.revision)
  ) {
    if (incoming.revision !== existing.revision) {
      return incoming.revision > existing.revision;
    }
    return !(isTerminalJobStatus(existing.status) && !isTerminalJobStatus(incoming.status));
  }

  if (isTerminalJobStatus(existing.status) && !isTerminalJobStatus(incoming.status)) {
    return false;
  }
  if (existing.status === 'running' && incoming.status === 'queued') {
    return false;
  }
  return !(
    existing.status === 'running' &&
    incoming.status === 'running' &&
    incoming.total === existing.total &&
    incoming.completed < existing.completed
  );
}

function recordSupersededJobId(existing: string[], jobId: string): string[] {
  if (existing.includes(jobId)) return existing;
  return [jobId, ...existing].slice(0, MAX_SUPERSEDED_JOB_IDS);
}

function recordSupersededJobIds(existing: string[], jobIds: string[]): string[] {
  return jobIds.reduce((acc, jobId) => recordSupersededJobId(acc, jobId), existing);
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

function upsertJob(
  jobs: AiJobSnapshot[],
  incoming: AiJobSnapshot
): { jobs: AiJobSnapshot[]; accepted: boolean } {
  const index = jobs.findIndex((job) => job.jobId === incoming.jobId);
  if (index !== -1 && !shouldAcceptSnapshot(jobs[index], incoming)) {
    return { jobs, accepted: false };
  }
  const stored = compactJobSnapshot(incoming);
  if (index === -1) {
    return { jobs: [stored, ...jobs].slice(0, 20), accepted: true };
  }
  const next = [...jobs];
  next[index] = stored;
  return { jobs: next, accepted: true };
}

function mergeHydratedJobs(
  existingJobs: AiJobSnapshot[],
  remoteJobs: AiJobSnapshot[],
  currentSessionId: string | null
): { jobs: AiJobSnapshot[]; completedJobIds: Set<string> } {
  const byId = new Map<string, AiJobSnapshot>();
  for (const job of existingJobs) {
    byId.set(job.jobId, job);
  }

  const completedJobIds = new Set<string>();
  for (const snapshot of remoteJobs) {
    if (!isSnapshotForCurrentSession(snapshot, currentSessionId)) {
      continue;
    }
    if (shouldAcceptSnapshot(byId.get(snapshot.jobId), snapshot)) {
      byId.set(snapshot.jobId, compactJobSnapshot(snapshot));
      if (isTerminalJobStatus(snapshot.status)) {
        completedJobIds.add(snapshot.jobId);
      }
    }
  }

  const active: AiJobSnapshot[] = [];
  const terminal: AiJobSnapshot[] = [];
  for (const job of byId.values()) {
    if (isActiveJobStatus(job.status)) {
      active.push(job);
    } else {
      terminal.push(job);
    }
  }

  return {
    jobs: [...active, ...terminal].slice(0, 20),
    completedJobIds,
  };
}

function hasActiveDownloadJob(state: AiStoreState): boolean {
  return (
    state.activeJob?.kind === 'downloadModel' ||
    state.trackedActiveJobs.some((job) => job.kind === 'downloadModel')
  );
}

function findActiveReplaceableJobId(state: AiStoreState): string | null {
  if (state.activeJob && isReplaceableJobKind(state.activeJob.kind)) {
    return state.activeJob.jobId;
  }
  const tracked = state.trackedActiveJobs.find((job) => isReplaceableJobKind(job.kind));
  return tracked?.jobId ?? null;
}

function collectActiveSessionJobIds(state: AiStoreState): string[] {
  const ids = new Set<string>();
  if (state.activeJob && isSessionScopedJobKind(state.activeJob.kind)) {
    ids.add(state.activeJob.jobId);
  }
  for (const job of state.jobs) {
    if (isActiveJobStatus(job.status) && isSessionScopedJobKind(job.kind)) {
      ids.add(job.jobId);
    }
  }
  for (const tracked of state.trackedActiveJobs) {
    if (isSessionScopedJobKind(tracked.kind)) {
      ids.add(tracked.jobId);
    }
  }
  return Array.from(ids);
}

interface AiStoreState {
  status: AiStatus | null;
  statusLoading: boolean;
  statusError: string | null;
  jobs: AiJobSnapshot[];
  activeJob: AiJobSnapshot | null;
  downloadPromptRequest: PendingAiRequest | null;
  resumeRequestAfterDownload: PendingAiRequest | null;
  resumeRequestContext: ResumeRequestContext | null;
  pendingSearchRequest: PendingJobRequest | null;
  pendingDuplicateThreshold: number | null;
  trackedActiveJobs: TrackedActiveJob[];
  supersededJobIds: string[];
  similarityMode: SimilarityModeState;
  duplicateMode: DuplicateModeState;
  autoTagMode: AutoTagModeState;
  bestShotMode: BestShotModeState;
  faceMode: FaceModeState;
  smartCropSuggestions: SmartCropSuggestionsState;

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
  clearForFolderChange: () => Promise<void>;
  setSimilarityMinScore: (minScore: number) => void;
  selectAutoTag: (label: string | null) => void;
  setBestShotSlice: (slice: BestShotSlice) => void;
  setFaceFilter: (filter: FaceFilterMode) => void;
  exitSimilarityMode: () => void;
  exitDuplicateMode: () => void;
  exitAutoTagMode: () => void;
  exitBestShotMode: () => void;
  exitFaceMode: () => void;
}

type AiStoreSet = (
  partial: Partial<AiStoreState> | ((state: AiStoreState) => Partial<AiStoreState>)
) => void;

interface StartJobOptions {
  kind: AiJobSnapshot['kind'];
  sessionId: string | null;
  minSimilarity?: number;
  errorPrefix: string;
  missingModelRequest?: PendingAiRequest;
  onMissingModel?: (request: PendingAiRequest) => void;
  onStartFailed?: () => void;
  onJobStarted: (job: TrackedActiveJob) => void;
  start: () => Promise<{ jobId: string }>;
}

async function runAiJobStart(options: StartJobOptions): Promise<void> {
  try {
    const response = await options.start();
    if (response?.jobId) {
      options.onJobStarted({
        jobId: response.jobId,
        kind: options.kind,
        sessionId: options.sessionId,
        minSimilarity: options.minSimilarity,
      });
    } else {
      options.onStartFailed?.();
    }
  } catch (error) {
    options.onStartFailed?.();
    const message = error instanceof Error ? error.message : String(error);
    if (
      options.missingModelRequest &&
      options.onMissingModel &&
      message.includes('AI_MODEL_NOT_INSTALLED')
    ) {
      options.onMissingModel(options.missingModelRequest);
      return;
    }
    notifyAiToast(`${options.errorPrefix}: ${message}`, 'error');
  }
}

function recordStartedJob(job: TrackedActiveJob, get: () => AiStoreState, set: AiStoreSet) {
  const currentSessionId = useViewerStore.getState().sessionId;
  if (isSessionScopedJobKind(job.kind) && job.sessionId !== currentSessionId) {
    set((state) => ({
      supersededJobIds: recordSupersededJobId(state.supersededJobIds, job.jobId),
      pendingDuplicateThreshold:
        job.kind === 'findDuplicates' ? null : state.pendingDuplicateThreshold,
    }));
    void get().cancelJob(job.jobId);
    return;
  }

  const existing = get().jobs.find((entry) => entry.jobId === job.jobId);
  if (existing && isTerminalJobStatus(existing.status)) {
    return;
  }

  set((state) => ({
    trackedActiveJobs: state.trackedActiveJobs.some((entry) => entry.jobId === job.jobId)
      ? state.trackedActiveJobs
      : [job, ...state.trackedActiveJobs].slice(0, MAX_SUPERSEDED_JOB_IDS),
  }));
}

async function runSessionAiJobStart(
  request: PendingAiRequest,
  emptyMessage: string,
  errorPrefix: string,
  start: (sessionId: string) => Promise<{ jobId: string }>,
  onMissingModel: (missing: PendingAiRequest) => void,
  onJobStarted: (job: TrackedActiveJob) => void,
  onStartFailed?: () => void
): Promise<void> {
  const sessionId = useViewerStore.getState().sessionId;
  if (!sessionId) {
    onStartFailed?.();
    notifyAiToast(emptyMessage, 'info');
    return;
  }
  await runAiJobStart({
    kind: request.kind,
    sessionId,
    minSimilarity: request.kind === 'findDuplicates' ? request.minSimilarity : undefined,
    errorPrefix,
    missingModelRequest: request,
    onMissingModel,
    onStartFailed,
    onJobStarted,
    start: () => start(sessionId),
  });
}

async function startPendingRequest(
  request: PendingJobRequest,
  onMissingModel: (missing: PendingAiRequest) => void,
  onJobStarted: (job: TrackedActiveJob) => void,
  set: AiStoreSet
): Promise<void> {
  const currentSessionId = useViewerStore.getState().sessionId;
  switch (request.kind) {
    case 'findSimilar':
      return runAiJobStart({
        kind: 'findSimilar',
        sessionId: currentSessionId,
        errorPrefix: 'Could not start similarity scan',
        missingModelRequest: request,
        onMissingModel,
        onJobStarted,
        start: () => findSimilarImages(request.targetPath),
      });
    case 'semanticSearch':
      return runSessionAiJobStart(
        request,
        'Open a folder before running AI search.',
        'Could not start AI search',
        (sessionId) => searchImagesByText(sessionId, request.query),
        onMissingModel,
        onJobStarted
      );
    case 'findDuplicates':
      set({ pendingDuplicateThreshold: request.minSimilarity });
      return runSessionAiJobStart(
        request,
        'Open a folder before scanning for duplicates.',
        'Could not start duplicate scan',
        (sessionId) => findDuplicateClusters(sessionId, request.minSimilarity),
        onMissingModel,
        onJobStarted,
        () => set({ pendingDuplicateThreshold: null })
      );
    case 'autoTag':
      return runSessionAiJobStart(
        request,
        'Open a folder before auto-tagging photos.',
        'Could not start auto-tagging',
        autoTagImages,
        onMissingModel,
        onJobStarted
      );
    case 'rankBestShots':
      return runSessionAiJobStart(
        request,
        'Open a folder before ranking best shots.',
        'Could not start best shot ranking',
        rankBestShots,
        onMissingModel,
        onJobStarted
      );
    case 'detectFaces':
      return runSessionAiJobStart(
        request,
        'Open a folder before detecting faces.',
        'Could not start face detection',
        detectFaces,
        onMissingModel,
        onJobStarted
      );
    case 'removeBackground':
      return runAiJobStart({
        kind: 'removeBackground',
        sessionId: currentSessionId,
        errorPrefix: 'Could not start subject cutout',
        missingModelRequest: request,
        onMissingModel,
        onJobStarted,
        start: () => removeImageBackground(request.targetPath),
      });
    case 'suggestSmartCrops':
      return runAiJobStart({
        kind: 'suggestSmartCrops',
        sessionId: currentSessionId,
        errorPrefix: 'Could not suggest smart crops',
        onJobStarted,
        start: () => suggestSmartCrops(request.imagePath),
      });
    case 'extractText':
      return runAiJobStart({
        kind: 'extractText',
        sessionId: currentSessionId,
        errorPrefix: 'Could not extract text',
        onJobStarted,
        start: () => extractTextFromImage(request.targetPath),
      });
  }
}

async function supersedeOrStartRequest(
  request: PendingJobRequest,
  get: () => AiStoreState,
  set: AiStoreSet
): Promise<void> {
  const existingJobId = findActiveReplaceableJobId(get());
  if (existingJobId) {
    set((state) => ({
      pendingSearchRequest: request,
      supersededJobIds: recordSupersededJobId(state.supersededJobIds, existingJobId),
    }));
    await get().cancelJob(existingJobId);
    return;
  }

  await startPendingRequest(
    request,
    (missing) => set({ downloadPromptRequest: missing }),
    (job) => recordStartedJob(job, get, set),
    set
  );
}

async function queueOrStartSearchRequest(
  request: PendingAiRequest,
  isReady: (status: AiStatus | null) => boolean,
  get: () => AiStoreState,
  set: AiStoreSet
): Promise<void> {
  if (hasActiveDownloadJob(get())) {
    notifyAiToast('Wait for model download to finish or cancel it first.', 'info');
    return;
  }
  const status = get().status ?? (await get().refreshStatus());
  if (!isReady(status)) {
    set({ downloadPromptRequest: request });
    return;
  }
  await supersedeOrStartRequest(request, get, set);
}

async function queueOrStartNonModelRequest(
  request:
    { kind: 'extractText'; targetPath: string } | { kind: 'suggestSmartCrops'; imagePath: string },
  get: () => AiStoreState,
  set: AiStoreSet
): Promise<void> {
  if (hasActiveDownloadJob(get())) {
    notifyAiToast('Wait for model download to finish or cancel it first.', 'info');
    return;
  }
  await supersedeOrStartRequest(request, get, set);
}

export const useAiStore = create<AiStoreState>((set, get) => ({
  status: null,
  statusLoading: false,
  statusError: null,
  jobs: [],
  activeJob: null,
  downloadPromptRequest: null,
  resumeRequestAfterDownload: null,
  resumeRequestContext: null,
  pendingSearchRequest: null,
  pendingDuplicateThreshold: null,
  trackedActiveJobs: [],
  supersededJobIds: [],
  similarityMode: EMPTY_SIMILARITY_MODE,
  duplicateMode: EMPTY_DUPLICATE_MODE,
  autoTagMode: EMPTY_AUTO_TAG_MODE,
  bestShotMode: EMPTY_BEST_SHOT_MODE,
  faceMode: EMPTY_FACE_MODE,
  smartCropSuggestions: EMPTY_SMART_CROP_SUGGESTIONS,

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
      const remoteJobs = await getAiJobs();
      const currentSessionId = useViewerStore.getState().sessionId;
      set((state) => {
        const { jobs, completedJobIds } = mergeHydratedJobs(
          state.jobs,
          remoteJobs,
          currentSessionId
        );
        return {
          jobs,
          trackedActiveJobs: state.trackedActiveJobs.filter(
            (item) => !completedJobIds.has(item.jobId)
          ),
          activeJob: jobs.find((job) => isActiveJobStatus(job.status)) ?? null,
        };
      });
    } catch {
      // Ignore hydration errors in secondary windows or non-Tauri environments.
    }
  },

  applyJobUpdate: (snapshot) => {
    const currentSessionId = useViewerStore.getState().sessionId;
    if (!isSnapshotForCurrentSession(snapshot, currentSessionId)) {
      return;
    }

    const result = upsertJob(get().jobs, snapshot);
    if (!result.accepted) {
      return;
    }

    const trackedBeforeUpdate = get().trackedActiveJobs.find(
      (item) => item.jobId === snapshot.jobId
    );
    const nextJobs = result.jobs;
    const activeJob = nextJobs.find((job) => isActiveJobStatus(job.status)) ?? null;
    set((state) => ({
      jobs: nextJobs,
      activeJob,
      trackedActiveJobs: isTerminalJobStatus(snapshot.status)
        ? state.trackedActiveJobs.filter((item) => item.jobId !== snapshot.jobId)
        : state.trackedActiveJobs,
    }));

    if (snapshot.kind === 'downloadModel') {
      handleDownloadJobUpdate(snapshot, get, set);
      return;
    }

    if (isReplaceableJobKind(snapshot.kind) && isTerminalJobStatus(snapshot.status)) {
      handleSearchTerminalUpdate(snapshot, trackedBeforeUpdate?.minSimilarity, get, set);
    }
  },

  requestFindSimilar: async (targetPath) => {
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
    const threshold = clampDuplicateThreshold(minSimilarity ?? get().duplicateMode.minSimilarity);

    await queueOrStartSearchRequest(
      { kind: 'findDuplicates', minSimilarity: threshold },
      (status) => Boolean(status?.ready),
      get,
      set
    );
  },

  requestAutoTag: async () => {
    await queueOrStartSearchRequest(
      { kind: 'autoTag' },
      (status) => Boolean(status?.semanticSearchReady),
      get,
      set
    );
  },

  requestRankBestShots: async () => {
    await queueOrStartSearchRequest(
      { kind: 'rankBestShots' },
      (status) => Boolean(status?.semanticSearchReady),
      get,
      set
    );
  },

  requestDetectFaces: async () => {
    await queueOrStartSearchRequest(
      { kind: 'detectFaces' },
      (status) => Boolean(status?.faceDetectionReady),
      get,
      set
    );
  },

  requestExtractText: async (targetPath) => {
    await queueOrStartNonModelRequest({ kind: 'extractText', targetPath }, get, set);
  },

  requestSmartCrops: async (imagePath) => {
    await queueOrStartNonModelRequest({ kind: 'suggestSmartCrops', imagePath }, get, set);
  },

  requestRemoveBackground: async (targetPath) => {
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
    const { sessionId, folderPath } = useViewerStore.getState();
    set({
      downloadPromptRequest: null,
      resumeRequestAfterDownload: request,
      resumeRequestContext: request ? { sessionId, folderPath } : null,
    });
    await get().startDownloadModel();
  },

  dismissDownloadPrompt: () => {
    set({
      downloadPromptRequest: null,
      resumeRequestAfterDownload: null,
      resumeRequestContext: null,
    });
  },

  startDownloadModel: async () => {
    try {
      const response = await downloadAiModel();
      if (response?.jobId) {
        recordStartedJob(
          { jobId: response.jobId, kind: 'downloadModel', sessionId: null },
          get,
          set
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      set({ resumeRequestAfterDownload: null, resumeRequestContext: null });
      notifyAiToast(`Could not start AI download: ${message}`, 'error');
    }
  },

  removeModel: async () => {
    try {
      const status = await deleteAiModel();
      set({
        status,
        pendingDuplicateThreshold: null,
        similarityMode: EMPTY_SIMILARITY_MODE,
        duplicateMode: EMPTY_DUPLICATE_MODE,
        autoTagMode: EMPTY_AUTO_TAG_MODE,
        bestShotMode: EMPTY_BEST_SHOT_MODE,
        faceMode: EMPTY_FACE_MODE,
        smartCropSuggestions: EMPTY_SMART_CROP_SUGGESTIONS,
      });
      notifyAiToast('Removed local CPU AI models and runtime.', 'info');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      notifyAiToast(`Could not remove AI model: ${message}`, 'error');
      const refreshed = await get().refreshStatus();
      if (refreshed && !refreshed.ready) {
        set({
          similarityMode: EMPTY_SIMILARITY_MODE,
          duplicateMode: EMPTY_DUPLICATE_MODE,
          autoTagMode: EMPTY_AUTO_TAG_MODE,
          bestShotMode: EMPTY_BEST_SHOT_MODE,
          faceMode: EMPTY_FACE_MODE,
          smartCropSuggestions: EMPTY_SMART_CROP_SUGGESTIONS,
        });
      }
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
      const cancelled = await cancelAiJob(jobId);
      if (!cancelled) {
        set((state) => {
          const remainingTracked = state.trackedActiveJobs.filter((job) => job.jobId !== jobId);
          const remainingJobs = state.jobs.filter(
            (job) => !(job.jobId === jobId && isActiveJobStatus(job.status))
          );
          const stillHasDuplicateJob =
            remainingTracked.some((job) => job.kind === 'findDuplicates') ||
            remainingJobs.some(
              (job) => job.kind === 'findDuplicates' && isActiveJobStatus(job.status)
            );
          return {
            trackedActiveJobs: remainingTracked,
            jobs: remainingJobs,
            activeJob: state.activeJob?.jobId === jobId ? null : state.activeJob,
            pendingDuplicateThreshold: stillHasDuplicateJob
              ? state.pendingDuplicateThreshold
              : null,
          };
        });
        await get().hydrateJobs();
        const pending = get().pendingSearchRequest;
        if (pending && !findActiveReplaceableJobId(get()) && !hasActiveDownloadJob(get())) {
          set({ pendingSearchRequest: null });
          void startPendingRequest(
            pending,
            (missing) => set({ downloadPromptRequest: missing }),
            (job) => recordStartedJob(job, get, set),
            set
          );
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      notifyAiToast(`Could not cancel AI job: ${message}`, 'error');
    }
  },

  cancelActiveSimilarityJob: async () => {
    const jobIds = collectActiveSessionJobIds(get());
    set((state) => ({
      pendingSearchRequest: null,
      pendingDuplicateThreshold: null,
      resumeRequestAfterDownload: null,
      resumeRequestContext: null,
      trackedActiveJobs: state.trackedActiveJobs.filter((job) => !isSessionScopedJobKind(job.kind)),
      supersededJobIds: recordSupersededJobIds(state.supersededJobIds, jobIds),
    }));
    await Promise.all(jobIds.map((jobId) => get().cancelJob(jobId)));
  },

  clearForFolderChange: async () => {
    const jobIds = collectActiveSessionJobIds(get());
    set((state) => {
      const remainingJobs = state.jobs.filter((job) => !isSessionScopedJobKind(job.kind));
      return {
        pendingSearchRequest: null,
        pendingDuplicateThreshold: null,
        resumeRequestAfterDownload: null,
        resumeRequestContext: null,
        downloadPromptRequest: null,
        trackedActiveJobs: state.trackedActiveJobs.filter(
          (job) => !isSessionScopedJobKind(job.kind)
        ),
        supersededJobIds: recordSupersededJobIds(state.supersededJobIds, jobIds),
        similarityMode: EMPTY_SIMILARITY_MODE,
        duplicateMode: EMPTY_DUPLICATE_MODE,
        autoTagMode: EMPTY_AUTO_TAG_MODE,
        bestShotMode: EMPTY_BEST_SHOT_MODE,
        faceMode: EMPTY_FACE_MODE,
        smartCropSuggestions: EMPTY_SMART_CROP_SUGGESTIONS,
        jobs: remainingJobs,
        activeJob: remainingJobs.find((job) => isActiveJobStatus(job.status)) ?? null,
      };
    });
    await Promise.all(jobIds.map((jobId) => get().cancelJob(jobId)));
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
    set({ duplicateMode: EMPTY_DUPLICATE_MODE, pendingDuplicateThreshold: null });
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
}));

function handleDownloadJobUpdate(
  snapshot: AiJobSnapshot,
  get: () => AiStoreState,
  set: (partial: Partial<AiStoreState>) => void
) {
  if (snapshot.status === 'completed') {
    const resumeRequest = get().resumeRequestAfterDownload;
    const resumeContext = get().resumeRequestContext;
    set({
      resumeRequestAfterDownload: null,
      resumeRequestContext: null,
      downloadPromptRequest: null,
    });
    void get()
      .refreshStatus()
      .then(() => {
        if (!resumeRequest) return;
        if (resumeContext) {
          const current = useViewerStore.getState();
          if (
            current.sessionId !== resumeContext.sessionId ||
            current.folderPath !== resumeContext.folderPath
          ) {
            return;
          }
        }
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
    set({ resumeRequestAfterDownload: null, resumeRequestContext: null });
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
  trackedMinSimilarity: number | undefined,
  set: AiStoreSet
) {
  if (snapshot.status === 'completed') {
    const clusters = snapshot.duplicateClusters ?? [];
    set((state) => ({
      similarityMode: EMPTY_SIMILARITY_MODE,
      autoTagMode: EMPTY_AUTO_TAG_MODE,
      bestShotMode: EMPTY_BEST_SHOT_MODE,
      faceMode: EMPTY_FACE_MODE,
      pendingDuplicateThreshold: null,
      duplicateMode: {
        isActive: true,
        clusters,
        minSimilarity: clampDuplicateThreshold(
          trackedMinSimilarity ??
            state.pendingDuplicateThreshold ??
            state.duplicateMode.minSimilarity
        ),
      },
    }));
    useViewerStore.getState().setViewMode('grid');
    if (clusters.length === 0) {
      notifyAiToast('No near-duplicates found at this threshold.', 'info');
    }
    return;
  }

  set({ pendingDuplicateThreshold: null });
  if (snapshot.status === 'failed' && snapshot.error) {
    notifyAiToast(`Duplicate scan failed: ${snapshot.error}`, 'error');
  }
}

function handleAutoTagTerminalUpdate(snapshot: AiJobSnapshot, set: AiStoreSet) {
  if (snapshot.status === 'completed') {
    const results = snapshot.autoTags ?? [];
    set({
      similarityMode: EMPTY_SIMILARITY_MODE,
      duplicateMode: EMPTY_DUPLICATE_MODE,
      bestShotMode: EMPTY_BEST_SHOT_MODE,
      faceMode: EMPTY_FACE_MODE,
      pendingDuplicateThreshold: null,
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
    return;
  }

  if (snapshot.status === 'failed' && snapshot.error) {
    notifyAiToast(`Auto-tagging failed: ${snapshot.error}`, 'error');
  }
}

function handleBestShotTerminalUpdate(snapshot: AiJobSnapshot, set: AiStoreSet) {
  if (snapshot.status === 'completed') {
    const results = snapshot.bestShotScores ?? [];
    set({
      similarityMode: EMPTY_SIMILARITY_MODE,
      duplicateMode: EMPTY_DUPLICATE_MODE,
      autoTagMode: EMPTY_AUTO_TAG_MODE,
      faceMode: EMPTY_FACE_MODE,
      pendingDuplicateThreshold: null,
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
    return;
  }

  if (snapshot.status === 'failed' && snapshot.error) {
    notifyAiToast(`Best shot ranking failed: ${snapshot.error}`, 'error');
  }
}

function handleDetectFacesTerminalUpdate(snapshot: AiJobSnapshot, set: AiStoreSet) {
  if (snapshot.status === 'completed') {
    const results = snapshot.faceAnalyses ?? [];
    set({
      similarityMode: EMPTY_SIMILARITY_MODE,
      duplicateMode: EMPTY_DUPLICATE_MODE,
      autoTagMode: EMPTY_AUTO_TAG_MODE,
      bestShotMode: EMPTY_BEST_SHOT_MODE,
      pendingDuplicateThreshold: null,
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
    return;
  }

  if (snapshot.status === 'failed' && snapshot.error) {
    notifyAiToast(`Face detection failed: ${snapshot.error}`, 'error');
  }
}

function handleSimilarityTerminalUpdate(snapshot: AiJobSnapshot, set: AiStoreSet) {
  if (snapshot.status === 'completed' && snapshot.results) {
    const nextMode = snapshot.kind === 'semanticSearch' ? 'semantic' : 'similar';
    const defaultMinScore =
      nextMode === 'semantic' ? DEFAULT_MIN_SEMANTIC_SCORE : DEFAULT_MIN_SIMILARITY_SCORE;

    set((state) => ({
      duplicateMode: EMPTY_DUPLICATE_MODE,
      autoTagMode: EMPTY_AUTO_TAG_MODE,
      bestShotMode: EMPTY_BEST_SHOT_MODE,
      faceMode: EMPTY_FACE_MODE,
      pendingDuplicateThreshold: null,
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
    return;
  }

  if (snapshot.status === 'failed' && snapshot.error) {
    const label = snapshot.kind === 'semanticSearch' ? 'AI search' : 'Find similar images';
    notifyAiToast(`${label} failed: ${snapshot.error}`, 'error');
  }
}

function handleSearchTerminalUpdate(
  snapshot: AiJobSnapshot,
  trackedMinSimilarity: number | undefined,
  get: () => AiStoreState,
  set: AiStoreSet
) {
  const { supersededJobIds, pendingSearchRequest } = get();
  const isSuperseded = supersededJobIds.includes(snapshot.jobId);

  if (pendingSearchRequest) {
    set({
      pendingSearchRequest: null,
      pendingDuplicateThreshold:
        pendingSearchRequest.kind === 'findDuplicates' ? pendingSearchRequest.minSimilarity : null,
    });
    void startPendingRequest(
      pendingSearchRequest,
      (missing) => set({ downloadPromptRequest: missing }),
      (job) => recordStartedJob(job, get, set),
      set
    );
    return;
  }

  if (isSuperseded) {
    if (snapshot.kind === 'findDuplicates') {
      set({ pendingDuplicateThreshold: null });
    }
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
      handleFindDuplicatesTerminalUpdate(snapshot, trackedMinSimilarity, set);
      return;
    case 'autoTag':
      handleAutoTagTerminalUpdate(snapshot, set);
      return;
    case 'rankBestShots':
      handleBestShotTerminalUpdate(snapshot, set);
      return;
    case 'detectFaces':
      handleDetectFacesTerminalUpdate(snapshot, set);
      return;
    case 'findSimilar':
    case 'semanticSearch':
      handleSimilarityTerminalUpdate(snapshot, set);
      return;
    case 'downloadModel':
      return;
  }
}
