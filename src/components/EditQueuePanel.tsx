import { useCallback, useLayoutEffect, useMemo, useRef, useState, type UIEvent } from 'react';
import { getFileName } from '../services/tauriCommands';
import { useEditQueueStore, type EditQueueJob } from '../state/editQueueStore';

const QUEUE_ROW_BASE_HEIGHT = 70;
const QUEUE_ROW_GAP = 8;
const QUEUE_ROW_ERROR_LINE_HEIGHT = 16;
const QUEUE_ROW_ERROR_CHARS_PER_LINE = 36;
const QUEUE_ROW_OVERSCAN = 4;

interface QueueListMetrics {
  scrollTop: number;
  viewportHeight: number;
}

interface VisibleJobRange {
  startIndex: number;
  endIndex: number;
  totalHeight: number;
  offsets: number[];
}

function estimateJobRowHeight(job: EditQueueJob): number {
  if (!job.error) {
    return QUEUE_ROW_BASE_HEIGHT + QUEUE_ROW_GAP;
  }

  const estimatedLines = Math.max(1, Math.ceil(job.error.length / QUEUE_ROW_ERROR_CHARS_PER_LINE));
  return QUEUE_ROW_BASE_HEIGHT + estimatedLines * QUEUE_ROW_ERROR_LINE_HEIGHT + QUEUE_ROW_GAP;
}

function buildRowOffsets(
  jobs: EditQueueJob[],
  measuredHeights: ReadonlyMap<string, number>
): { offsets: number[]; totalHeight: number } {
  const offsets: number[] = new Array(jobs.length);
  let cursor = 0;

  for (let i = 0; i < jobs.length; i += 1) {
    offsets[i] = cursor;
    const measured = measuredHeights.get(jobs[i].id);
    const slotHeight =
      measured !== undefined ? measured + QUEUE_ROW_GAP : estimateJobRowHeight(jobs[i]);
    cursor += slotHeight;
  }

  return { offsets, totalHeight: cursor };
}

