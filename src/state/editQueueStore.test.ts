import { waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useEditQueueStore } from './editQueueStore';
import { imageReference } from '../services/folderSession';

vi.mock(import('../services/folderSession'), async (original) => ({
  ...(await original()),
  imageReference: vi.fn(() => ({ sessionId: 'session', imageId: 'source-image' })),
}));

const { saveCroppedCopyMock, saveScaledCopyMock } = vi.hoisted(() => ({
  saveCroppedCopyMock: vi.fn(),
  saveScaledCopyMock: vi.fn(),
}));

vi.mock('../services/tauriCommands', () => ({
  saveCroppedCopy: saveCroppedCopyMock,
  saveScaledCopy: saveScaledCopyMock,
}));

describe('editQueueStore', () => {
  beforeEach(() => {
    useEditQueueStore.getState().reset();
    vi.clearAllMocks();
  });

  it('queues jobs without running them immediately', () => {
    const result = useEditQueueStore.getState().enqueueJob({
      kind: 'scaled-copy',
      sourcePath: 'C:/Images/photo.jpg',
      outputPath: 'C:/Images/photo-scaled.jpg',
      outputGrant: { grantId: 'output-grant', path: 'C:/Images/photo-scaled.jpg' },
      width: 640,
      height: 480,
      smoothing: 10,
      sharpening: 20,
    });

    expect(result).toEqual({ ok: true, jobId: 'edit-job-1' });
    expect(useEditQueueStore.getState().jobs).toMatchObject([
      {
        id: 'edit-job-1',
        kind: 'scaled-copy',
        status: 'queued',
      },
    ]);
    expect(useEditQueueStore.getState().summary).toMatchObject({
      totalCount: 1,
      queuedCount: 1,
      activeCount: 1,
    });
    expect(saveScaledCopyMock).not.toHaveBeenCalled();
  });

  it('retains source identity while queued instead of reacquiring a reopened display path', async () => {
    vi.mocked(imageReference).mockReturnValueOnce({
      sessionId: 'original-session',
      imageId: 'original-image',
    });
    useEditQueueStore.getState().enqueueJob({
      kind: 'scaled-copy',
      sourcePath: 'C:/Images/photo.jpg',
      outputPath: 'D:/copy.png',
      outputGrant: { grantId: 'output', path: 'D:/copy.png' },
      width: 100,
      height: 100,
      smoothing: 0,
      sharpening: 0,
    });
    saveScaledCopyMock.mockResolvedValue(undefined);
    useEditQueueStore.getState().runQueue();
    await waitFor(() => expect(useEditQueueStore.getState().summary.completedCount).toBe(1));
    expect(saveScaledCopyMock).toHaveBeenCalledWith(
      { sessionId: 'original-session', imageId: 'original-image' },
      { grantId: 'output', path: 'D:/copy.png' },
      100,
      100,
      0,
      0
    );
  });

  it('rejects duplicate active output paths', () => {
    useEditQueueStore.getState().enqueueJob({
      kind: 'scaled-copy',
      sourcePath: 'C:/Images/photo-a.jpg',
      outputPath: 'C:/Images/photo-scaled.jpg',
      outputGrant: { grantId: 'output-grant', path: 'C:/Images/photo-scaled.jpg' },
      width: 640,
      height: 480,
      smoothing: 0,
      sharpening: 0,
    });

    const result = useEditQueueStore.getState().enqueueJob({
      kind: 'scaled-copy',
      sourcePath: 'C:/Images/photo-b.jpg',
      outputPath: 'C:\\Images\\PHOTO-SCALED.jpg',
      outputGrant: { grantId: 'output-grant', path: 'C:\\Images\\PHOTO-SCALED.jpg' },
      width: 640,
      height: 480,
      smoothing: 0,
      sharpening: 0,
    });

    expect(result).toEqual({
      ok: false,
      error: expect.stringContaining('active queued export'),
    });
    expect(useEditQueueStore.getState().jobs).toHaveLength(1);
  });

  it('runs queued scale and crop copy jobs sequentially', async () => {
    saveScaledCopyMock.mockResolvedValue(undefined);
    saveCroppedCopyMock.mockResolvedValue(undefined);

    useEditQueueStore.getState().enqueueJob({
      kind: 'scaled-copy',
      sourcePath: 'C:/Images/photo.jpg',
      outputPath: 'C:/Images/photo-scaled.jpg',
      outputGrant: { grantId: 'output-grant', path: 'C:/Images/photo-scaled.jpg' },
      width: 640,
      height: 480,
      smoothing: 10,
      sharpening: 20,
    });
    useEditQueueStore.getState().enqueueJob({
      kind: 'cropped-copy',
      sourcePath: 'C:/Images/photo.jpg',
      outputPath: 'C:/Images/photo-cropped.jpg',
      outputGrant: { grantId: 'output-grant', path: 'C:/Images/photo-cropped.jpg' },
      cropRect: { x: 10, y: 20, width: 100, height: 80 },
      rotationDegrees: 90,
    });

    useEditQueueStore.getState().runQueue();

    await waitFor(() => {
      expect(useEditQueueStore.getState().jobs.map((job) => job.status)).toEqual([
        'completed',
        'completed',
      ]);
    });
    expect(useEditQueueStore.getState().isRunning).toBe(false);
    expect(saveScaledCopyMock).toHaveBeenCalledWith(
      { sessionId: 'session', imageId: 'source-image' },
      { grantId: 'output-grant', path: 'C:/Images/photo-scaled.jpg' },
      640,
      480,
      10,
      20
    );
    expect(saveCroppedCopyMock).toHaveBeenCalledWith(
      { sessionId: 'session', imageId: 'source-image' },
      { x: 10, y: 20, width: 100, height: 80 },
      { grantId: 'output-grant', path: 'C:/Images/photo-cropped.jpg' },
      90
    );
  });

  it('marks failures, keeps draining, and allows retrying the failed job', async () => {
    saveScaledCopyMock.mockRejectedValueOnce(new Error('disk full')).mockResolvedValue(undefined);
    saveCroppedCopyMock.mockResolvedValue(undefined);

    const result = useEditQueueStore.getState().enqueueJob({
      kind: 'scaled-copy',
      sourcePath: 'C:/Images/photo.jpg',
      outputPath: 'C:/Images/photo-scaled.jpg',
      outputGrant: { grantId: 'output-grant', path: 'C:/Images/photo-scaled.jpg' },
      width: 640,
      height: 480,
      smoothing: 0,
      sharpening: 0,
    });
    useEditQueueStore.getState().enqueueJob({
      kind: 'cropped-copy',
      sourcePath: 'C:/Images/photo.jpg',
      outputPath: 'C:/Images/photo-cropped.jpg',
      outputGrant: { grantId: 'output-grant', path: 'C:/Images/photo-cropped.jpg' },
      cropRect: { x: 10, y: 20, width: 100, height: 80 },
      rotationDegrees: 0,
    });

    useEditQueueStore.getState().runQueue();

    await waitFor(() => {
      expect(useEditQueueStore.getState().jobs.map((job) => job.status)).toEqual([
        'failed',
        'completed',
      ]);
    });
    expect(useEditQueueStore.getState().jobs[0]).toMatchObject({
      status: 'failed',
      error: 'disk full',
    });
    expect(useEditQueueStore.getState().summary).toMatchObject({
      failedCount: 1,
      completedCount: 1,
      activeCount: 0,
    });

    if (!result.ok) throw new Error(result.error);
    useEditQueueStore.getState().retryJob(result.jobId);
    useEditQueueStore.getState().runQueue();

    await waitFor(() => {
      expect(useEditQueueStore.getState().jobs[0]).toMatchObject({
        status: 'completed',
        error: undefined,
      });
    });
    expect(saveScaledCopyMock).toHaveBeenCalledTimes(2);
  });

  it('finishes the running job correctly after clearing earlier finished jobs', async () => {
    let resolveSecondJob: (() => void) | undefined;
    saveScaledCopyMock.mockResolvedValueOnce(undefined).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveSecondJob = resolve;
        })
    );

    useEditQueueStore.getState().enqueueJob({
      kind: 'scaled-copy',
      sourcePath: 'C:/Images/photo-1.jpg',
      outputPath: 'C:/Images/photo-1-scaled.jpg',
      outputGrant: { grantId: 'output-grant', path: 'C:/Images/photo-1-scaled.jpg' },
      width: 640,
      height: 480,
      smoothing: 0,
      sharpening: 0,
    });
    useEditQueueStore.getState().enqueueJob({
      kind: 'scaled-copy',
      sourcePath: 'C:/Images/photo-2.jpg',
      outputPath: 'C:/Images/photo-2-scaled.jpg',
      outputGrant: { grantId: 'output-grant', path: 'C:/Images/photo-2-scaled.jpg' },
      width: 640,
      height: 480,
      smoothing: 0,
      sharpening: 0,
    });

    useEditQueueStore.getState().runQueue();

    await waitFor(() => {
      expect(useEditQueueStore.getState().jobs.map((job) => job.status)).toEqual([
        'completed',
        'running',
      ]);
    });

    useEditQueueStore.getState().clearFinished();
    expect(useEditQueueStore.getState().jobs).toMatchObject([
      { id: 'edit-job-2', status: 'running' },
    ]);

    resolveSecondJob?.();

    await waitFor(() => {
      expect(useEditQueueStore.getState().jobs).toMatchObject([
        { id: 'edit-job-2', status: 'completed' },
      ]);
    });
    expect(useEditQueueStore.getState().summary).toMatchObject({
      runningCount: 0,
      completedCount: 1,
      activeCount: 0,
    });
  });

  it('preserves the current job id when changing other queued or failed jobs', async () => {
    let resolveRunningJob: (() => void) | undefined;
    saveScaledCopyMock.mockRejectedValueOnce(new Error('bad source')).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveRunningJob = resolve;
        })
    );

    const failedResult = useEditQueueStore.getState().enqueueJob({
      kind: 'scaled-copy',
      sourcePath: 'C:/Images/photo-1.jpg',
      outputPath: 'C:/Images/photo-1-scaled.jpg',
      outputGrant: { grantId: 'output-grant', path: 'C:/Images/photo-1-scaled.jpg' },
      width: 640,
      height: 480,
      smoothing: 0,
      sharpening: 0,
    });
    const runningResult = useEditQueueStore.getState().enqueueJob({
      kind: 'scaled-copy',
      sourcePath: 'C:/Images/photo-2.jpg',
      outputPath: 'C:/Images/photo-2-scaled.jpg',
      outputGrant: { grantId: 'output-grant', path: 'C:/Images/photo-2-scaled.jpg' },
      width: 640,
      height: 480,
      smoothing: 0,
      sharpening: 0,
    });
    const queuedResult = useEditQueueStore.getState().enqueueJob({
      kind: 'scaled-copy',
      sourcePath: 'C:/Images/photo-3.jpg',
      outputPath: 'C:/Images/photo-3-scaled.jpg',
      outputGrant: { grantId: 'output-grant', path: 'C:/Images/photo-3-scaled.jpg' },
      width: 640,
      height: 480,
      smoothing: 0,
      sharpening: 0,
    });

    if (!failedResult.ok) throw new Error(failedResult.error);
    if (!runningResult.ok) throw new Error(runningResult.error);
    if (!queuedResult.ok) throw new Error(queuedResult.error);

    useEditQueueStore.getState().runQueue();

    await waitFor(() => {
      expect(useEditQueueStore.getState().jobs.map((job) => job.status)).toEqual([
        'failed',
        'running',
        'queued',
      ]);
    });
    expect(useEditQueueStore.getState().summary.currentJobId).toBe(runningResult.jobId);

    useEditQueueStore.getState().cancelJob(queuedResult.jobId);
    expect(useEditQueueStore.getState().summary.currentJobId).toBe(runningResult.jobId);

    useEditQueueStore.getState().retryJob(failedResult.jobId);
    expect(useEditQueueStore.getState().summary.currentJobId).toBe(runningResult.jobId);

    resolveRunningJob?.();

    await waitFor(() => {
      expect(useEditQueueStore.getState().summary.currentJobId).toBe(null);
    });
  });

  it('replaces jobs array and job items immutably across status transitions', async () => {
    let resolveJob: (() => void) | undefined;
    saveScaledCopyMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveJob = resolve;
        })
    );

    useEditQueueStore.getState().enqueueJob({
      kind: 'scaled-copy',
      sourcePath: 'C:/Images/photo.jpg',
      outputPath: 'C:/Images/photo-scaled.jpg',
      outputGrant: { grantId: 'output-grant', path: 'C:/Images/photo-scaled.jpg' },
      width: 640,
      height: 480,
      smoothing: 0,
      sharpening: 0,
    });

    const queuedJobsSnapshot = useEditQueueStore.getState().jobs;
    const queuedJobSnapshot = queuedJobsSnapshot[0];

    useEditQueueStore.getState().runQueue();
    await waitFor(() => {
      expect(useEditQueueStore.getState().jobs[0]?.status).toBe('running');
    });

    const runningJobsSnapshot = useEditQueueStore.getState().jobs;
    expect(runningJobsSnapshot).not.toBe(queuedJobsSnapshot);
    expect(runningJobsSnapshot[0]).not.toBe(queuedJobSnapshot);
    expect(queuedJobSnapshot.status).toBe('queued');

    resolveJob?.();
    await waitFor(() => {
      expect(useEditQueueStore.getState().jobs[0]?.status).toBe('completed');
    });

    expect(useEditQueueStore.getState().jobs).not.toBe(runningJobsSnapshot);
    expect(runningJobsSnapshot[0].status).toBe('running');
  });

  it('prevents an in-flight pre-reset drain loop from spawning concurrent drains after reset', async () => {
    let resolveOldJob: (() => void) | undefined;
    let resolveNewJob1: (() => void) | undefined;
    let resolveNewJob2: (() => void) | undefined;
    let activeNewJobs = 0;
    let maxConcurrentNewJobs = 0;

    saveScaledCopyMock
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveOldJob = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            activeNewJobs += 1;
            maxConcurrentNewJobs = Math.max(maxConcurrentNewJobs, activeNewJobs);
            resolveNewJob1 = () => {
              activeNewJobs -= 1;
              resolve();
            };
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            activeNewJobs += 1;
            maxConcurrentNewJobs = Math.max(maxConcurrentNewJobs, activeNewJobs);
            resolveNewJob2 = () => {
              activeNewJobs -= 1;
              resolve();
            };
          })
      );

    useEditQueueStore.getState().enqueueJob({
      kind: 'scaled-copy',
      sourcePath: 'C:/Images/old.jpg',
      outputPath: 'C:/Images/old-scaled.jpg',
      outputGrant: { grantId: 'output-grant', path: 'C:/Images/old-scaled.jpg' },
      width: 640,
      height: 480,
      smoothing: 0,
      sharpening: 0,
    });
    useEditQueueStore.getState().runQueue();
    await waitFor(() => {
      expect(useEditQueueStore.getState().jobs[0]?.status).toBe('running');
    });

    useEditQueueStore.getState().reset();
    useEditQueueStore.getState().enqueueJob({
      kind: 'scaled-copy',
      sourcePath: 'C:/Images/new-1.jpg',
      outputPath: 'C:/Images/new-1-scaled.jpg',
      outputGrant: { grantId: 'output-grant', path: 'C:/Images/new-1-scaled.jpg' },
      width: 640,
      height: 480,
      smoothing: 0,
      sharpening: 0,
    });
    useEditQueueStore.getState().enqueueJob({
      kind: 'scaled-copy',
      sourcePath: 'C:/Images/new-2.jpg',
      outputPath: 'C:/Images/new-2-scaled.jpg',
      outputGrant: { grantId: 'output-grant', path: 'C:/Images/new-2-scaled.jpg' },
      width: 640,
      height: 480,
      smoothing: 0,
      sharpening: 0,
    });
    useEditQueueStore.getState().runQueue();

    await waitFor(() => {
      expect(useEditQueueStore.getState().jobs.map((job) => job.status)).toEqual([
        'running',
        'queued',
      ]);
    });

    // Settling the pre-reset job must not start the second new job concurrently.
    resolveOldJob?.();
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
    expect(maxConcurrentNewJobs).toBe(1);
    expect(useEditQueueStore.getState().jobs.map((job) => job.status)).toEqual([
      'running',
      'queued',
    ]);

    resolveNewJob1?.();
    await waitFor(() => {
      expect(useEditQueueStore.getState().jobs.map((job) => job.status)).toEqual([
        'completed',
        'running',
      ]);
    });
    expect(maxConcurrentNewJobs).toBe(1);

    resolveNewJob2?.();
    await waitFor(() => {
      expect(useEditQueueStore.getState().jobs.map((job) => job.status)).toEqual([
        'completed',
        'completed',
      ]);
    });
  });
});
