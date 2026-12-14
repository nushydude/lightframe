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
});
