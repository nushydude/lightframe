import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { EditQueuePanel } from './EditQueuePanel';
import { useEditQueueStore } from '../state/editQueueStore';

describe('EditQueuePanel', () => {
  beforeEach(() => {
    useEditQueueStore.getState().reset();
  });

  it('allocates extra vertical space for failed jobs with long multi-line error messages', () => {
    const longError =
      'Failed to save output file because the destination directory is read-only or locked by another application process.';

    useEditQueueStore.setState({
      jobs: [
        {
          id: 'job-1',
          kind: 'scaled-copy',
          sourcePath: 'C:/Images/first.jpg',
          sourceReference: { sessionId: 'session-1', imageId: 'img-1' },
          outputPath: 'C:/Images/first-scaled.jpg',
          outputGrant: { grantId: 'g1', path: 'C:/Images/first-scaled.jpg' },
          width: 1200,
          height: 800,
          smoothing: 0,
          sharpening: 0,
          status: 'failed',
          error: longError,
          createdAt: 1,
        },
        {
          id: 'job-2',
          kind: 'scaled-copy',
          sourcePath: 'C:/Images/second.jpg',
          sourceReference: { sessionId: 'session-1', imageId: 'img-2' },
          outputPath: 'C:/Images/second-scaled.jpg',
          outputGrant: { grantId: 'g2', path: 'C:/Images/second-scaled.jpg' },
          width: 800,
          height: 600,
          smoothing: 0,
          sharpening: 0,
          status: 'queued',
          createdAt: 2,
        },
      ],
      jobsVersion: 1,
      summary: {
        totalCount: 2,
        queuedCount: 1,
        runningCount: 0,
        completedCount: 0,
        failedCount: 1,
        canceledCount: 0,
        activeCount: 1,
        finishedCount: 1,
        currentJobId: null,
      },
      isRunning: false,
    });

    const { container } = render(<EditQueuePanel />);

    expect(screen.getByText(longError)).toBeInTheDocument();
    const rows = Array.from(container.querySelectorAll<HTMLDivElement>('.edit-queue-virtual-row'));
    expect(rows).toHaveLength(2);

    const firstTop = Number(/translateY\((\d+)px\)/.exec(rows[0].style.transform)?.[1] ?? -1);
    const secondTop = Number(/translateY\((\d+)px\)/.exec(rows[1].style.transform)?.[1] ?? -1);

    expect(firstTop).toBe(0);
    // Must exceed the old fixed 78px slot height so multi-line errors do not overlap the next row
    expect(secondTop).toBeGreaterThan(78);
  });
});
