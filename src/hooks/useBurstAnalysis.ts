import { useEffect, useMemo } from 'react';
import { getThumbnailMetricsBatch, type ThumbnailMetricsResult } from '../services/tauriCommands';
import { groupBurstImages, type BurstGroupingResult } from '../services/burstCulling';
import { useBurstAnalysisStore } from '../state/burstAnalysisStore';
import { useViewerStore } from '../state/viewerStore';

const METRICS_BATCH_SIZE = 32;
const METRICS_FLUSH_SIZE = 256;

const EMPTY_GROUPING: BurstGroupingResult = {
  groups: [],
  groupByPath: {},
  sharpestPaths: new Set<string>(),
};

/**
 * Coordinates opt-in background thumbnail sharpness & dHash analysis.
 * Does zero IPC work while disabled and clears cached metrics on folder change.
 */
export function useBurstAnalysisRunner(runnerEnabled = true): void {
  const enabled = useBurstAnalysisStore((state) => state.enabled);
  const syncFolder = useBurstAnalysisStore((state) => state.syncFolder);
  const mergeMetrics = useBurstAnalysisStore((state) => state.mergeMetrics);
  const setAnalyzing = useBurstAnalysisStore((state) => state.setAnalyzing);
  const folderPath = useViewerStore((state) => state.folderPath);
  const images = useViewerStore((state) => state.images);

  useEffect(() => {
    if (!runnerEnabled) return;
    syncFolder(folderPath);
  }, [folderPath, runnerEnabled, syncFolder]);

  useEffect(() => {
    if (!runnerEnabled || !enabled || !folderPath || images.length < 2) {
      setAnalyzing(false);
      return;
    }

    let cancelled = false;
    const run = async () => {
      const existing = useBurstAnalysisStore.getState().metricsByPath;
      const missingPaths = images.map((image) => image.path).filter((path) => !(path in existing));
      if (missingPaths.length === 0) return;

      setAnalyzing(true);
      const pendingFlush: ThumbnailMetricsResult[] = [];
      try {
        for (let offset = 0; offset < missingPaths.length; offset += METRICS_BATCH_SIZE) {
          if (cancelled) return;
          const batch = missingPaths.slice(offset, offset + METRICS_BATCH_SIZE);
          const results = await getThumbnailMetricsBatch(batch);
          if (cancelled) return;
          pendingFlush.push(...results);
          if (pendingFlush.length >= METRICS_FLUSH_SIZE) {
            mergeMetrics(folderPath, pendingFlush.splice(0, pendingFlush.length));
          }
        }
        if (!cancelled && pendingFlush.length > 0) {
          mergeMetrics(folderPath, pendingFlush);
        }
      } catch (error) {
        console.warn('Burst analysis batch failed:', error);
      } finally {
        if (!cancelled) {
          setAnalyzing(false);
        }
      }
    };

    void run();
    return () => {
      cancelled = true;
    };
  }, [enabled, folderPath, images, mergeMetrics, runnerEnabled, setAnalyzing]);
}

/** Returns memoized burst grouping data (empty with zero work when analysis is disabled). */
export function useBurstGrouping(): BurstGroupingResult & { enabled: boolean } {
  const enabled = useBurstAnalysisStore((state) => state.enabled);
  const metricsByPath = useBurstAnalysisStore((state) => state.metricsByPath);
  const metricsVersion = useBurstAnalysisStore((state) => state.metricsVersion);
  const images = useViewerStore((state) => state.images);

  const grouping = useMemo(() => {
    void metricsVersion;
    if (!enabled) return EMPTY_GROUPING;
    return groupBurstImages(images, metricsByPath);
  }, [enabled, images, metricsByPath, metricsVersion]);

  return { enabled, ...grouping };
}
