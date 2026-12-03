import { useEffect, useMemo } from 'react';
import { getThumbnailMetricsBatch } from '../services/tauriCommands';
import { groupBurstImages, type BurstGroupingResult } from '../services/burstCulling';
import { useBurstAnalysisStore } from '../state/burstAnalysisStore';
import { useViewerStore } from '../state/viewerStore';

const METRICS_BATCH_SIZE = 32;

const EMPTY_GROUPING: BurstGroupingResult = {
  groups: [],
  groupByPath: {},
  sharpestPaths: new Set<string>(),
};

/**
 * Coordinates opt-in background thumbnail sharpness & dHash analysis.
 * Does zero IPC work while disabled and clears cached metrics on folder change.
 */
export function useBurstAnalysisRunner(): void {
  const enabled = useBurstAnalysisStore((state) => state.enabled);
  const syncFolder = useBurstAnalysisStore((state) => state.syncFolder);
  const mergeMetrics = useBurstAnalysisStore((state) => state.mergeMetrics);
  const setAnalyzing = useBurstAnalysisStore((state) => state.setAnalyzing);
  const folderPath = useViewerStore((state) => state.folderPath);
  const images = useViewerStore((state) => state.images);

  useEffect(() => {
    syncFolder(folderPath);
  }, [folderPath, syncFolder]);

  useEffect(() => {
    if (!enabled || !folderPath || images.length < 2) {
      setAnalyzing(false);
      return;
    }

    let cancelled = false;
    const run = async () => {
      const existing = useBurstAnalysisStore.getState().metricsByPath;
      const missingPaths = images.map((image) => image.path).filter((path) => !(path in existing));
      if (missingPaths.length === 0) return;

      setAnalyzing(true);
      try {
        for (let offset = 0; offset < missingPaths.length; offset += METRICS_BATCH_SIZE) {
          if (cancelled) return;
          const batch = missingPaths.slice(offset, offset + METRICS_BATCH_SIZE);
          const results = await getThumbnailMetricsBatch(batch);
          if (cancelled) return;
          mergeMetrics(folderPath, results);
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
  }, [enabled, folderPath, images, mergeMetrics, setAnalyzing]);
}

/** Returns memoized burst grouping data (empty with zero work when analysis is disabled). */
export function useBurstGrouping(): BurstGroupingResult & { enabled: boolean } {
  const enabled = useBurstAnalysisStore((state) => state.enabled);
  const metricsByPath = useBurstAnalysisStore((state) => state.metricsByPath);
  const images = useViewerStore((state) => state.images);

  const grouping = useMemo(() => {
    if (!enabled) return EMPTY_GROUPING;
    return groupBurstImages(images, metricsByPath);
  }, [enabled, images, metricsByPath]);

  return { enabled, ...grouping };
}
