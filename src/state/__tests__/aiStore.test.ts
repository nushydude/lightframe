import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_DUPLICATE_SIMILARITY_THRESHOLD,
  DEFAULT_MIN_SEMANTIC_SCORE,
  DEFAULT_MIN_SIMILARITY_SCORE,
  useAiStore,
} from '../aiStore';
import { useToastStore } from '../toastStore';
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
    findDuplicateClusters: vi.fn(),
    autoTagImages: vi.fn(),
    rankBestShots: vi.fn(),
    detectFaces: vi.fn(),
    searchImagesByText: vi.fn(),
    extractTextFromImage: vi.fn(),
    suggestSmartCrops: vi.fn(),
    removeImageBackground: vi.fn(),
  };
});

const MOCK_NOT_READY_STATUS: tauriCommands.AiStatus = {
  ready: false,
  semanticSearchReady: false,
  faceDetectionReady: false,
  cutoutReady: false,
  modelInstalled: false,
  textModelInstalled: false,
  tokenizerInstalled: false,
  faceModelInstalled: false,
  cutoutModelInstalled: false,
  runtimeInstalled: false,
  modelId: 'clip-vit-base-patch32-int8',
  modelName: 'CLIP ViT-B/32 Vision + Text (INT8 CPU)',
  modelSizeBytes: 0,
  runtimeSizeBytes: 0,
  expectedDownloadBytes: 184_000_000,
  embeddingCacheSizeBytes: 0,
  embeddingCacheEntries: 0,
  totalDiskUsageBytes: 0,
  executionProvider: 'CPU',
  platformSupported: true,
};

const MOCK_READY_STATUS: tauriCommands.AiStatus = {
  ...MOCK_NOT_READY_STATUS,
  ready: true,
  semanticSearchReady: true,
  faceDetectionReady: true,
  cutoutReady: true,
  modelInstalled: true,
  textModelInstalled: true,
  tokenizerInstalled: true,
  faceModelInstalled: true,
  cutoutModelInstalled: true,
  runtimeInstalled: true,
  modelSizeBytes: 155_800_000,
  runtimeSizeBytes: 28_500_000,
  totalDiskUsageBytes: 184_300_000,
};

function lastToast() {
  const { toasts } = useToastStore.getState();
  return toasts[toasts.length - 1];
}

