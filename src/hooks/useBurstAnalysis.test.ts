import { act, renderHook } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useBurstAnalysisRunner, useBurstGrouping } from './useBurstAnalysis';
import { useBurstAnalysisStore } from '../state/burstAnalysisStore';
import { useViewerStore } from '../state/viewerStore';

const { getThumbnailMetricsBatchMock } = vi.hoisted(() => ({
  getThumbnailMetricsBatchMock: vi.fn(),
}));

vi.mock('../services/tauriCommands', () => ({
  getThumbnailMetricsBatch: getThumbnailMetricsBatchMock,
}));

describe('useBurstAnalysis', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useViewerStore.getState().reset();
    useBurstAnalysisStore.setState({
      enabled: true,
      folderPath: null,
      metricsByPath: {},
      metricsVersion: 0,
      isAnalyzing: false,
    });
  });

  it('does zero IPC work when runnerEnabled is false (secondary window)', async () => {
    useViewerStore.setState({
      folderPath: 'C:/Images',
      images: [
        {
          path: 'C:/Images/1.jpg',
          file_name: '1.jpg',
          extension: 'jpg',
          size_bytes: 100,
          modified_at: '100',
        },
        {
          path: 'C:/Images/2.jpg',
          file_name: '2.jpg',
          extension: 'jpg',
          size_bytes: 100,
          modified_at: '101',
        },
      ],
    });

    renderHook(() => useBurstAnalysisRunner(false));
    await act(async () => {
      await Promise.resolve();
    });

    expect(getThumbnailMetricsBatchMock).not.toHaveBeenCalled();
  });

  it('updates metricsVersion without replacing metricsByPath map on mergeMetrics', () => {
    useViewerStore.setState({
      folderPath: 'C:/Images',
      images: [
        {
          path: 'C:/Images/1.jpg',
          file_name: '1.jpg',
          extension: 'jpg',
          size_bytes: 100,
          modified_at: '100',
        },
        {
          path: 'C:/Images/2.jpg',
          file_name: '2.jpg',
          extension: 'jpg',
          size_bytes: 100,
          modified_at: '100',
        },
      ],
    });
    useBurstAnalysisStore.getState().syncFolder('C:/Images');
    const initialMetricsRef = useBurstAnalysisStore.getState().metricsByPath;

    const { result } = renderHook(() => useBurstGrouping());
    expect(result.current.groups).toHaveLength(0);

    act(() => {
      useBurstAnalysisStore.getState().mergeMetrics('C:/Images', [
        { path: 'C:/Images/1.jpg', sharpnessScore: 120, dhash: '0000000000000001' },
        { path: 'C:/Images/2.jpg', sharpnessScore: 240, dhash: '0000000000000001' },
      ]);
    });

    expect(useBurstAnalysisStore.getState().metricsByPath).toBe(initialMetricsRef);
    expect(useBurstAnalysisStore.getState().metricsVersion).toBe(1);
    expect(result.current.groups).toHaveLength(1);
  });

  it('resets isAnalyzing when images change mid-run and flushes already-computed batches', async () => {
    const makeImage = (index: number) => ({
      path: `C:/Images/${index}.jpg`,
      file_name: `${index}.jpg`,
      extension: 'jpg',
      size_bytes: 100,
      modified_at: String(100 + index),
    });
    const initialImages = Array.from({ length: 40 }, (_, index) => makeImage(index));

    let resolveSecondBatch!: (
      results: Array<{ path: string; sharpnessScore: number; dhash: string }>
    ) => void;
    getThumbnailMetricsBatchMock
      .mockResolvedValueOnce(
        initialImages.slice(0, 32).map((image) => ({
          path: image.path,
          sharpnessScore: 100,
          dhash: '0000000000000001',
        }))
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecondBatch = resolve;
          })
      );

    useViewerStore.setState({
      folderPath: 'C:/Images',
      images: initialImages,
    });

    renderHook(() => useBurstAnalysisRunner(true));

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useBurstAnalysisStore.getState().isAnalyzing).toBe(true);
    expect(getThumbnailMetricsBatchMock).toHaveBeenCalledTimes(2);

    // Filter images down to already-computed subset while batch 2 is still in flight.
    act(() => {
      useViewerStore.setState({ images: initialImages.slice(0, 4) });
    });

    resolveSecondBatch(
      initialImages.slice(32).map((image) => ({
        path: image.path,
        sharpnessScore: 110,
        dhash: '0000000000000001',
      }))
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    const state = useBurstAnalysisStore.getState();
    expect(state.isAnalyzing).toBe(false);
    // All 32 metrics from batch 1 (plus batch 2) were flushed instead of dropped.
    expect(Object.keys(state.metricsByPath)).toHaveLength(40);
  });
});
