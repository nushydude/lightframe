import {
  isPerformanceTelemetryEnabled,
  setImageWorkActiveBackgroundTelemetry,
  setImageWorkActiveCountTelemetry,
  setImageWorkActiveInteractiveTelemetry,
  setImageWorkActiveVisibleTelemetry,
  setImageWorkDroppedQueuedTelemetry,
  setImageWorkQueueDepthTelemetry,
  setThumbnailInFlightTelemetry,
  setThumbnailQueueDepthTelemetry,
} from './performanceTelemetry';
import type { MediaWorkContext } from './nativeMedia';

type WorkContext = MediaWorkContext & { signal: AbortSignal };

export const IMAGE_WORK_PRIORITY = {
  currentPreview: 'current-preview',
  currentMetadata: 'current-metadata',
  currentFull: 'current-full',
  foregroundThumbnail: 'foreground-thumbnail',
  visibleThumbnail: 'visible-thumbnail',
  adjacentDirectional: 'adjacent-directional',
  backgroundPreload: 'background-preload',
} as const;

export type ImageWorkPriority = (typeof IMAGE_WORK_PRIORITY)[keyof typeof IMAGE_WORK_PRIORITY];

type ImageWorkHandle<T> = {
  key: string;
  promise: Promise<T>;
  cancel: () => void;
};

type ImageWorkTaskView = {
  key: string;
  sourcePath: string;
  priority: ImageWorkPriority;
  state: 'queued' | 'running';
};

type ImageWorkSnapshot = {
  queueDepth: number;
  inFlight: number;
  canceledInFlight: number;
  droppedQueued: number;
  activeByPriority: Record<ImageWorkPriority, number>;
  queuedByPriority: Record<ImageWorkPriority, number>;
};

type ImageWorkBucket = 'interactive' | 'foreground' | 'visible' | 'background';
type ImageWorkListener = () => void;

type ImageWorkConsumer<T> = {
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
  canceled: boolean;
};

type ImageWorkJob<T> = {
  key: string;
  sourcePath: string;
  priority: ImageWorkPriority;
  state: 'queued' | 'running';
  sequence: number;
  settled: boolean;
  tombstoned: boolean;
  generationToken?: string | number;
  run: (context: WorkContext) => Promise<T>;
  controller: AbortController;
  consumers: Map<number, ImageWorkConsumer<T>>;
};

type ScheduleOptions<T> = {
  key: string;
  priority: ImageWorkPriority;
  sourcePath: string;
  generationToken?: number | string;
  signal?: AbortSignal;
  run: (context: WorkContext) => Promise<T> | T;
};

type SchedulerOptions = {
  maxConcurrent?: number;
  maxInteractiveConcurrent?: number;
  maxForegroundConcurrent?: number;
  maxVisibleConcurrent?: number;
  maxBackgroundConcurrent?: number;
  onSnapshot?: (snapshot: ImageWorkSnapshot) => void;
  shouldNotifySnapshot?: () => boolean;
};

function createAbortError(message = 'Image work canceled'): Error {
  const error = new Error(message);
  error.name = 'AbortError';
  return error;
}

function priorityBucket(priority: ImageWorkPriority): ImageWorkBucket {
  switch (priority) {
    case IMAGE_WORK_PRIORITY.currentPreview:
    case IMAGE_WORK_PRIORITY.currentMetadata:
    case IMAGE_WORK_PRIORITY.currentFull:
      return 'interactive';
    case IMAGE_WORK_PRIORITY.foregroundThumbnail:
      return 'foreground';
    case IMAGE_WORK_PRIORITY.visibleThumbnail:
      return 'visible';
    case IMAGE_WORK_PRIORITY.adjacentDirectional:
    case IMAGE_WORK_PRIORITY.backgroundPreload:
      return 'background';
  }
}

function createPrioritySnapshot(): Record<ImageWorkPriority, number> {
  return {
    [IMAGE_WORK_PRIORITY.currentPreview]: 0,
    [IMAGE_WORK_PRIORITY.currentMetadata]: 0,
    [IMAGE_WORK_PRIORITY.currentFull]: 0,
    [IMAGE_WORK_PRIORITY.foregroundThumbnail]: 0,
    [IMAGE_WORK_PRIORITY.visibleThumbnail]: 0,
    [IMAGE_WORK_PRIORITY.adjacentDirectional]: 0,
    [IMAGE_WORK_PRIORITY.backgroundPreload]: 0,
  };
}