describe('aiStore', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useAiStore.setState({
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
      similarityMode: {
        isActive: false,
        mode: 'similar',
        targetPath: null,
        query: null,
        results: [],
        minScore: DEFAULT_MIN_SIMILARITY_SCORE,
      },
      duplicateMode: {
        isActive: false,
        clusters: [],
        minSimilarity: DEFAULT_DUPLICATE_SIMILARITY_THRESHOLD,
      },
      autoTagMode: {
        isActive: false,
        results: [],
        selectedTag: null,
      },
      bestShotMode: {
        isActive: false,
        results: [],
        slice: 'all',
      },
      faceMode: {
        isActive: false,
        results: [],
        filter: 'all',
      },
      smartCropSuggestions: {
        imagePath: null,
        suggestions: [],
      },
    });
    useViewerStore.setState({ viewMode: 'viewer', sessionId: 'session-1' });
    useToastStore.setState({ toasts: [] });
  });

  it('prompts for on-demand download when model is not installed, then resumes findSimilar on completion', async () => {
    vi.mocked(tauriCommands.getAiStatus)
      .mockResolvedValueOnce(MOCK_NOT_READY_STATUS)
      .mockResolvedValueOnce(MOCK_READY_STATUS);
    vi.mocked(tauriCommands.downloadAiModel).mockResolvedValue({ jobId: 'dl-1' });
    vi.mocked(tauriCommands.findSimilarImages).mockResolvedValue({ jobId: 'sim-1' });

    await useAiStore.getState().requestFindSimilar('C:\\Photos\\a.jpg');
    expect(useAiStore.getState().downloadPromptRequest).toEqual({
      kind: 'findSimilar',
      targetPath: 'C:\\Photos\\a.jpg',
    });
    expect(tauriCommands.findSimilarImages).not.toHaveBeenCalled();

    await useAiStore.getState().confirmDownloadAndContinue();
    expect(tauriCommands.downloadAiModel).toHaveBeenCalledTimes(1);
    expect(useAiStore.getState().downloadPromptRequest).toBeNull();
    expect(useAiStore.getState().resumeRequestAfterDownload).toEqual({
      kind: 'findSimilar',
      targetPath: 'C:\\Photos\\a.jpg',
    });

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

  it('prompts for download when semantic search models are missing, then resumes semanticSearch on completion', async () => {
    vi.mocked(tauriCommands.getAiStatus)
      .mockResolvedValueOnce({
        ...MOCK_READY_STATUS,
        semanticSearchReady: false,
        textModelInstalled: false,
      })
      .mockResolvedValueOnce(MOCK_READY_STATUS);
    vi.mocked(tauriCommands.downloadAiModel).mockResolvedValue({ jobId: 'dl-sem-1' });
    vi.mocked(tauriCommands.searchImagesByText).mockResolvedValue({ jobId: 'sem-1' });

    await useAiStore.getState().requestSemanticSearch('  dog on beach  ');
    expect(useAiStore.getState().downloadPromptRequest).toEqual({
      kind: 'semanticSearch',
      query: 'dog on beach',
    });
    expect(tauriCommands.searchImagesByText).not.toHaveBeenCalled();

    await useAiStore.getState().confirmDownloadAndContinue();
    useAiStore.getState().applyJobUpdate({
      jobId: 'dl-sem-1',
      kind: 'downloadModel',
      status: 'completed',
      phase: 'Ready',
      completed: 100,
      total: 100,
    });

    await vi.waitFor(() => {
      expect(tauriCommands.searchImagesByText).toHaveBeenCalledWith('session-1', 'dog on beach');
    });
  });

  it('activates similarity mode with 0.50 default for findSimilar and 0.20 default for semanticSearch', () => {
    vi.mocked(tauriCommands.getAiStatus).mockResolvedValue(MOCK_READY_STATUS);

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

    let state = useAiStore.getState();
    expect(state.similarityMode.isActive).toBe(true);
    expect(state.similarityMode.mode).toBe('similar');
    expect(state.similarityMode.minScore).toBe(DEFAULT_MIN_SIMILARITY_SCORE);
    expect(useViewerStore.getState().viewMode).toBe('grid');

    useAiStore.getState().applyJobUpdate({
      jobId: 'sem-2',
      kind: 'semanticSearch',
      status: 'completed',
      phase: 'Complete',
      completed: 5,
      total: 5,
      query: 'red car at night',
      results: [
        { path: 'C:\\Photos\\car.jpg', score: 0.31 },
        { path: 'C:\\Photos\\tree.jpg', score: 0.14 },
      ],
    });

    state = useAiStore.getState();
    expect(state.similarityMode.isActive).toBe(true);
    expect(state.similarityMode.mode).toBe('semantic');
    expect(state.similarityMode.query).toBe('red car at night');
    expect(state.similarityMode.targetPath).toBeNull();
    expect(state.similarityMode.minScore).toBe(DEFAULT_MIN_SEMANTIC_SCORE);
  });

  it('cancels active semanticSearch job on folder switch and ignores stale completions', async () => {
    vi.mocked(tauriCommands.cancelAiJob).mockResolvedValue(true);
    useAiStore.setState({
      status: MOCK_READY_STATUS,
      activeJob: {
        jobId: 'sem-stale',
        kind: 'semanticSearch',
        status: 'running',
        phase: 'Searching folder',
        completed: 2,
        total: 10,
        query: 'portrait indoors',
      },
    });

    await useAiStore.getState().cancelActiveSimilarityJob();
    expect(tauriCommands.cancelAiJob).toHaveBeenCalledWith('sem-stale');

    useAiStore.getState().applyJobUpdate({
      jobId: 'sem-stale',
      kind: 'semanticSearch',
      status: 'completed',
      phase: 'Complete',
      completed: 10,
      total: 10,
      query: 'portrait indoors',
      results: [{ path: 'C:\\Photos\\p.jpg', score: 0.29 }],
    });

    expect(useAiStore.getState().similarityMode.isActive).toBe(false);
    expect(useViewerStore.getState().viewMode).toBe('viewer');
  });

  it('queues replacement semanticSearch until superseded job finishes', async () => {
    vi.mocked(tauriCommands.cancelAiJob).mockResolvedValue(true);
    vi.mocked(tauriCommands.searchImagesByText).mockResolvedValue({ jobId: 'sem-next' });

    useAiStore.setState({
      status: MOCK_READY_STATUS,
      activeJob: {
        jobId: 'sem-old',
        kind: 'semanticSearch',
        status: 'running',
        phase: 'Searching folder',
        completed: 1,
        total: 10,
        query: 'sunset',
      },
    });

    await useAiStore.getState().requestSemanticSearch('mountain lake');
    expect(tauriCommands.cancelAiJob).toHaveBeenCalledWith('sem-old');
    expect(tauriCommands.searchImagesByText).not.toHaveBeenCalled();
    expect(useAiStore.getState().pendingSearchRequest).toEqual({
      kind: 'semanticSearch',
      query: 'mountain lake',
    });

    useAiStore.getState().applyJobUpdate({
      jobId: 'sem-old',
      kind: 'semanticSearch',
      status: 'cancelled',
      phase: 'Cancelled',
      completed: 1,
      total: 10,
      query: 'sunset',
    });

    await vi.waitFor(() => {
      expect(tauriCommands.searchImagesByText).toHaveBeenCalledWith('session-1', 'mountain lake');
    });
    expect(useAiStore.getState().pendingSearchRequest).toBeNull();
  });

  it('clamps minScore to [0, 1]', () => {
    useAiStore.getState().setSimilarityMinScore(1.5);
    expect(useAiStore.getState().similarityMode.minScore).toBe(1);
    useAiStore.getState().setSimilarityMinScore(-0.2);
    expect(useAiStore.getState().similarityMode.minScore).toBe(0);
  });

  it('starts extractText without requiring CLIP models and surfaces completion/no-text/cancel/error toasts without changing similarityMode', async () => {
    vi.mocked(tauriCommands.extractTextFromImage).mockResolvedValue({ jobId: 'ocr-1' });

    await useAiStore.getState().requestExtractText('C:\\Photos\\receipt.png');
    expect(tauriCommands.extractTextFromImage).toHaveBeenCalledWith('C:\\Photos\\receipt.png');
    expect(useAiStore.getState().downloadPromptRequest).toBeNull();

    useAiStore.getState().applyJobUpdate({
      jobId: 'ocr-1',
      kind: 'extractText',
      status: 'completed',
      phase: 'Complete',
      completed: 1,
      total: 1,
      message: 'Copied 2 lines of text',
      extractedText: 'Total\n$12.34',
    });

    expect(useAiStore.getState().similarityMode.isActive).toBe(false);
    expect(lastToast()).toMatchObject({
      kind: 'info',
      message: 'Copied 2 lines of text',
    });

    useAiStore.getState().applyJobUpdate({
      jobId: 'ocr-2',
      kind: 'extractText',
      status: 'completed',
      phase: 'Complete',
      completed: 1,
      total: 1,
      extractedText: '',
    });
    expect(lastToast()).toMatchObject({
      kind: 'info',
      message: 'No text found in image.',
    });

    useAiStore.getState().applyJobUpdate({
      jobId: 'ocr-3',
      kind: 'extractText',
      status: 'cancelled',
      phase: 'Cancelled',
      completed: 0,
      total: 1,
    });
    expect(lastToast()).toMatchObject({
      kind: 'info',
      message: 'Text extraction cancelled.',
    });

    useAiStore.getState().applyJobUpdate({
      jobId: 'ocr-4',
      kind: 'extractText',
      status: 'failed',
      phase: 'Failed',
      completed: 0,
      total: 1,
      error: 'No OCR language pack installed.',
    });
    expect(lastToast()).toMatchObject({
      kind: 'error',
      message: 'No OCR language pack installed.',
    });
  });

  it('replaces an active search job with extractText and blocks extractText during model download', async () => {
    vi.mocked(tauriCommands.cancelAiJob).mockResolvedValue(true);
    vi.mocked(tauriCommands.extractTextFromImage).mockResolvedValue({ jobId: 'ocr-next' });

    useAiStore.setState({
      activeJob: {
        jobId: 'dl-active',
        kind: 'downloadModel',
        status: 'running',
        phase: 'Downloading',
        completed: 50,
        total: 100,
      },
    });
    await useAiStore.getState().requestExtractText('C:\\Photos\\doc.png');
    expect(tauriCommands.extractTextFromImage).not.toHaveBeenCalled();
    expect(lastToast()).toMatchObject({
      kind: 'info',
      message: 'Wait for model download to finish or cancel it first.',
    });

    useAiStore.setState({
      activeJob: {
        jobId: 'sim-active',
        kind: 'findSimilar',
        status: 'running',
        phase: 'Scanning',
        completed: 2,
        total: 10,
      },
    });
    await useAiStore.getState().requestExtractText('C:\\Photos\\doc.png');
    expect(tauriCommands.cancelAiJob).toHaveBeenCalledWith('sim-active');
    expect(tauriCommands.extractTextFromImage).not.toHaveBeenCalled();

    useAiStore.getState().applyJobUpdate({
      jobId: 'sim-active',
      kind: 'findSimilar',
      status: 'cancelled',
      phase: 'Cancelled',
      completed: 2,
      total: 10,
    });

    await vi.waitFor(() => {
      expect(tauriCommands.extractTextFromImage).toHaveBeenCalledWith('C:\\Photos\\doc.png');
    });
  });

  it('prompts for download when model is missing for findDuplicates, then resumes after download', async () => {
    vi.mocked(tauriCommands.getAiStatus)
      .mockResolvedValueOnce(MOCK_NOT_READY_STATUS)
      .mockResolvedValueOnce(MOCK_READY_STATUS);
    vi.mocked(tauriCommands.downloadAiModel).mockResolvedValue({ jobId: 'dl-dup-1' });
    vi.mocked(tauriCommands.findDuplicateClusters).mockResolvedValue({ jobId: 'dup-1' });

    await useAiStore.getState().requestFindDuplicates(0.91);
    expect(useAiStore.getState().downloadPromptRequest).toEqual({
      kind: 'findDuplicates',
      minSimilarity: 0.91,
    });
    expect(tauriCommands.findDuplicateClusters).not.toHaveBeenCalled();

    await useAiStore.getState().confirmDownloadAndContinue();
    useAiStore.getState().applyJobUpdate({
      jobId: 'dl-dup-1',
      kind: 'downloadModel',
      status: 'completed',
      phase: 'Ready',
      completed: 100,
      total: 100,
    });

    await vi.waitFor(() => {
      expect(tauriCommands.findDuplicateClusters).toHaveBeenCalledWith('session-1', 0.91);
    });
  });

  it('activates duplicateMode mutually exclusively with similarityMode and toasts when 0 clusters are found', () => {
    vi.mocked(tauriCommands.getAiStatus).mockResolvedValue(MOCK_READY_STATUS);

    useAiStore.setState({
      similarityMode: {
        isActive: true,
        mode: 'similar',
        targetPath: 'C:\\Photos\\a.jpg',
        query: null,
        results: [{ path: 'C:\\Photos\\a.jpg', score: 1 }],
        minScore: DEFAULT_MIN_SIMILARITY_SCORE,
      },
    });

    useAiStore.getState().applyJobUpdate({
      jobId: 'dup-2',
      kind: 'findDuplicates',
      status: 'completed',
      phase: 'Complete',
      completed: 4,
      total: 4,
      duplicateClusters: [
        {
          clusterId: 1,
          bestPath: 'C:\\Photos\\a.jpg',
          members: [
            { path: 'C:\\Photos\\a.jpg', sharpnessScore: 300, similarityToBest: 1, isBest: true },
            {
              path: 'C:\\Photos\\b.jpg',
              sharpnessScore: 150,
              similarityToBest: 0.95,
              isBest: false,
            },
          ],
        },
      ],
    });

    let state = useAiStore.getState();
    expect(state.duplicateMode.isActive).toBe(true);
    expect(state.duplicateMode.clusters).toHaveLength(1);
    expect(state.similarityMode.isActive).toBe(false);
    expect(useViewerStore.getState().viewMode).toBe('grid');

    // Empty clusters triggers info toast
    useAiStore.getState().applyJobUpdate({
      jobId: 'dup-3',
      kind: 'findDuplicates',
      status: 'completed',
      phase: 'Complete',
      completed: 4,
      total: 4,
      duplicateClusters: [],
    });
    expect(lastToast()).toMatchObject({
      kind: 'info',
      message: 'No near-duplicates found at this threshold.',
    });

    // Entering similarityMode clears duplicateMode
    useAiStore.getState().applyJobUpdate({
      jobId: 'sim-clear-dup',
      kind: 'findSimilar',
      status: 'completed',
      phase: 'Complete',
      completed: 4,
      total: 4,
      targetPath: 'C:\\Photos\\a.jpg',
      results: [{ path: 'C:\\Photos\\a.jpg', score: 1 }],
    });
    state = useAiStore.getState();
    expect(state.similarityMode.isActive).toBe(true);
    expect(state.duplicateMode.isActive).toBe(false);
  });

  it('cancels active findDuplicates job on folder switch and ignores stale completions', async () => {
    vi.mocked(tauriCommands.cancelAiJob).mockResolvedValue(true);
    useAiStore.setState({
      status: MOCK_READY_STATUS,
      activeJob: {
        jobId: 'dup-stale',
        kind: 'findDuplicates',
        status: 'running',
        phase: 'Indexing photos',
        completed: 2,
        total: 10,
      },
    });

    await useAiStore.getState().cancelActiveSimilarityJob();
    expect(tauriCommands.cancelAiJob).toHaveBeenCalledWith('dup-stale');

    useAiStore.getState().applyJobUpdate({
      jobId: 'dup-stale',
      kind: 'findDuplicates',
      status: 'completed',
      phase: 'Complete',
      completed: 10,
      total: 10,
      duplicateClusters: [
        {
          clusterId: 1,
          bestPath: 'C:\\Photos\\a.jpg',
          members: [
            { path: 'C:\\Photos\\a.jpg', sharpnessScore: 300, similarityToBest: 1, isBest: true },
            {
              path: 'C:\\Photos\\b.jpg',
              sharpnessScore: 150,
              similarityToBest: 0.95,
              isBest: false,
            },
          ],
        },
      ],
    });

    expect(useAiStore.getState().duplicateMode.isActive).toBe(false);
    expect(useViewerStore.getState().viewMode).toBe('viewer');
  });

  it('prompts for download when semantic search models are missing for autoTag, then resumes on completion', async () => {
    vi.mocked(tauriCommands.getAiStatus)
      .mockResolvedValueOnce({
        ...MOCK_READY_STATUS,
        semanticSearchReady: false,
        textModelInstalled: false,
      })
      .mockResolvedValueOnce(MOCK_READY_STATUS);
    vi.mocked(tauriCommands.downloadAiModel).mockResolvedValue({ jobId: 'dl-tag-1' });
    vi.mocked(tauriCommands.autoTagImages).mockResolvedValue({ jobId: 'tag-1' });

    await useAiStore.getState().requestAutoTag();
    expect(useAiStore.getState().downloadPromptRequest).toEqual({ kind: 'autoTag' });
    expect(tauriCommands.autoTagImages).not.toHaveBeenCalled();

    await useAiStore.getState().confirmDownloadAndContinue();
    useAiStore.getState().applyJobUpdate({
      jobId: 'dl-tag-1',
      kind: 'downloadModel',
      status: 'completed',
      phase: 'Ready',
      completed: 100,
      total: 100,
    });

    await vi.waitFor(() => {
      expect(tauriCommands.autoTagImages).toHaveBeenCalledWith('session-1');
    });
  });

  it('activates autoTagMode mutually exclusively with similarityMode and duplicateMode, supports selectAutoTag, and toasts when 0 tagged photos', () => {
    vi.mocked(tauriCommands.getAiStatus).mockResolvedValue(MOCK_READY_STATUS);

    useAiStore.setState({
      similarityMode: {
        isActive: true,
        mode: 'similar',
        targetPath: 'C:\\Photos\\a.jpg',
        query: null,
        results: [{ path: 'C:\\Photos\\a.jpg', score: 1 }],
        minScore: DEFAULT_MIN_SIMILARITY_SCORE,
      },
      duplicateMode: {
        isActive: true,
        clusters: [],
        minSimilarity: DEFAULT_DUPLICATE_SIMILARITY_THRESHOLD,
      },
    });

    useAiStore.getState().applyJobUpdate({
      jobId: 'tag-2',
      kind: 'autoTag',
      status: 'completed',
      phase: 'Complete',
      completed: 4,
      total: 4,
      autoTags: [
        {
          path: 'C:\\Photos\\a.jpg',
          tags: [{ label: 'Nature', score: 0.34 }],
        },
      ],
    });

    let state = useAiStore.getState();
    expect(state.autoTagMode.isActive).toBe(true);
    expect(state.autoTagMode.results).toHaveLength(1);
    expect(state.autoTagMode.selectedTag).toBeNull();
    expect(state.similarityMode.isActive).toBe(false);
    expect(state.duplicateMode.isActive).toBe(false);
    expect(useViewerStore.getState().viewMode).toBe('grid');

    useAiStore.getState().selectAutoTag('Nature');
    expect(useAiStore.getState().autoTagMode.selectedTag).toBe('Nature');

    // Empty autoTags triggers info toast
    useAiStore.getState().applyJobUpdate({
      jobId: 'tag-3',
      kind: 'autoTag',
      status: 'completed',
      phase: 'Complete',
      completed: 4,
      total: 4,
      autoTags: [],
    });
    expect(lastToast()).toMatchObject({
      kind: 'info',
      message: 'No matching categories found.',
    });

    // Entering duplicateMode clears autoTagMode
    useAiStore.getState().applyJobUpdate({
      jobId: 'dup-clear-tag',
      kind: 'findDuplicates',
      status: 'completed',
      phase: 'Complete',
      completed: 4,
      total: 4,
      duplicateClusters: [],
    });
    state = useAiStore.getState();
    expect(state.duplicateMode.isActive).toBe(true);
    expect(state.autoTagMode.isActive).toBe(false);
  });

  it('cancels active autoTag job on folder switch and ignores stale completions', async () => {
    vi.mocked(tauriCommands.cancelAiJob).mockResolvedValue(true);
    useAiStore.setState({
      status: MOCK_READY_STATUS,
      activeJob: {
        jobId: 'tag-stale',
        kind: 'autoTag',
        status: 'running',
        phase: 'Tagging photos',
        completed: 2,
        total: 10,
      },
    });

    await useAiStore.getState().cancelActiveSimilarityJob();
    expect(tauriCommands.cancelAiJob).toHaveBeenCalledWith('tag-stale');

    useAiStore.getState().applyJobUpdate({
      jobId: 'tag-stale',
      kind: 'autoTag',
      status: 'completed',
      phase: 'Complete',
      completed: 10,
      total: 10,
      autoTags: [
        {
          path: 'C:\\Photos\\a.jpg',
          tags: [{ label: 'Nature', score: 0.34 }],
        },
      ],
    });

    expect(useAiStore.getState().autoTagMode.isActive).toBe(false);
    expect(useViewerStore.getState().viewMode).toBe('viewer');
  });

  it('strips bulky payloads from terminal jobs stored in jobs[] while populating active modes and toasts', () => {
    vi.mocked(tauriCommands.getAiStatus).mockResolvedValue(MOCK_READY_STATUS);

    useAiStore.getState().applyJobUpdate({
      jobId: 'sim-compact',
      kind: 'findSimilar',
      status: 'completed',
      phase: 'Complete',
      completed: 2,
      total: 2,
      targetPath: 'C:\\Photos\\a.jpg',
      results: [{ path: 'C:\\Photos\\a.jpg', score: 1.0 }],
    });
    expect(useAiStore.getState().similarityMode.results).toHaveLength(1);
    expect(
      useAiStore.getState().jobs.find((job) => job.jobId === 'sim-compact')?.results
    ).toBeUndefined();

    useAiStore.getState().applyJobUpdate({
      jobId: 'dup-compact',
      kind: 'findDuplicates',
      status: 'completed',
      phase: 'Complete',
      completed: 2,
      total: 2,
      duplicateClusters: [
        {
          clusterId: 1,
          bestPath: 'C:\\Photos\\a.jpg',
          members: [
            { path: 'C:\\Photos\\a.jpg', sharpnessScore: 300, similarityToBest: 1, isBest: true },
          ],
        },
      ],
    });
    expect(useAiStore.getState().duplicateMode.clusters).toHaveLength(1);
    expect(
      useAiStore.getState().jobs.find((job) => job.jobId === 'dup-compact')?.duplicateClusters
    ).toBeUndefined();

    useAiStore.getState().applyJobUpdate({
      jobId: 'tag-compact',
      kind: 'autoTag',
      status: 'completed',
      phase: 'Complete',
      completed: 1,
      total: 1,
      autoTags: [{ path: 'C:\\Photos\\a.jpg', tags: [{ label: 'Nature', score: 0.4 }] }],
    });
    expect(useAiStore.getState().autoTagMode.results).toHaveLength(1);
    expect(
      useAiStore.getState().jobs.find((job) => job.jobId === 'tag-compact')?.autoTags
    ).toBeUndefined();

    useAiStore.getState().applyJobUpdate({
      jobId: 'ocr-compact',
      kind: 'extractText',
      status: 'completed',
      phase: 'Complete',
      completed: 1,
      total: 1,
      extractedText: 'Extracted receipt text',
    });
    expect(lastToast()?.message).toBe('Copied text to clipboard.');
    expect(
      useAiStore.getState().jobs.find((job) => job.jobId === 'ocr-compact')?.extractedText
    ).toBeUndefined();

    useAiStore.getState().applyJobUpdate({
      jobId: 'best-compact',
      kind: 'rankBestShots',
      status: 'completed',
      phase: 'Complete',
      completed: 2,
      total: 2,
      bestShotScores: [
        {
          path: 'C:\\Photos\\a.jpg',
          overallScore: 0.88,
          aestheticScore: 0.9,
          sharpnessScore: 0.84,
          rank: 1,
        },
      ],
    });
    expect(useAiStore.getState().bestShotMode.results).toHaveLength(1);
    expect(
      useAiStore.getState().jobs.find((job) => job.jobId === 'best-compact')?.bestShotScores
    ).toBeUndefined();
  });

  it('prompts for download when semantic search models are missing for rankBestShots, then resumes on completion', async () => {
    vi.mocked(tauriCommands.getAiStatus)
      .mockResolvedValueOnce({
        ...MOCK_READY_STATUS,
        semanticSearchReady: false,
        textModelInstalled: false,
      })
      .mockResolvedValueOnce(MOCK_READY_STATUS);
    vi.mocked(tauriCommands.downloadAiModel).mockResolvedValue({ jobId: 'dl-best-1' });
    vi.mocked(tauriCommands.rankBestShots).mockResolvedValue({ jobId: 'best-1' });

    await useAiStore.getState().requestRankBestShots();
    expect(useAiStore.getState().downloadPromptRequest).toEqual({ kind: 'rankBestShots' });
    expect(tauriCommands.rankBestShots).not.toHaveBeenCalled();

    await useAiStore.getState().confirmDownloadAndContinue();
    useAiStore.getState().applyJobUpdate({
      jobId: 'dl-best-1',
      kind: 'downloadModel',
      status: 'completed',
      phase: 'Ready',
      completed: 100,
      total: 100,
    });

    await vi.waitFor(() => {
      expect(tauriCommands.rankBestShots).toHaveBeenCalledWith('session-1');
    });
  });

  it('activates bestShotMode mutually exclusively with other AI modes, supports setBestShotSlice, and toasts on empty ranking', () => {
    vi.mocked(tauriCommands.getAiStatus).mockResolvedValue(MOCK_READY_STATUS);

    useAiStore.setState({
      similarityMode: {
        isActive: true,
        mode: 'similar',
        targetPath: 'C:\\Photos\\a.jpg',
        query: null,
        results: [{ path: 'C:\\Photos\\a.jpg', score: 1 }],
        minScore: DEFAULT_MIN_SIMILARITY_SCORE,
      },
      duplicateMode: {
        isActive: true,
        clusters: [],
        minSimilarity: DEFAULT_DUPLICATE_SIMILARITY_THRESHOLD,
      },
      autoTagMode: {
        isActive: true,
        results: [],
        selectedTag: null,
      },
    });

    useAiStore.getState().applyJobUpdate({
      jobId: 'best-2',
      kind: 'rankBestShots',
      status: 'completed',
      phase: 'Complete',
      completed: 3,
      total: 3,
      bestShotScores: [
        {
          path: 'C:\\Photos\\a.jpg',
          overallScore: 0.91,
          aestheticScore: 0.9,
          sharpnessScore: 0.93,
          rank: 1,
        },
        {
          path: 'C:\\Photos\\b.jpg',
          overallScore: 0.62,
          aestheticScore: 0.6,
          sharpnessScore: 0.67,
          rank: 2,
        },
      ],
    });

    let state = useAiStore.getState();
    expect(state.bestShotMode.isActive).toBe(true);
    expect(state.bestShotMode.results).toHaveLength(2);
    expect(state.bestShotMode.slice).toBe('all');
    expect(state.similarityMode.isActive).toBe(false);
    expect(state.duplicateMode.isActive).toBe(false);
    expect(state.autoTagMode.isActive).toBe(false);
    expect(useViewerStore.getState().viewMode).toBe('grid');

    useAiStore.getState().setBestShotSlice('top25');
    expect(useAiStore.getState().bestShotMode.slice).toBe('top25');

    // Empty results triggers info toast
    useAiStore.getState().applyJobUpdate({
      jobId: 'best-3',
      kind: 'rankBestShots',
      status: 'completed',
      phase: 'Complete',
      completed: 0,
      total: 1,
      bestShotScores: [],
    });
    expect(lastToast()).toMatchObject({
      kind: 'info',
      message: 'No readable photos to rank.',
    });

    // Entering autoTagMode clears bestShotMode
    useAiStore.getState().applyJobUpdate({
      jobId: 'tag-clear-best',
      kind: 'autoTag',
      status: 'completed',
      phase: 'Complete',
      completed: 2,
      total: 2,
      autoTags: [{ path: 'C:\\Photos\\a.jpg', tags: [{ label: 'Nature', score: 0.4 }] }],
    });
    state = useAiStore.getState();
    expect(state.autoTagMode.isActive).toBe(true);
    expect(state.bestShotMode.isActive).toBe(false);
  });

  it('cancels active rankBestShots job on folder switch and ignores stale completions', async () => {
    vi.mocked(tauriCommands.cancelAiJob).mockResolvedValue(true);
    useAiStore.setState({
      status: MOCK_READY_STATUS,
      activeJob: {
        jobId: 'best-stale',
        kind: 'rankBestShots',
        status: 'running',
        phase: 'Scoring photos',
        completed: 2,
        total: 10,
      },
    });

    await useAiStore.getState().cancelActiveSimilarityJob();
    expect(tauriCommands.cancelAiJob).toHaveBeenCalledWith('best-stale');

    useAiStore.getState().applyJobUpdate({
      jobId: 'best-stale',
      kind: 'rankBestShots',
      status: 'completed',
      phase: 'Complete',
      completed: 10,
      total: 10,
      bestShotScores: [
        {
          path: 'C:\\Photos\\a.jpg',
          overallScore: 0.9,
          aestheticScore: 0.9,
          sharpnessScore: 0.9,
          rank: 1,
        },
      ],
    });

    expect(useAiStore.getState().bestShotMode.isActive).toBe(false);
    expect(useViewerStore.getState().viewMode).toBe('viewer');
  });

  it('prompts for download when face model is missing for detectFaces, then resumes on completion', async () => {
    vi.mocked(tauriCommands.getAiStatus)
      .mockResolvedValueOnce({
        ...MOCK_READY_STATUS,
        faceDetectionReady: false,
        faceModelInstalled: false,
      })
      .mockResolvedValueOnce(MOCK_READY_STATUS);
    vi.mocked(tauriCommands.downloadAiModel).mockResolvedValue({ jobId: 'dl-face-1' });
    vi.mocked(tauriCommands.detectFaces).mockResolvedValue({ jobId: 'face-1' });

    await useAiStore.getState().requestDetectFaces();
    expect(useAiStore.getState().downloadPromptRequest).toEqual({ kind: 'detectFaces' });
    expect(tauriCommands.detectFaces).not.toHaveBeenCalled();

    await useAiStore.getState().confirmDownloadAndContinue();
    useAiStore.getState().applyJobUpdate({
      jobId: 'dl-face-1',
      kind: 'downloadModel',
      status: 'completed',
      phase: 'Ready',
      completed: 100,
      total: 100,
    });

    await vi.waitFor(() => {
      expect(tauriCommands.detectFaces).toHaveBeenCalledWith('session-1');
    });
  });

  it('activates faceMode mutually exclusively, strips faceAnalyses in job history, and toasts when no faces found', () => {
    vi.mocked(tauriCommands.getAiStatus).mockResolvedValue(MOCK_READY_STATUS);

    useAiStore.setState({
      bestShotMode: {
        isActive: true,
        results: [],
        slice: 'top25',
      },
    });

    useAiStore.getState().applyJobUpdate({
      jobId: 'face-2',
      kind: 'detectFaces',
      status: 'completed',
      phase: 'Complete',
      completed: 2,
      total: 2,
      faceAnalyses: [
        {
          path: 'C:\\Photos\\a.jpg',
          faceCount: 1,
          faces: [
            { x: 0.2, y: 0.2, width: 0.3, height: 0.3, confidence: 0.92, sharpnessScore: 140 },
          ],
          bestFaceSharpness: 140,
          overallSharpness: 120,
        },
      ],
    });

    const state = useAiStore.getState();
    expect(state.faceMode.isActive).toBe(true);
    expect(state.faceMode.results).toHaveLength(1);
    expect(state.faceMode.filter).toBe('all');
    expect(state.bestShotMode.isActive).toBe(false);
    expect(useViewerStore.getState().viewMode).toBe('grid');
    expect(state.jobs.find((job) => job.jobId === 'face-2')?.faceAnalyses).toBeUndefined();

    useAiStore.getState().setFaceFilter('sharpFaces');
    expect(useAiStore.getState().faceMode.filter).toBe('sharpFaces');

    useAiStore.getState().applyJobUpdate({
      jobId: 'face-3',
      kind: 'detectFaces',
      status: 'completed',
      phase: 'Complete',
      completed: 1,
      total: 1,
      faceAnalyses: [
        {
          path: 'C:\\Photos\\landscape.jpg',
          faceCount: 0,
          faces: [],
          bestFaceSharpness: 0,
          overallSharpness: 95,
        },
      ],
    });
    expect(lastToast()).toMatchObject({
      kind: 'info',
      message: 'No faces detected in this folder.',
    });

    useAiStore.getState().exitFaceMode();
    expect(useAiStore.getState().faceMode.isActive).toBe(false);
  });

  it('cancels active detectFaces job on folder switch and ignores stale completions', async () => {
    vi.mocked(tauriCommands.cancelAiJob).mockResolvedValue(true);
    useAiStore.setState({
      status: MOCK_READY_STATUS,
      activeJob: {
        jobId: 'face-stale',
        kind: 'detectFaces',
        status: 'running',
        phase: 'Detecting faces',
        completed: 1,
        total: 5,
      },
    });

    await useAiStore.getState().cancelActiveSimilarityJob();
    expect(tauriCommands.cancelAiJob).toHaveBeenCalledWith('face-stale');

    useAiStore.getState().applyJobUpdate({
      jobId: 'face-stale',
      kind: 'detectFaces',
      status: 'completed',
      phase: 'Complete',
      completed: 5,
      total: 5,
      faceAnalyses: [
        {
          path: 'C:\\Photos\\a.jpg',
          faceCount: 1,
          faces: [],
          bestFaceSharpness: 150,
          overallSharpness: 120,
        },
      ],
    });

    expect(useAiStore.getState().faceMode.isActive).toBe(false);
    expect(useViewerStore.getState().viewMode).toBe('viewer');
  });

  it('starts suggestSmartCrops without requiring model download, stores suggestions, compacts job history, and clears cleanly', async () => {
    vi.mocked(tauriCommands.suggestSmartCrops).mockResolvedValue({ jobId: 'crop-1' });

    await useAiStore.getState().requestSmartCrops('C:\\Photos\\portrait.jpg');
    expect(tauriCommands.suggestSmartCrops).toHaveBeenCalledWith('C:\\Photos\\portrait.jpg');
    expect(useAiStore.getState().downloadPromptRequest).toBeNull();

    useAiStore.getState().applyJobUpdate({
      jobId: 'crop-1',
      kind: 'suggestSmartCrops',
      status: 'completed',
      phase: 'Complete',
      completed: 1,
      total: 1,
      targetPath: 'C:\\Photos\\portrait.jpg',
      message: 'Smart crop ready (face-aware)',
      smartCropSuggestions: [
        {
          preset: '1:1',
          label: '1:1',
          x: 0.1,
          y: 0.05,
          width: 0.625,
          height: 1.0,
          strategy: 'face',
        },
        {
          preset: 'free',
          label: 'Subject',
          x: 0.08,
          y: 0.06,
          width: 0.85,
          height: 0.85,
          strategy: 'face',
        },
      ],
    });

    const state = useAiStore.getState();
    expect(state.smartCropSuggestions.imagePath).toBe('C:\\Photos\\portrait.jpg');
    expect(state.smartCropSuggestions.suggestions).toHaveLength(2);
    expect(state.jobs.find((job) => job.jobId === 'crop-1')?.smartCropSuggestions).toBeUndefined();

    useAiStore.getState().clearSmartCropSuggestions();
    expect(useAiStore.getState().smartCropSuggestions).toEqual({
      imagePath: null,
      suggestions: [],
    });
  });

  it('surfaces error toast when suggestSmartCrops fails and blocks during active model download', async () => {
    useAiStore.setState({
      activeJob: {
        jobId: 'dl-active',
        kind: 'downloadModel',
        status: 'running',
        phase: 'Downloading',
        completed: 25,
        total: 100,
      },
    });
    await useAiStore.getState().requestSmartCrops('C:\\Photos\\a.jpg');
    expect(tauriCommands.suggestSmartCrops).not.toHaveBeenCalled();
    expect(lastToast()).toMatchObject({
      kind: 'info',
      message: 'Wait for model download to finish or cancel it first.',
    });

    useAiStore.setState({ activeJob: null });
    useAiStore.getState().applyJobUpdate({
      jobId: 'crop-fail',
      kind: 'suggestSmartCrops',
      status: 'failed',
      phase: 'Failed',
      completed: 0,
      total: 1,
      error: 'Unsupported image',
    });
    expect(lastToast()).toMatchObject({
      kind: 'error',
      message: 'Smart crop failed: Unsupported image',
    });
  });

  it('prompts for download when cutout model is missing, then resumes removeBackground on completion', async () => {
    vi.mocked(tauriCommands.getAiStatus)
      .mockResolvedValueOnce({
        ...MOCK_READY_STATUS,
        cutoutReady: false,
        cutoutModelInstalled: false,
      })
      .mockResolvedValueOnce(MOCK_READY_STATUS);
    vi.mocked(tauriCommands.downloadAiModel).mockResolvedValue({ jobId: 'dl-cutout-1' });
    vi.mocked(tauriCommands.removeImageBackground).mockResolvedValue({ jobId: 'cutout-1' });

    await useAiStore.getState().requestRemoveBackground('C:\\Photos\\portrait.jpg');
    expect(useAiStore.getState().downloadPromptRequest).toEqual({
      kind: 'removeBackground',
      targetPath: 'C:\\Photos\\portrait.jpg',
    });
    expect(tauriCommands.removeImageBackground).not.toHaveBeenCalled();

    await useAiStore.getState().confirmDownloadAndContinue();
    useAiStore.getState().applyJobUpdate({
      jobId: 'dl-cutout-1',
      kind: 'downloadModel',
      status: 'completed',
      phase: 'Ready',
      completed: 100,
      total: 100,
    });

    await vi.waitFor(() => {
      expect(tauriCommands.removeImageBackground).toHaveBeenCalledWith('C:\\Photos\\portrait.jpg');
    });
  });

  it('strips cutoutPath from terminal job history and shows success, cancel, and error toasts', () => {
    useAiStore.getState().applyJobUpdate({
      jobId: 'cutout-ok',
      kind: 'removeBackground',
      status: 'completed',
      phase: 'Complete',
      completed: 4,
      total: 4,
      targetPath: 'C:\\Photos\\portrait.jpg',
      cutoutPath: 'C:\\Photos\\portrait_cutout.png',
    });

    expect(
      useAiStore.getState().jobs.find((job) => job.jobId === 'cutout-ok')?.cutoutPath
    ).toBeUndefined();
    expect(lastToast()).toMatchObject({
      kind: 'info',
      message: 'Saved cutout as portrait_cutout.png',
    });

    useAiStore.getState().applyJobUpdate({
      jobId: 'cutout-cancel',
      kind: 'removeBackground',
      status: 'cancelled',
      phase: 'Cancelled',
      completed: 1,
      total: 4,
    });
    expect(lastToast()).toMatchObject({
      kind: 'info',
      message: 'Subject cutout cancelled.',
    });

    useAiStore.getState().applyJobUpdate({
      jobId: 'cutout-fail',
      kind: 'removeBackground',
      status: 'failed',
      phase: 'Failed',
      completed: 1,
      total: 4,
      error: 'Corrupt image',
    });
    expect(lastToast()).toMatchObject({
      kind: 'error',
      message: 'Subject cutout failed: Corrupt image',
    });
  });

  it('refreshes AI status from backend even when deleteAiModel fails on locked runtime DLL (BL-025)', async () => {
    vi.mocked(tauriCommands.deleteAiModel).mockRejectedValueOnce(
      new Error('Access is denied: onnxruntime.dll')
    );
    vi.mocked(tauriCommands.getAiStatus).mockResolvedValueOnce({
      ...MOCK_NOT_READY_STATUS,
      runtimeInstalled: true,
      runtimeSizeBytes: 28_500_000,
      totalDiskUsageBytes: 28_500_000,
    });

    useAiStore.setState({
      status: MOCK_READY_STATUS,
      similarityMode: {
        isActive: true,
        mode: 'similar',
        targetPath: 'C:\\Photos\\a.jpg',
        query: null,
        results: [{ path: 'C:\\Photos\\a.jpg', score: 1 }],
        minScore: DEFAULT_MIN_SIMILARITY_SCORE,
      },
    });

    await useAiStore.getState().removeModel();

    expect(tauriCommands.getAiStatus).toHaveBeenCalledTimes(1);
    expect(useAiStore.getState().status?.ready).toBe(false);
    expect(useAiStore.getState().status?.modelInstalled).toBe(false);
    expect(useAiStore.getState().status?.runtimeInstalled).toBe(true);
    expect(useAiStore.getState().similarityMode.isActive).toBe(false);
    expect(lastToast()).toMatchObject({
      kind: 'error',
      message: 'Could not remove AI model: Access is denied: onnxruntime.dll',
    });
  });

  it('ignores session-scoped snapshots for inactive sessions while accepting global downloadModel updates (BL-027)', async () => {
    useViewerStore.setState({ sessionId: 'session-2', folderPath: 'C:\\Photos\\Two' });

    useAiStore.getState().applyJobUpdate({
      jobId: 'sem-old-session',
      kind: 'semanticSearch',
      status: 'completed',
      phase: 'Complete',
      completed: 3,
      total: 3,
      sessionId: 'session-1',
      revision: 4,
      query: 'cat',
      results: [{ path: 'C:\\Photos\\One\\cat.jpg', score: 0.9 }],
    });

    expect(useAiStore.getState().jobs).toHaveLength(0);
    expect(useAiStore.getState().similarityMode.isActive).toBe(false);

    useAiStore.getState().applyJobUpdate({
      jobId: 'dl-global',
      kind: 'downloadModel',
      status: 'running',
      phase: 'Downloading',
      completed: 40,
      total: 100,
      sessionId: null,
      revision: 2,
    });

    expect(useAiStore.getState().activeJob?.jobId).toBe('dl-global');

    vi.mocked(tauriCommands.getAiJobs).mockResolvedValueOnce([
      {
        jobId: 'face-old-session',
        kind: 'detectFaces',
        status: 'running',
        phase: 'Detecting faces',
        completed: 1,
        total: 5,
        sessionId: 'session-1',
        revision: 1,
      },
    ]);
    await useAiStore.getState().hydrateJobs();
    expect(useAiStore.getState().jobs.some((job) => job.jobId === 'face-old-session')).toBe(false);
  });

  it('tracks returned jobId before first event arrives and cancels it on folder switch (BL-027)', async () => {
    vi.mocked(tauriCommands.removeImageBackground).mockResolvedValueOnce({ jobId: 'cutout-early' });
    vi.mocked(tauriCommands.cancelAiJob).mockResolvedValueOnce(true);

    useAiStore.setState({ status: MOCK_READY_STATUS });
    await useAiStore.getState().requestRemoveBackground('C:\\Photos\\portrait.jpg');

    expect(useAiStore.getState().trackedActiveJobs).toEqual([
      { jobId: 'cutout-early', kind: 'removeBackground', sessionId: 'session-1' },
    ]);

    await useAiStore.getState().clearForFolderChange();
    expect(tauriCommands.cancelAiJob).toHaveBeenCalledWith('cutout-early');
    expect(useAiStore.getState().supersededJobIds).toContain('cutout-early');
  });

  it('cancels all non-search folder-scoped jobs on folder change while keeping downloadModel running (BL-027)', async () => {
    vi.mocked(tauriCommands.cancelAiJob).mockResolvedValue(true);

    useAiStore.setState({
      jobs: [
        {
          jobId: 'dl-keep',
          kind: 'downloadModel',
          status: 'running',
          phase: 'Downloading',
          completed: 30,
          total: 100,
          sessionId: null,
        },
        {
          jobId: 'ocr-cancel',
          kind: 'extractText',
          status: 'running',
          phase: 'Extracting text',
          completed: 0,
          total: 1,
          sessionId: 'session-1',
        },
        {
          jobId: 'crop-cancel',
          kind: 'suggestSmartCrops',
          status: 'queued',
          phase: 'Queued',
          completed: 0,
          total: 1,
          sessionId: 'session-1',
        },
      ],
      activeJob: {
        jobId: 'ocr-cancel',
        kind: 'extractText',
        status: 'running',
        phase: 'Extracting text',
        completed: 0,
        total: 1,
        sessionId: 'session-1',
      },
    });

    await useAiStore.getState().clearForFolderChange();

    expect(tauriCommands.cancelAiJob).toHaveBeenCalledWith('ocr-cancel');
    expect(tauriCommands.cancelAiJob).toHaveBeenCalledWith('crop-cancel');
    expect(tauriCommands.cancelAiJob).not.toHaveBeenCalledWith('dl-keep');
    expect(useAiStore.getState().activeJob?.jobId).toBe('dl-keep');
  });

  it('does not resume stale resumeRequestAfterDownload after folder/session switch (BL-027)', async () => {
    vi.mocked(tauriCommands.getAiStatus)
      .mockResolvedValueOnce(MOCK_NOT_READY_STATUS)
      .mockResolvedValueOnce(MOCK_READY_STATUS);
    vi.mocked(tauriCommands.downloadAiModel).mockResolvedValueOnce({ jobId: 'dl-stale-resume' });

    useViewerStore.setState({ sessionId: 'session-1', folderPath: 'C:\\Photos\\FolderA' });
    await useAiStore.getState().requestFindSimilar('C:\\Photos\\FolderA\\a.jpg');
    await useAiStore.getState().confirmDownloadAndContinue();

    // Switch folder while download is in progress
    useViewerStore.setState({ sessionId: 'session-2', folderPath: 'C:\\Photos\\FolderB' });

    useAiStore.getState().applyJobUpdate({
      jobId: 'dl-stale-resume',
      kind: 'downloadModel',
      status: 'completed',
      phase: 'Ready',
      completed: 100,
      total: 100,
    });

    await vi.waitFor(() => {
      expect(tauriCommands.getAiStatus).toHaveBeenCalledTimes(2);
    });
    expect(tauriCommands.findSimilarImages).not.toHaveBeenCalled();
  });

  it('hydrates and clears stale active job when cancelAiJob returns false (BL-027)', async () => {
    vi.mocked(tauriCommands.cancelAiJob).mockResolvedValueOnce(false);
    vi.mocked(tauriCommands.getAiJobs).mockResolvedValueOnce([]);

    useAiStore.setState({
      jobs: [
        {
          jobId: 'ghost-job',
          kind: 'autoTag',
          status: 'running',
          phase: 'Tagging',
          completed: 1,
          total: 5,
          sessionId: 'session-1',
        },
      ],
      activeJob: {
        jobId: 'ghost-job',
        kind: 'autoTag',
        status: 'running',
        phase: 'Tagging',
        completed: 1,
        total: 5,
        sessionId: 'session-1',
      },
    });

    await useAiStore.getState().cancelJob('ghost-job');

    expect(tauriCommands.getAiJobs).toHaveBeenCalledTimes(1);
    expect(useAiStore.getState().activeJob).toBeNull();
  });

  it('prevents slower hydrateJobs response from overwriting newer live ai-job-update snapshots (BL-027)', async () => {
    let resolveHydrate!: (jobs: tauriCommands.AiJobSnapshot[]) => void;
    vi.mocked(tauriCommands.getAiJobs).mockReturnValueOnce(
      new Promise<tauriCommands.AiJobSnapshot[]>((resolve) => {
        resolveHydrate = resolve;
      })
    );

    const hydratePromise = useAiStore.getState().hydrateJobs();

    // Live update arrives with newer revision & terminal state before getAiJobs resolves
    useAiStore.getState().applyJobUpdate({
      jobId: 'race-job',
      kind: 'extractText',
      status: 'completed',
      phase: 'Complete',
      completed: 1,
      total: 1,
      sessionId: 'session-1',
      revision: 5,
      extractedText: 'Hello',
    });

    resolveHydrate([
      {
        jobId: 'race-job',
        kind: 'extractText',
        status: 'running',
        phase: 'Extracting',
        completed: 0,
        total: 1,
        sessionId: 'session-1',
        revision: 2,
      },
    ]);
    await hydratePromise;

    expect(useAiStore.getState().activeJob).toBeNull();
    expect(useAiStore.getState().jobs.find((job) => job.jobId === 'race-job')?.status).toBe(
      'completed'
    );
  });

  it('resets folder state synchronously in clearForFolderChange before cancelAiJob resolves so new session work is not wiped', async () => {
    let resolveCancel!: (value: boolean) => void;
    vi.mocked(tauriCommands.cancelAiJob).mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        resolveCancel = resolve;
      })
    );

    useAiStore.setState({
      status: MOCK_READY_STATUS,
      similarityMode: {
        isActive: true,
        mode: 'similar',
        targetPath: 'C:\\Photos\\One\\a.jpg',
        query: null,
        results: [{ path: 'C:\\Photos\\One\\a.jpg', score: 1 }],
        minScore: DEFAULT_MIN_SIMILARITY_SCORE,
      },
      jobs: [
        {
          jobId: 'sim-session-1',
          kind: 'findSimilar',
          status: 'running',
          phase: 'Scanning',
          completed: 1,
          total: 5,
          sessionId: 'session-1',
        },
      ],
      activeJob: {
        jobId: 'sim-session-1',
        kind: 'findSimilar',
        status: 'running',
        phase: 'Scanning',
        completed: 1,
        total: 5,
        sessionId: 'session-1',
      },
    });

    // Switch to session-2 and trigger folder change cleanup while cancelAiJob is still pending
    useViewerStore.setState({ sessionId: 'session-2', folderPath: 'C:\\Photos\\Two' });
    const clearPromise = useAiStore.getState().clearForFolderChange();

    // Session-1 modes and jobs must already be cleared synchronously
    expect(useAiStore.getState().similarityMode.isActive).toBe(false);
    expect(useAiStore.getState().activeJob).toBeNull();

    // Start new session-2 work and open a download prompt before cancelAiJob resolves
    useAiStore.setState({
      downloadPromptRequest: { kind: 'semanticSearch', query: 'beach' },
    });
    useAiStore.getState().applyJobUpdate({
      jobId: 'ocr-session-2',
      kind: 'extractText',
      status: 'running',
      phase: 'Extracting',
      completed: 0,
      total: 1,
      sessionId: 'session-2',
      revision: 1,
    });

    resolveCancel(true);
    await clearPromise;

    expect(useAiStore.getState().activeJob?.jobId).toBe('ocr-session-2');
    expect(useAiStore.getState().downloadPromptRequest).toEqual({
      kind: 'semanticSearch',
      query: 'beach',
    });
  });

  it('preserves live running job at front and newest-first order when hydrateJobs resolves with 20 older completed jobs', async () => {
    let resolveHydrate!: (jobs: tauriCommands.AiJobSnapshot[]) => void;
    vi.mocked(tauriCommands.getAiJobs).mockReturnValueOnce(
      new Promise<tauriCommands.AiJobSnapshot[]>((resolve) => {
        resolveHydrate = resolve;
      })
    );

    const hydratePromise = useAiStore.getState().hydrateJobs();

    // Live running job (#21) arrives before getAiJobs resolves
    useAiStore.getState().applyJobUpdate({
      jobId: 'live-job-21',
      kind: 'semanticSearch',
      status: 'running',
      phase: 'Searching',
      completed: 1,
      total: 10,
      sessionId: 'session-1',
      revision: 1,
    });

    // Backend returns 20 older completed jobs newest-first (job-20 down to job-1)
    const remoteHistory: tauriCommands.AiJobSnapshot[] = Array.from({ length: 20 }, (_, i) => ({
      jobId: `completed-${20 - i}`,
      kind: 'extractText',
      status: 'completed',
      phase: 'Complete',
      completed: 1,
      total: 1,
      sessionId: 'session-1',
      revision: 2,
    }));

    resolveHydrate(remoteHistory);
    await hydratePromise;

    const state = useAiStore.getState();
    expect(state.jobs).toHaveLength(20);
    expect(state.jobs[0].jobId).toBe('live-job-21');
    expect(state.activeJob?.jobId).toBe('live-job-21');
    // Remaining 19 entries preserve newest-first order (completed-20 down to completed-2)
    expect(state.jobs[1].jobId).toBe('completed-20');
    expect(state.jobs[19].jobId).toBe('completed-2');
  });

  it('does not call getAiStatus after routine AI job completions, while preserving status refresh on download/delete/clear (BL-029)', async () => {
    useAiStore.setState({ status: MOCK_READY_STATUS });

    useAiStore.getState().applyJobUpdate({
      jobId: 'sim-no-refresh',
      kind: 'findSimilar',
      status: 'completed',
      phase: 'Complete',
      completed: 2,
      total: 2,
      targetPath: 'C:\\Photos\\a.jpg',
      results: [{ path: 'C:\\Photos\\a.jpg', score: 1 }],
    });
    useAiStore.getState().applyJobUpdate({
      jobId: 'sem-no-refresh',
      kind: 'semanticSearch',
      status: 'completed',
      phase: 'Complete',
      completed: 2,
      total: 2,
      query: 'sunset',
      results: [{ path: 'C:\\Photos\\a.jpg', score: 0.42 }],
    });
    useAiStore.getState().applyJobUpdate({
      jobId: 'dup-no-refresh',
      kind: 'findDuplicates',
      status: 'completed',
      phase: 'Complete',
      completed: 2,
      total: 2,
      duplicateClusters: [],
    });
    useAiStore.getState().applyJobUpdate({
      jobId: 'tag-no-refresh',
      kind: 'autoTag',
      status: 'completed',
      phase: 'Complete',
      completed: 2,
      total: 2,
      autoTags: [{ path: 'C:\\Photos\\a.jpg', tags: [{ label: 'Nature', score: 0.4 }] }],
    });
    useAiStore.getState().applyJobUpdate({
      jobId: 'best-no-refresh',
      kind: 'rankBestShots',
      status: 'completed',
      phase: 'Complete',
      completed: 2,
      total: 2,
      bestShotScores: [
        {
          path: 'C:\\Photos\\a.jpg',
          overallScore: 0.85,
          aestheticScore: 0.8,
          sharpnessScore: 0.9,
          rank: 1,
        },
      ],
    });
    useAiStore.getState().applyJobUpdate({
      jobId: 'face-no-refresh',
      kind: 'detectFaces',
      status: 'completed',
      phase: 'Complete',
      completed: 2,
      total: 2,
      faceAnalyses: [
        {
          path: 'C:\\Photos\\a.jpg',
          faceCount: 1,
          faces: [],
          bestFaceSharpness: 120,
          overallSharpness: 100,
        },
      ],
    });
    useAiStore.getState().applyJobUpdate({
      jobId: 'ocr-no-refresh',
      kind: 'extractText',
      status: 'completed',
      phase: 'Complete',
      completed: 1,
      total: 1,
      extractedText: 'Hello',
    });
    useAiStore.getState().applyJobUpdate({
      jobId: 'crop-no-refresh',
      kind: 'suggestSmartCrops',
      status: 'completed',
      phase: 'Complete',
      completed: 1,
      total: 1,
      targetPath: 'C:\\Photos\\a.jpg',
      smartCropSuggestions: [],
    });
    useAiStore.getState().applyJobUpdate({
      jobId: 'cutout-no-refresh',
      kind: 'removeBackground',
      status: 'completed',
      phase: 'Complete',
      completed: 1,
      total: 1,
      cutoutPath: 'C:\\Photos\\a_cutout.png',
    });

    expect(tauriCommands.getAiStatus).not.toHaveBeenCalled();

    // Model download terminal events still refresh status
    vi.mocked(tauriCommands.getAiStatus).mockResolvedValue(MOCK_READY_STATUS);
    useAiStore.getState().applyJobUpdate({
      jobId: 'dl-refresh',
      kind: 'downloadModel',
      status: 'completed',
      phase: 'Ready',
      completed: 100,
      total: 100,
    });
    await vi.waitFor(() => {
      expect(tauriCommands.getAiStatus).toHaveBeenCalledTimes(1);
    });

    // Clear cache and delete update status directly from backend command response
    const clearedStatus: tauriCommands.AiStatus = {
      ...MOCK_READY_STATUS,
      embeddingCacheEntries: 0,
      embeddingCacheSizeBytes: 0,
    };
    vi.mocked(tauriCommands.clearAiEmbeddingCache).mockResolvedValueOnce(clearedStatus);
    await useAiStore.getState().clearEmbeddingCache();
    expect(useAiStore.getState().status).toEqual(clearedStatus);

    vi.mocked(tauriCommands.deleteAiModel).mockResolvedValueOnce(MOCK_NOT_READY_STATUS);
    await useAiStore.getState().removeModel();
    expect(useAiStore.getState().status).toEqual(MOCK_NOT_READY_STATUS);
  });

  it('commits duplicateMode.minSimilarity only when findDuplicates completes and preserves committed threshold on cancel or failure (BL-030)', async () => {
    useAiStore.setState({
      status: MOCK_READY_STATUS,
      duplicateMode: {
        isActive: true,
        clusters: [],
        minSimilarity: 0.88,
      },
    });

    // Cancelled rescan must not overwrite committed threshold
    vi.mocked(tauriCommands.findDuplicateClusters).mockResolvedValueOnce({ jobId: 'dup-cancel' });
    await useAiStore.getState().requestFindDuplicates(0.94);
    expect(useAiStore.getState().duplicateMode.minSimilarity).toBe(0.88);
    expect(useAiStore.getState().pendingDuplicateThreshold).toBe(0.94);

    useAiStore.getState().applyJobUpdate({
      jobId: 'dup-cancel',
      kind: 'findDuplicates',
      status: 'cancelled',
      phase: 'Cancelled',
      completed: 1,
      total: 5,
    });
    expect(useAiStore.getState().duplicateMode.minSimilarity).toBe(0.88);
    expect(useAiStore.getState().pendingDuplicateThreshold).toBeNull();

    // Failed start must clear pending threshold and preserve committed threshold
    vi.mocked(tauriCommands.findDuplicateClusters).mockRejectedValueOnce(new Error('Backend busy'));
    await useAiStore.getState().requestFindDuplicates(0.92);
    expect(useAiStore.getState().duplicateMode.minSimilarity).toBe(0.88);
    expect(useAiStore.getState().pendingDuplicateThreshold).toBeNull();

    // Completed rescan commits the requested threshold
    vi.mocked(tauriCommands.findDuplicateClusters).mockResolvedValueOnce({ jobId: 'dup-ok' });
    await useAiStore.getState().requestFindDuplicates(0.95);
    expect(useAiStore.getState().duplicateMode.minSimilarity).toBe(0.88);

    useAiStore.getState().applyJobUpdate({
      jobId: 'dup-ok',
      kind: 'findDuplicates',
      status: 'completed',
      phase: 'Complete',
      completed: 5,
      total: 5,
      duplicateClusters: [],
    });
    expect(useAiStore.getState().duplicateMode.minSimilarity).toBe(0.95);
    expect(useAiStore.getState().pendingDuplicateThreshold).toBeNull();
  });

  it('blocks search requests while a model download is active and clears smartCropSuggestions on removeModel', async () => {
    useAiStore.setState({
      status: MOCK_READY_STATUS,
      activeJob: {
        jobId: 'dl-active',
        kind: 'downloadModel',
        status: 'running',
        phase: 'Downloading',
        completed: 10,
        total: 100,
      },
      smartCropSuggestions: {
        imagePath: 'C:/images/a.jpg',
        suggestions: [
          {
            preset: '16:9',
            label: '16:9 Widescreen',
            x: 0.1,
            y: 0.1,
            width: 0.8,
            height: 0.45,
            strategy: 'face',
          },
        ],
      },
    });

    await useAiStore.getState().requestAutoTag();
    expect(tauriCommands.autoTagImages).not.toHaveBeenCalled();

    vi.mocked(tauriCommands.deleteAiModel).mockResolvedValueOnce(MOCK_NOT_READY_STATUS);
    await useAiStore.getState().removeModel();
    expect(useAiStore.getState().smartCropSuggestions).toEqual({
      imagePath: null,
      suggestions: [],
    });
  });
});
