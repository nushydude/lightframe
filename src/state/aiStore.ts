import { create } from 'zustand';
import {
  cancelAiJob,
  clearAiEmbeddingCache,
  deleteAiModel,
  downloadAiModel,
  findSimilarImages,
  getAiJobs,
  getAiStatus,
  type AiJobSnapshot,
  type AiStatus,
  type SimilarityMatch,
} from '../services/tauriCommands';
import { useViewerStore } from './viewerStore';
import { useToastStore } from './toastStore';

interface ImageContextMenuState {
  x: number;
  y: number;
  imagePath: string;
}

interface SimilarityModeState {
  isActive: boolean;
  targetPath: string | null;
  results: SimilarityMatch[];
  minScore: number;
}

const DEFAULT_MIN_SIMILARITY_SCORE = 0.5;
const MAX_SUPERSEDED_JOB_IDS = 32;

const EMPTY_SIMILARITY_MODE: SimilarityModeState = {
  isActive: false,
  targetPath: null,
  results: [],
  minScore: DEFAULT_MIN_SIMILARITY_SCORE,
};

function isActiveJobStatus(status: AiJobSnapshot['status']): boolean {
  return status === 'queued' || status === 'running';
}

function isTerminalJobStatus(status: AiJobSnapshot['status']): boolean {
  return status === 'completed' || status === 'cancelled' || status === 'failed';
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

function upsertJob(jobs: AiJobSnapshot[], incoming: AiJobSnapshot): AiJobSnapshot[] {
  const index = jobs.findIndex((job) => job.jobId === incoming.jobId);
  if (index === -1) {
    return [incoming, ...jobs].slice(0, 20);
  }
  const next = [...jobs];
  next[index] = incoming;
  return next;
}

interface AiStoreState {
  status: AiStatus | null;
  statusLoading: boolean;
  statusError: string | null;
  jobs: AiJobSnapshot[];
  activeJob: AiJobSnapshot | null;
  downloadPromptTargetPath: string | null;
  resumeSimilarTargetAfterDownload: string | null;
  pendingFindSimilarTarget: string | null;
  supersededJobIds: string[];
  similarityMode: SimilarityModeState;
  contextMenu: ImageContextMenuState | null;

  refreshStatus: () => Promise<AiStatus | null>;
  hydrateJobs: () => Promise<void>;
  applyJobUpdate: (snapshot: AiJobSnapshot) => void;
  requestFindSimilar: (targetPath: string) => Promise<void>;
  confirmDownloadAndContinue: () => Promise<void>;
  dismissDownloadPrompt: () => void;
  startDownloadModel: () => Promise<void>;
  removeModel: () => Promise<void>;
  clearEmbeddingCache: () => Promise<void>;
  cancelJob: (jobId: string) => Promise<void>;
  cancelActiveSimilarityJob: () => Promise<void>;
  setSimilarityMinScore: (minScore: number) => void;
  exitSimilarityMode: () => void;
  openContextMenu: (x: number, y: number, imagePath: string) => void;
  closeContextMenu: () => void;
}

async function startFindSimilarScan(
  targetPath: string,
  onMissingModel: (path: string) => void
): Promise<void> {
  try {
    await findSimilarImages(targetPath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes('AI_MODEL_NOT_INSTALLED')) {
      onMissingModel(targetPath);
      return;
    }
    notifyAiToast(`Could not start similarity scan: ${message}`, 'error');
  }
}

export const useAiStore = create<AiStoreState>((set, get) => ({
  status: null,
  statusLoading: false,
  statusError: null,
  jobs: [],
  activeJob: null,
  downloadPromptTargetPath: null,
  resumeSimilarTargetAfterDownload: null,
  pendingFindSimilarTarget: null,
  supersededJobIds: [],
  similarityMode: EMPTY_SIMILARITY_MODE,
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
      const jobs = await getAiJobs();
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

    if (snapshot.kind === 'findSimilar' && isTerminalJobStatus(snapshot.status)) {
      handleFindSimilarTerminalUpdate(snapshot, get, set);
    }
  },

  requestFindSimilar: async (targetPath) => {
    set({ contextMenu: null });
    const status = get().status ?? (await get().refreshStatus());
    if (!status?.ready) {
      set({ downloadPromptTargetPath: targetPath });
      return;
    }

    const existing = get().activeJob;
    if (existing && existing.kind === 'findSimilar') {
      set((state) => ({
        pendingFindSimilarTarget: targetPath,
        supersededJobIds: recordSupersededJobId(state.supersededJobIds, existing.jobId),
      }));
      await get().cancelJob(existing.jobId);
      return;
    }

    await startFindSimilarScan(targetPath, (path) => set({ downloadPromptTargetPath: path }));
  },

  confirmDownloadAndContinue: async () => {
    const targetPath = get().downloadPromptTargetPath;
    set({
      downloadPromptTargetPath: null,
      resumeSimilarTargetAfterDownload: targetPath,
    });
    await get().startDownloadModel();
  },

  dismissDownloadPrompt: () => {
    set({ downloadPromptTargetPath: null, resumeSimilarTargetAfterDownload: null });
  },

  startDownloadModel: async () => {
    try {
      await downloadAiModel();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      set({ resumeSimilarTargetAfterDownload: null });
      notifyAiToast(`Could not start AI download: ${message}`, 'error');
    }
  },

  removeModel: async () => {
    try {
      const status = await deleteAiModel();
      set({ status, similarityMode: EMPTY_SIMILARITY_MODE });
      notifyAiToast('Removed local CPU AI model and runtime.', 'info');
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
      pendingFindSimilarTarget: null,
      supersededJobIds:
        active && active.kind === 'findSimilar'
          ? recordSupersededJobId(state.supersededJobIds, active.jobId)
          : state.supersededJobIds,
    }));
    if (active && active.kind === 'findSimilar') {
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

  exitSimilarityMode: () => {
    set({ similarityMode: EMPTY_SIMILARITY_MODE });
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
    const resumeTarget = get().resumeSimilarTargetAfterDownload;
    set({ resumeSimilarTargetAfterDownload: null, downloadPromptTargetPath: null });
    void get()
      .refreshStatus()
      .then(() => {
        if (resumeTarget) {
          void get().requestFindSimilar(resumeTarget);
        }
      });
    return;
  }

  if (snapshot.status === 'cancelled' || snapshot.status === 'failed') {
    set({ resumeSimilarTargetAfterDownload: null });
    if (snapshot.status === 'failed' && snapshot.error) {
      notifyAiToast(`AI download failed: ${snapshot.error}`, 'error');
    }
    void get().refreshStatus();
  }
}

function handleFindSimilarTerminalUpdate(
  snapshot: AiJobSnapshot,
  get: () => AiStoreState,
  set: (partial: Partial<AiStoreState> | ((state: AiStoreState) => Partial<AiStoreState>)) => void
) {
  const { supersededJobIds, pendingFindSimilarTarget } = get();
  const isSuperseded = supersededJobIds.includes(snapshot.jobId);

  if (pendingFindSimilarTarget) {
    set({ pendingFindSimilarTarget: null });
    void startFindSimilarScan(pendingFindSimilarTarget, (path) =>
      set({ downloadPromptTargetPath: path })
    );
    return;
  }

  if (isSuperseded) {
    return;
  }

  if (snapshot.status === 'completed' && snapshot.results) {
    set((state) => ({
      similarityMode: {
        isActive: true,
        targetPath: snapshot.targetPath ?? state.similarityMode.targetPath,
        results: snapshot.results ?? [],
        minScore: state.similarityMode.minScore,
      },
    }));
    useViewerStore.getState().setViewMode('grid');
    void get().refreshStatus();
    return;
  }

  if (snapshot.status === 'failed' && snapshot.error) {
    notifyAiToast(`Find similar images failed: ${snapshot.error}`, 'error');
  }
}
