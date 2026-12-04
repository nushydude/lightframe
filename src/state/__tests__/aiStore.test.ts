import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAiStore } from '../aiStore';
import { useViewerStore } from '../viewerStore';
import * as tauriCommands from '../../services/tauriCommands';

vi.mock('../../services/tauriCommands', async () => {
  const actual = await vi.importActual<typeof tauriCommands>('../../services/tauriCommands');
  return {
    ...actual,
    getAiStatus: vi.fn(),
    getAiJobs: vi.fn(),
    cancelAiJob: vi.fn(),
    downloadAiModel: vi.fn(),
    deleteAiModel: vi.fn(),
    clearAiEmbeddingCache: vi.fn(),
    findSimilarImages: vi.fn(),
  };
});

const MOCK_NOT_READY_STATUS: tauriCommands.AiStatus = {
  ready: false,
  modelInstalled: false,
  runtimeInstalled: false,
  modelId: 'clip-vit-base-patch32-int8',
  modelName: 'CLIP ViT-B/32 Vision (INT8 CPU)',
  modelSizeBytes: 0,
  runtimeSizeBytes: 0,
  expectedDownloadBytes: 117_000_000,
  embeddingCacheSizeBytes: 0,
  embeddingCacheEntries: 0,
  totalDiskUsageBytes: 0,
  executionProvider: 'CPU',
  platformSupported: true,
};

const MOCK_READY_STATUS: tauriCommands.AiStatus = {
  ...MOCK_NOT_READY_STATUS,
  ready: true,
  modelInstalled: true,
  runtimeInstalled: true,
  modelSizeBytes: 89_000_000,
  runtimeSizeBytes: 28_000_000,
  totalDiskUsageBytes: 117_000_000,
};