function findFirstIndexAtOrAfter(offsets: number[], target: number): number {
  let low = 0;
  let high = offsets.length - 1;
  let result = offsets.length;

  while (low <= high) {
    const mid = (low + high) >> 1;
    if (offsets[mid] >= target) {
      result = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }

  return result;
}

function getJobTitle(job: EditQueueJob): string {
  const fileName = getFileName(job.sourcePath);
  if (job.kind === 'scaled-copy') {
    return `Scale ${fileName}`;
  }

  return `Crop ${fileName}`;
}

function getJobDetail(job: EditQueueJob): string {
  if (job.kind === 'scaled-copy') {
    return `${job.width} x ${job.height}`;
  }

  return `${job.cropRect.width} x ${job.cropRect.height}`;
}

function getStatusLabel(status: EditQueueJob['status']): string {
  if (status === 'queued') return 'Queued';
  if (status === 'running') return 'Running';
  if (status === 'completed') return 'Done';
  if (status === 'failed') return 'Failed';
  return 'Canceled';
}

function getVisibleJobRange(
  jobs: EditQueueJob[],
  metrics: QueueListMetrics,
  measuredHeights: ReadonlyMap<string, number>
): VisibleJobRange {
  if (jobs.length === 0) {
    return { startIndex: 0, endIndex: 0, totalHeight: 0, offsets: [] };
  }

  const { offsets, totalHeight } = buildRowOffsets(jobs, measuredHeights);
  const viewportHeight = Math.max(metrics.viewportHeight, QUEUE_ROW_BASE_HEIGHT + QUEUE_ROW_GAP);
  const firstVisible = Math.max(0, findFirstIndexAtOrAfter(offsets, metrics.scrollTop) - 1);
  const lastVisible = findFirstIndexAtOrAfter(offsets, metrics.scrollTop + viewportHeight);
  const startIndex = Math.max(0, firstVisible - QUEUE_ROW_OVERSCAN);
  const endIndex = Math.min(jobs.length, lastVisible + QUEUE_ROW_OVERSCAN + 1);

  return {
    startIndex,
    endIndex,
    totalHeight,
    offsets,
  };
}

interface EditQueueRowProps {
  job: EditQueueJob;
  top: number;
  cancelJob: (jobId: string) => void;
  retryJob: (jobId: string) => void;
  onMeasureHeight: (jobId: string, height: number) => void;
}

function EditQueueRow({ job, top, cancelJob, retryJob, onMeasureHeight }: EditQueueRowProps) {
  const rowRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const element = rowRef.current;
    if (!element) {
      return;
    }

    const report = () => {
      const nextHeight = Math.ceil(element.getBoundingClientRect().height || element.offsetHeight);
      if (nextHeight > 0) {
        onMeasureHeight(job.id, nextHeight);
      }
    };

    report();
    if (typeof ResizeObserver === 'undefined') {
      return;
    }

    const observer = new ResizeObserver(report);
    observer.observe(element);
    return () => observer.disconnect();
  }, [job.error, job.id, job.status, onMeasureHeight]);

  return (
    <div
      className="edit-queue-virtual-row"
      ref={rowRef}
      style={{ transform: `translateY(${top}px)` }}
    >
      <div className={`edit-queue-row edit-queue-row--${job.status}`}>
        <div className="edit-queue-row-main">
          <div className="edit-queue-row-title">{getJobTitle(job)}</div>
          <div className="edit-queue-row-detail">
            {getJobDetail(job)}
            {' -> '}
            {getFileName(job.outputPath)}
          </div>
          {job.error && <div className="edit-queue-row-error">{job.error}</div>}
        </div>
        <div className="edit-queue-row-side">
          <span className="edit-queue-status">{getStatusLabel(job.status)}</span>
          {job.status === 'queued' && (
            <button
              className="edit-queue-inline-action"
              type="button"
              onClick={() => cancelJob(job.id)}
            >
              Cancel
            </button>
          )}
          {(job.status === 'failed' || job.status === 'canceled') && (
            <button
              className="edit-queue-inline-action"
              type="button"
              onClick={() => retryJob(job.id)}
            >
              Retry
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export function EditQueuePanel() {
  const jobs = useEditQueueStore((state) => state.jobs);
  const jobsVersion = useEditQueueStore((state) => state.jobsVersion);
  const summary = useEditQueueStore((state) => state.summary);
  const isRunning = useEditQueueStore((state) => state.isRunning);
  const runQueue = useEditQueueStore((state) => state.runQueue);
  const pauseQueue = useEditQueueStore((state) => state.pauseQueue);
  const retryJob = useEditQueueStore((state) => state.retryJob);
  const cancelJob = useEditQueueStore((state) => state.cancelJob);
  const clearFinished = useEditQueueStore((state) => state.clearFinished);

  const queuedCount = summary.queuedCount;
  const runningCount = summary.runningCount;
  const finishedCount = summary.finishedCount;
  const hasJobs = jobs.length > 0;
  const canClearFinished = finishedCount > 0;
  const [listMetrics, setListMetrics] = useState<QueueListMetrics>({
    scrollTop: 0,
    viewportHeight: 320,
  });
  const [measuredHeights, setMeasuredHeights] = useState<Map<string, number>>(() => new Map());
  const handleMeasureHeight = useCallback((jobId: string, height: number) => {
    setMeasuredHeights((current) => {
      if (current.get(jobId) === height) {
        return current;
      }
      const next = new Map(current);
      next.set(jobId, height);
      return next;
    });
  }, []);
  const visibleRange = useMemo(
    () => getVisibleJobRange(jobs, listMetrics, measuredHeights),
    [jobs, listMetrics, measuredHeights]
  );
  void jobsVersion;
  const visibleJobs = jobs.slice(visibleRange.startIndex, visibleRange.endIndex);

  const updateListMetrics = useCallback((element: HTMLDivElement) => {
    setListMetrics((current) => {
      const next = {
        scrollTop: element.scrollTop,
        viewportHeight: element.clientHeight || current.viewportHeight,
      };

      return next.scrollTop === current.scrollTop && next.viewportHeight === current.viewportHeight
        ? current
        : next;
    });
  }, []);

  const setListElement = useCallback(
    (element: HTMLDivElement | null) => {
      if (element) {
        updateListMetrics(element);
      }
    },
    [updateListMetrics]
  );

  const handleListScroll = useCallback(
    (event: UIEvent<HTMLDivElement>) => {
      updateListMetrics(event.currentTarget);
    },
    [updateListMetrics]
  );

  return (
    <div className="edit-queue-panel" role="region" aria-label="Editing queue">
      <div className="edit-queue-header">
        <div>
          <div className="edit-queue-title">Editing Queue</div>
          <div className="edit-queue-subtitle">
            {runningCount > 0
              ? 'Running in background'
              : queuedCount > 0
                ? `${queuedCount} ready`
                : 'No waiting jobs'}
          </div>
        </div>
        <div className="edit-queue-count" aria-label={`${jobs.length} editing jobs`}>
          {jobs.length}
        </div>
      </div>

      <div className="edit-queue-actions">
        <button
          className="setting-button-primary"
          type="button"
          onClick={runQueue}
          disabled={queuedCount === 0 || isRunning}
        >
          Run
        </button>
        <button
          className="setting-button-secondary"
          type="button"
          onClick={pauseQueue}
          disabled={!isRunning}
        >
          Pause
        </button>
        <button
          className="setting-button-secondary"
          type="button"
          onClick={clearFinished}
          disabled={!canClearFinished}
        >
          Clear
        </button>
      </div>

      <div className="edit-queue-list" ref={setListElement} onScroll={handleListScroll}>
        {!hasJobs ? (
          <div className="edit-queue-empty">Queue scaled or cropped copies from the viewer.</div>
        ) : (
          <div
            className="edit-queue-virtual-spacer"
            style={{ height: `${visibleRange.totalHeight}px` }}
          >
            {visibleJobs.map((job, offset) => (
              <EditQueueRow
                cancelJob={cancelJob}
                job={job}
                key={job.id}
                onMeasureHeight={handleMeasureHeight}
                retryJob={retryJob}
                top={visibleRange.offsets[visibleRange.startIndex + offset] ?? 0}
              />
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
