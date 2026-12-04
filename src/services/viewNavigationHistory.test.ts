import { describe, expect, it } from 'vitest';
import {
  createViewNavigationHistory,
  peekViewHistory,
  pushViewHistory,
  stepViewHistory,
  type ViewHistoryEntry,
} from './viewNavigationHistory';

const viewerA: ViewHistoryEntry = {
  viewMode: 'viewer',
  imagePath: 'C:/images/a.jpg',
  gridPreviewPath: null,
};

const gridA: ViewHistoryEntry = {
  viewMode: 'grid',
  imagePath: 'C:/images/a.jpg',
  gridPreviewPath: null,
};

const previewB: ViewHistoryEntry = {
  viewMode: 'grid',
  imagePath: 'C:/images/b.jpg',
  gridPreviewPath: 'C:/images/b.jpg',
};

const viewerB: ViewHistoryEntry = {
  viewMode: 'viewer',
  imagePath: 'C:/images/b.jpg',
  gridPreviewPath: null,
};

describe('viewNavigationHistory', () => {
  it('starts empty by default and supports an optional initial entry', () => {
    const empty = createViewNavigationHistory();
    expect(empty).toEqual({ entries: [], index: -1 });
    expect(peekViewHistory(empty, 'back')).toBeNull();
    expect(peekViewHistory(empty, 'forward')).toBeNull();
    expect(stepViewHistory(empty, 'back')).toBeNull();

    const seeded = createViewNavigationHistory(viewerA);
    expect(seeded).toEqual({ entries: [viewerA], index: 0 });
    expect(stepViewHistory(seeded, 'back')).toBeNull();
    expect(stepViewHistory(seeded, 'forward')).toBeNull();
  });

  it('pushes entries, deduplicates consecutive identical entries, and steps back/forward', () => {
    let history = createViewNavigationHistory(viewerA);
    history = pushViewHistory(history, viewerA);
    expect(history.entries).toHaveLength(1);

    history = pushViewHistory(history, gridA);
    history = pushViewHistory(history, previewB);
    expect(history.entries).toEqual([viewerA, gridA, previewB]);
    expect(history.index).toBe(2);

    expect(peekViewHistory(history, 'back')).toEqual(gridA);
    const backOne = stepViewHistory(history, 'back');
    expect(backOne?.target).toEqual(gridA);
    expect(backOne?.nextState.index).toBe(1);

    const backTwo = stepViewHistory(backOne!.nextState, 'back');
    expect(backTwo?.target).toEqual(viewerA);
    expect(backTwo?.nextState.index).toBe(0);
    expect(stepViewHistory(backTwo!.nextState, 'back')).toBeNull();

    const forwardOne = stepViewHistory(backTwo!.nextState, 'forward');
    expect(forwardOne?.target).toEqual(gridA);
    expect(forwardOne?.nextState.index).toBe(1);
  });

  it('truncates forward history when pushing a new branch after stepping back', () => {
    let history = createViewNavigationHistory(viewerA);
    history = pushViewHistory(history, gridA);
    history = pushViewHistory(history, previewB);

    const steppedBack = stepViewHistory(history, 'back')!.nextState;
    const branched = pushViewHistory(steppedBack, viewerB);

    expect(branched.entries).toEqual([viewerA, gridA, viewerB]);
    expect(branched.index).toBe(2);
    expect(stepViewHistory(branched, 'forward')).toBeNull();
  });

  it('evicts the oldest entries when exceeding maxEntries', () => {
    let history = createViewNavigationHistory();
    for (let i = 0; i < 6; i += 1) {
      history = pushViewHistory(
        history,
        {
          viewMode: i % 2 === 0 ? 'viewer' : 'grid',
          imagePath: `C:/images/${i}.jpg`,
          gridPreviewPath: null,
        },
        4
      );
    }

    expect(history.entries).toHaveLength(4);
    expect(history.index).toBe(3);
    expect(history.entries[0].imagePath).toBe('C:/images/2.jpg');
    expect(history.entries[3].imagePath).toBe('C:/images/5.jpg');
  });
});