describe('aiStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAiStore.setState({
      status: null,
      statusLoading: false,
      statusError: null,
      jobs: [],
      activeJob: null,
      downloadPromptTargetPath: null,
      resumeSimilarTargetAfterDownload: null,
      pendingFindSimilarTarget: null,
      supersededJobIds: [],
      similarityMode: { isActive: false, targetPath: null, results: [], minScore: 0.5 },
      contextMenu: null,
    });
    useViewerStore.setState({ viewMode: 'viewer' });
  });

  it('prompts for on-demand download when model is not installed, then resumes scan on completion', async () => {
    vi.mocked(tauriCommands.getAiStatus)
      .mockResolvedValueOnce(MOCK_NOT_READY_STATUS)
      .mockResolvedValueOnce(MOCK_READY_STATUS);
    vi.mocked(tauriCommands.downloadAiModel).mockResolvedValue({ jobId: 'dl-1' });
    vi.mocked(tauriCommands.findSimilarImages).mockResolvedValue({ jobId: 'sim-1' });

    await useAiStore.getState().requestFindSimilar('C:\\Photos\\a.jpg');
    expect(useAiStore.getState().downloadPromptTargetPath).toBe('C:\\Photos\\a.jpg');
    expect(tauriCommands.findSimilarImages).not.toHaveBeenCalled();

    await useAiStore.getState().confirmDownloadAndContinue();
    expect(tauriCommands.downloadAiModel).toHaveBeenCalledTimes(1);
    expect(useAiStore.getState().downloadPromptTargetPath).toBeNull();
    expect(useAiStore.getState().resumeSimilarTargetAfterDownload).toBe('C:\\Photos\\a.jpg');

    useAiStore.getState().applyJobUpdate({
      jobId: 'dl-1',
      kind: 'downloadModel',
      status: 'completed',
      phase: 'Ready',
      completed: 100,
      total: 100,
    });

    await vi.waitFor(() => {
      expect(tauriCommands.findSimilarImages).toHaveBeenCalledWith('C:\\Photos\\a.jpg');
    });
  });

  it('activates similarity mode and switches to grid view on findSimilar completion', () => {
    vi.mocked(tauriCommands.getAiStatus).mockResolvedValue(MOCK_READY_STATUS);

    useAiStore.getState().applyJobUpdate({
      jobId: 'sim-2',
      kind: 'findSimilar',
      status: 'running',
      phase: 'Scanning folder',
      completed: 2,
      total: 5,
      targetPath: 'C:\\Photos\\a.jpg',
    });
    expect(useAiStore.getState().activeJob?.jobId).toBe('sim-2');

    useAiStore.getState().applyJobUpdate({
      jobId: 'sim-2',
      kind: 'findSimilar',
      status: 'completed',
      phase: 'Complete',
      completed: 5,
      total: 5,
      targetPath: 'C:\\Photos\\a.jpg',
      results: [
        { path: 'C:\\Photos\\a.jpg', score: 1.0 },
        { path: 'C:\\Photos\\b.jpg', score: 0.88 },
      ],
    });

    const state = useAiStore.getState();
    expect(state.activeJob).toBeNull();
    expect(state.similarityMode.isActive).toBe(true);
    expect(state.similarityMode.results).toHaveLength(2);
    expect(useViewerStore.getState().viewMode).toBe('grid');
  });

  it('cancels active similarity job on folder switch and clamps minScore', async () => {
    vi.mocked(tauriCommands.cancelAiJob).mockResolvedValue(true);
    useAiStore.setState({
      activeJob: {
        jobId: 'sim-cancel-1',
        kind: 'findSimilar',
        status: 'running',
        phase: 'Scanning',
        completed: 1,
        total: 10,
      },
    });

    await useAiStore.getState().cancelActiveSimilarityJob();
    expect(tauriCommands.cancelAiJob).toHaveBeenCalledWith('sim-cancel-1');

    useAiStore.getState().setSimilarityMinScore(1.5);
    expect(useAiStore.getState().similarityMode.minScore).toBe(1);
    useAiStore.getState().setSimilarityMinScore(-0.2);
    expect(useAiStore.getState().similarityMode.minScore).toBe(0);
  });

  it('queues replacement findSimilar target until the superseded job reaches a terminal state', async () => {
    vi.mocked(tauriCommands.cancelAiJob).mockResolvedValue(true);
    vi.mocked(tauriCommands.findSimilarImages).mockResolvedValue({ jobId: 'sim-next' });

    useAiStore.setState({
      status: MOCK_READY_STATUS,
      activeJob: {
        jobId: 'sim-old',
        kind: 'findSimilar',
        status: 'running',
        phase: 'Scanning folder',
        completed: 1,
        total: 10,
        targetPath: 'C:\\Photos\\old.jpg',
      },
    });

    await useAiStore.getState().requestFindSimilar('C:\\Photos\\new.jpg');
    expect(tauriCommands.cancelAiJob).toHaveBeenCalledWith('sim-old');
    expect(tauriCommands.findSimilarImages).not.toHaveBeenCalled();
    expect(useAiStore.getState().pendingFindSimilarTarget).toBe('C:\\Photos\\new.jpg');

    useAiStore.getState().applyJobUpdate({
      jobId: 'sim-old',
      kind: 'findSimilar',
      status: 'cancelled',
      phase: 'Cancelled',
      completed: 1,
      total: 10,
      targetPath: 'C:\\Photos\\old.jpg',
    });

    await vi.waitFor(() => {
      expect(tauriCommands.findSimilarImages).toHaveBeenCalledWith('C:\\Photos\\new.jpg');
    });
    expect(useAiStore.getState().pendingFindSimilarTarget).toBeNull();
  });

  it('ignores late completed updates for a cancelled or superseded similarity job', async () => {
    vi.mocked(tauriCommands.cancelAiJob).mockResolvedValue(true);

    useAiStore.setState({
      status: MOCK_READY_STATUS,
      activeJob: {
        jobId: 'sim-stale',
        kind: 'findSimilar',
        status: 'running',
        phase: 'Scanning folder',
        completed: 4,
        total: 5,
        targetPath: 'C:\\Photos\\stale.jpg',
      },
    });

    await useAiStore.getState().cancelActiveSimilarityJob();
    expect(tauriCommands.cancelAiJob).toHaveBeenCalledWith('sim-stale');

    useAiStore.getState().applyJobUpdate({
      jobId: 'sim-stale',
      kind: 'findSimilar',
      status: 'completed',
      phase: 'Complete',
      completed: 5,
      total: 5,
      targetPath: 'C:\\Photos\\stale.jpg',
      results: [{ path: 'C:\\Photos\\stale.jpg', score: 1.0 }],
    });

    expect(useAiStore.getState().similarityMode.isActive).toBe(false);
    expect(useViewerStore.getState().viewMode).toBe('viewer');
  });
});