const PRIORITY_ORDER_LIST: readonly ImageWorkPriority[] = [
  IMAGE_WORK_PRIORITY.currentPreview,
  IMAGE_WORK_PRIORITY.currentFull,
  IMAGE_WORK_PRIORITY.currentMetadata,
  IMAGE_WORK_PRIORITY.foregroundThumbnail,
  IMAGE_WORK_PRIORITY.visibleThumbnail,
  IMAGE_WORK_PRIORITY.adjacentDirectional,
  IMAGE_WORK_PRIORITY.backgroundPreload,
];

const PRIORITY_RANK: Record<ImageWorkPriority, number> = {
  [IMAGE_WORK_PRIORITY.currentPreview]: 0,
  [IMAGE_WORK_PRIORITY.currentFull]: 1,
  [IMAGE_WORK_PRIORITY.currentMetadata]: 2,
  [IMAGE_WORK_PRIORITY.foregroundThumbnail]: 3,
  [IMAGE_WORK_PRIORITY.visibleThumbnail]: 4,
  [IMAGE_WORK_PRIORITY.adjacentDirectional]: 5,
  [IMAGE_WORK_PRIORITY.backgroundPreload]: 6,
};

function createPriorityBuckets(): Record<ImageWorkPriority, Array<ImageWorkJob<unknown>>> {
  return {
    [IMAGE_WORK_PRIORITY.currentPreview]: [],
    [IMAGE_WORK_PRIORITY.currentMetadata]: [],
    [IMAGE_WORK_PRIORITY.currentFull]: [],
    [IMAGE_WORK_PRIORITY.foregroundThumbnail]: [],
    [IMAGE_WORK_PRIORITY.visibleThumbnail]: [],
    [IMAGE_WORK_PRIORITY.adjacentDirectional]: [],
    [IMAGE_WORK_PRIORITY.backgroundPreload]: [],
  };
}

function insertBySequence(bucket: Array<ImageWorkJob<unknown>>, job: ImageWorkJob<unknown>): void {
  const last = bucket[bucket.length - 1];
  if (!last || last.sequence <= job.sequence) {
    bucket.push(job);
    return;
  }
  let low = 0;
  let high = bucket.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (bucket[mid]!.sequence <= job.sequence) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  bucket.splice(low, 0, job);
}

