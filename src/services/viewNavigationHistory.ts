export type HistoryViewMode = 'viewer' | 'grid' | 'compare';

export interface ViewHistoryEntry {
  viewMode: HistoryViewMode;
  imagePath: string | null;
  gridPreviewPath: string | null;
}

export interface ViewNavigationHistoryState {
  entries: ViewHistoryEntry[];
  index: number;
}

const MAX_VIEW_HISTORY_ENTRIES = 50;

export function createViewNavigationHistory(
  initialEntry?: ViewHistoryEntry
): ViewNavigationHistoryState {
  if (!initialEntry) {
    return { entries: [], index: -1 };
  }

  return {
    entries: [{ ...initialEntry }],
    index: 0,
  };
}

function areViewHistoryEntriesEqual(left: ViewHistoryEntry, right: ViewHistoryEntry): boolean {
  return (
    left.viewMode === right.viewMode &&
    left.imagePath === right.imagePath &&
    left.gridPreviewPath === right.gridPreviewPath
  );
}

export function pushViewHistory(
  state: ViewNavigationHistoryState,
  entry: ViewHistoryEntry,
  maxEntries = MAX_VIEW_HISTORY_ENTRIES
): ViewNavigationHistoryState {
  const normalizedMax = Math.max(1, Math.floor(maxEntries));
  const current =
    state.index >= 0 && state.index < state.entries.length ? state.entries[state.index] : null;
  if (current && areViewHistoryEntriesEqual(current, entry)) {
    return state;
  }

  const baseEntries = state.index >= 0 ? state.entries.slice(0, state.index + 1) : [];
  const nextEntries = [...baseEntries, { ...entry }];
  if (nextEntries.length > normalizedMax) {
    const overflow = nextEntries.length - normalizedMax;
    return {
      entries: nextEntries.slice(overflow),
      index: normalizedMax - 1,
    };
  }

  return {
    entries: nextEntries,
    index: nextEntries.length - 1,
  };
}

export function peekViewHistory(
  state: ViewNavigationHistoryState,
  direction: 'back' | 'forward'
): ViewHistoryEntry | null {
  const nextIndex = direction === 'back' ? state.index - 1 : state.index + 1;
  if (nextIndex < 0 || nextIndex >= state.entries.length) {
    return null;
  }

  return state.entries[nextIndex];
}

export function stepViewHistory(
  state: ViewNavigationHistoryState,
  direction: 'back' | 'forward'
): { nextState: ViewNavigationHistoryState; target: ViewHistoryEntry } | null {
  const nextIndex = direction === 'back' ? state.index - 1 : state.index + 1;
  if (nextIndex < 0 || nextIndex >= state.entries.length) {
    return null;
  }

  return {
    nextState: {
      entries: state.entries,
      index: nextIndex,
    },
    target: state.entries[nextIndex],
  };
}