export function createImageWorkScheduler(options: SchedulerOptions = {}) {
  const listeners = new Set<ImageWorkListener>();
  const queuedByPriority = createPriorityBuckets();
  let queuedCount = 0;
  const jobsByKey = new Map<string, ImageWorkJob<unknown>>();
  // A job can be removed from jobsByKey as soon as its last consumer cancels, but native work
  // may still be executing. Keep that physical work in capacity accounting until run settles.
  const runningJobs = new Set<ImageWorkJob<unknown>>();
  let nextSequence = 0;
  let nextConsumerId = 0;
  let droppedQueued = 0;
  let maxConcurrent = options.maxConcurrent ?? 6;
  let maxInteractiveConcurrent = options.maxInteractiveConcurrent ?? 2;
  let maxForegroundConcurrent = options.maxForegroundConcurrent ?? 2;
  let maxVisibleConcurrent = options.maxVisibleConcurrent ?? 3;
  let maxBackgroundConcurrent = options.maxBackgroundConcurrent ?? 1;

  function getSnapshot(): ImageWorkSnapshot {
    const activeByPriority = createPrioritySnapshot();
    const queuedByPriority = createPrioritySnapshot();
    let canceledInFlight = 0;
    for (const job of jobsByKey.values()) {
      if (job.state === 'running') {
        activeByPriority[job.priority] += 1;
      } else if (job.state === 'queued') {
        queuedByPriority[job.priority] += 1;
      }
    }

    for (const job of runningJobs) {
      if (job.tombstoned) {
        activeByPriority[job.priority] += 1;
        canceledInFlight += 1;
      }
    }

    const inFlight = runningJobs.size;
    return {
      queueDepth: queuedCount,
      inFlight,
      canceledInFlight,
      droppedQueued,
      activeByPriority,
      queuedByPriority,
    };
  }

  function notify(): void {
    const shouldCallOnSnapshot =
      Boolean(options.onSnapshot) && (options.shouldNotifySnapshot?.() ?? true);
    if (shouldCallOnSnapshot) {
      options.onSnapshot?.(getSnapshot());
    }
    for (const listener of listeners) {
      listener();
    }
  }

  function countRunning(bucket: ImageWorkBucket): number {
    let count = 0;
    for (const job of runningJobs) {
      if (priorityBucket(job.priority) === bucket) {
        count += 1;
      }
    }
    return count;
  }

  function hasQueuedInteractiveWork(): boolean {
    return (
      queuedByPriority[IMAGE_WORK_PRIORITY.currentPreview].length > 0 ||
      queuedByPriority[IMAGE_WORK_PRIORITY.currentFull].length > 0 ||
      queuedByPriority[IMAGE_WORK_PRIORITY.currentMetadata].length > 0
    );
  }

  function hasRunningInteractiveWork(): boolean {
    for (const job of runningJobs) {
      if (priorityBucket(job.priority) === 'interactive') {
        return true;
      }
    }
    return false;
  }

  function canStartPriority(priority: ImageWorkPriority): boolean {
    const runningTotal = runningJobs.size;
    if (runningTotal >= maxConcurrent) {
      return false;
    }

    const bucket = priorityBucket(priority);
    if (bucket === 'interactive') {
      return countRunning('interactive') < maxInteractiveConcurrent;
    }

    if (bucket === 'foreground') {
      return countRunning('foreground') < maxForegroundConcurrent;
    }

    if (bucket === 'visible') {
      return (
        !(hasQueuedInteractiveWork() && countRunning('interactive') < maxInteractiveConcurrent) &&
        countRunning('visible') < maxVisibleConcurrent
      );
    }

    return (
      !hasQueuedInteractiveWork() &&
      !hasRunningInteractiveWork() &&
      countRunning('background') < maxBackgroundConcurrent
    );
  }

  function enqueueQueuedJob(job: ImageWorkJob<unknown>): void {
    insertBySequence(queuedByPriority[job.priority], job);
    queuedCount += 1;
  }

  function removeQueuedJob(job: ImageWorkJob<unknown>): boolean {
    const bucket = queuedByPriority[job.priority];
    const index = bucket.indexOf(job);
    if (index < 0) {
      return false;
    }
    bucket.splice(index, 1);
    queuedCount -= 1;
    return true;
  }

  function nextStartablePriority(): ImageWorkPriority | null {
    for (const priority of PRIORITY_ORDER_LIST) {
      if (queuedByPriority[priority].length > 0 && canStartPriority(priority)) {
        return priority;
      }
    }
    return null;
  }

  function settleJob<T>(
    job: ImageWorkJob<T>,
    settle: (consumer: ImageWorkConsumer<T>) => void
  ): void {
    if (job.settled) {
      return;
    }

    job.settled = true;
    runningJobs.delete(job as ImageWorkJob<unknown>);
    if (jobsByKey.get(job.key) === job) {
      jobsByKey.delete(job.key);
    }
    removeQueuedJob(job as ImageWorkJob<unknown>);
    for (const consumer of job.consumers.values()) {
      if (!consumer.canceled) {
        settle(consumer);
      }
    }
    job.consumers.clear();
  }

  function pump(): void {
    while (queuedCount > 0) {
      const nextPriority = nextStartablePriority();
      if (!nextPriority) {
        return;
      }

      const job = queuedByPriority[nextPriority].shift();
      if (!job) {
        continue;
      }
      queuedCount -= 1;
      if (job.consumers.size === 0) {
        job.settled = true;
        if (jobsByKey.get(job.key) === job) {
          jobsByKey.delete(job.key);
        }
        notify();
        continue;
      }

      job.state = 'running';
      runningJobs.add(job);
      notify();

      void Promise.resolve(
        job.run({
          signal: job.controller.signal,
          priority: job.priority,
          generationToken: job.generationToken,
        })
      )
        .then((result) => {
          settleJob(job, (consumer) => consumer.resolve(result));
        })
        .catch((error) => {
          settleJob(job, (consumer) => consumer.reject(error));
        })
        .finally(() => {
          notify();
          pump();
        });
    }
  }

  function promoteJob(job: ImageWorkJob<unknown>, priority: ImageWorkPriority): void {
    if (PRIORITY_RANK[priority] >= PRIORITY_RANK[job.priority]) {
      return;
    }
    if (job.state === 'queued' && removeQueuedJob(job)) {
      job.priority = priority;
      enqueueQueuedJob(job);
    } else {
      job.priority = priority;
    }
  }

  function schedule<T>(options: ScheduleOptions<T>): ImageWorkHandle<T> {
    if (options.signal?.aborted) {
      return {
        key: options.key,
        promise: Promise.reject(createAbortError()),
        cancel: () => {},
      };
    }

    const existing = jobsByKey.get(options.key) as ImageWorkJob<T> | undefined;
    const job =
      existing ??
      ({
        key: options.key,
        sourcePath: options.sourcePath,
        priority: options.priority,
        state: 'queued',
        sequence: nextSequence,
        settled: false,
        tombstoned: false,
        generationToken: options.generationToken,
        run: async (context) => options.run(context),
        controller: new AbortController(),
        consumers: new Map<number, ImageWorkConsumer<T>>(),
      } satisfies ImageWorkJob<T>);

    if (!existing) {
      nextSequence += 1;
      jobsByKey.set(job.key, job as ImageWorkJob<unknown>);
      enqueueQueuedJob(job as ImageWorkJob<unknown>);
    } else {
      promoteJob(job as ImageWorkJob<unknown>, options.priority);
    }

    const consumerId = nextConsumerId;
    nextConsumerId += 1;
    let settled = false;
    let removeAbortListener: (() => void) | null = null;

    const promise = new Promise<T>((resolve, reject) => {
      job.consumers.set(consumerId, { resolve, reject, canceled: false });
    });
    void promise.catch(() => {});

    const cancel = () => {
      if (settled) {
        return;
      }

      settled = true;
      const consumer = job.consumers.get(consumerId);
      if (!consumer) {
        return;
      }

      consumer.canceled = true;
      consumer.reject(createAbortError());
      job.consumers.delete(consumerId);

      if (job.consumers.size === 0) {
        if (job.state === 'queued') {
          if (removeQueuedJob(job as ImageWorkJob<unknown>)) {
            droppedQueued += 1;
          }
          jobsByKey.delete(job.key);
          job.settled = true;
        } else {
          job.controller.abort();
          job.tombstoned = true;
          if (jobsByKey.get(job.key) === job) {
            jobsByKey.delete(job.key);
          }
          // Keep the physical job in runningJobs. Abort is cooperative and a native
          // spawn_blocking operation can continue after every consumer has settled.
          pump();
        }
      }

      removeAbortListener?.();
      removeAbortListener = null;
      notify();
    };

    if (options.signal) {
      const abortListener = () => cancel();
      options.signal.addEventListener('abort', abortListener, { once: true });
      removeAbortListener = () => options.signal?.removeEventListener('abort', abortListener);
    }

    void promise.then(
      () => {
        settled = true;
        removeAbortListener?.();
        removeAbortListener = null;
      },
      () => {
        settled = true;
        removeAbortListener?.();
        removeAbortListener = null;
      }
    );

    notify();
    pump();

    return {
      key: options.key,
      promise,
      cancel,
    };
  }

  function promote(key: string, priority: ImageWorkPriority): void {
    const job = jobsByKey.get(key);
    if (!job || job.state !== 'queued') return;
    promoteJob(job, priority);
    notify();
    pump();
  }

  function cancelQueued(filter: (task: ImageWorkTaskView) => boolean): number {
    let canceled = 0;

    for (const job of Array.from(jobsByKey.values())) {
      if (job.state !== 'queued') {
        continue;
      }

      if (
        !filter({
          key: job.key,
          sourcePath: job.sourcePath,
          priority: job.priority,
          state: job.state,
        })
      ) {
        continue;
      }

      canceled += 1;
      droppedQueued += 1;
      settleJob(job, (consumer) => consumer.reject(createAbortError()));
    }

    if (canceled > 0) {
      notify();
      pump();
    }

    return canceled;
  }

  function subscribe(listener: ImageWorkListener): () => void {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function configure(next: SchedulerOptions): void {
    if (typeof next.maxConcurrent === 'number') {
      maxConcurrent = Math.max(1, Math.floor(next.maxConcurrent));
    }
    if (typeof next.maxInteractiveConcurrent === 'number') {
      maxInteractiveConcurrent = Math.max(1, Math.floor(next.maxInteractiveConcurrent));
    }
    if (typeof next.maxForegroundConcurrent === 'number') {
      maxForegroundConcurrent = Math.max(1, Math.floor(next.maxForegroundConcurrent));
    }
    if (typeof next.maxVisibleConcurrent === 'number') {
      maxVisibleConcurrent = Math.max(1, Math.floor(next.maxVisibleConcurrent));
    }
    if (typeof next.maxBackgroundConcurrent === 'number') {
      maxBackgroundConcurrent = Math.max(0, Math.floor(next.maxBackgroundConcurrent));
    }
    notify();
    pump();
  }

  function resetForTests(): void {
    const jobs = new Set([...jobsByKey.values(), ...runningJobs]);
    for (const job of jobs) {
      job.controller.abort();
      settleJob(job, (consumer) => consumer.reject(createAbortError()));
    }
    for (const priority of PRIORITY_ORDER_LIST) {
      queuedByPriority[priority].length = 0;
    }
    queuedCount = 0;
    jobsByKey.clear();
    runningJobs.clear();
    nextSequence = 0;
    nextConsumerId = 0;
    droppedQueued = 0;
    maxConcurrent = options.maxConcurrent ?? 6;
    maxInteractiveConcurrent = options.maxInteractiveConcurrent ?? 2;
    maxForegroundConcurrent = options.maxForegroundConcurrent ?? 2;
    maxVisibleConcurrent = options.maxVisibleConcurrent ?? 3;
    maxBackgroundConcurrent = options.maxBackgroundConcurrent ?? 1;
    notify();
  }

  return {
    schedule,
    promote,
    cancelQueued,
    getSnapshot,
    subscribe,
    configure,
    resetForTests,
  };
}

const imageWorkTelemetryScheduler = createImageWorkScheduler({
  maxConcurrent: 6,
  maxInteractiveConcurrent: 2,
  maxForegroundConcurrent: 2,
  maxVisibleConcurrent: 3,
  maxBackgroundConcurrent: 1,
  shouldNotifySnapshot: isPerformanceTelemetryEnabled,
  onSnapshot: (snapshot) => {
    const interactiveCount =
      snapshot.activeByPriority[IMAGE_WORK_PRIORITY.currentPreview] +
      snapshot.activeByPriority[IMAGE_WORK_PRIORITY.currentMetadata] +
      snapshot.activeByPriority[IMAGE_WORK_PRIORITY.currentFull];
    const visibleCount = snapshot.activeByPriority[IMAGE_WORK_PRIORITY.visibleThumbnail];
    const thumbnailInFlight =
      snapshot.activeByPriority[IMAGE_WORK_PRIORITY.foregroundThumbnail] + visibleCount;
    const backgroundCount =
      snapshot.activeByPriority[IMAGE_WORK_PRIORITY.adjacentDirectional] +
      snapshot.activeByPriority[IMAGE_WORK_PRIORITY.backgroundPreload];

    setThumbnailQueueDepthTelemetry(
      snapshot.queuedByPriority[IMAGE_WORK_PRIORITY.foregroundThumbnail] +
        snapshot.queuedByPriority[IMAGE_WORK_PRIORITY.visibleThumbnail]
    );
    setThumbnailInFlightTelemetry(thumbnailInFlight);
    setImageWorkQueueDepthTelemetry(snapshot.queueDepth);
    setImageWorkActiveCountTelemetry(snapshot.inFlight);
    setImageWorkActiveInteractiveTelemetry(interactiveCount);
    setImageWorkActiveVisibleTelemetry(visibleCount);
    setImageWorkActiveBackgroundTelemetry(backgroundCount);
    setImageWorkDroppedQueuedTelemetry(snapshot.droppedQueued);
  },
});

export const imageWorkScheduler = imageWorkTelemetryScheduler;
