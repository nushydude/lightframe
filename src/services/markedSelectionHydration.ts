import { useSyncExternalStore } from 'react';

const unhydratedFolderKeys = new Set<string>();
const listeners = new Set<() => void>();

function normalizeHydrationFolderKey(folderPath: string | null | undefined): string | null {
  const trimmed = folderPath?.trim();
  if (!trimmed) {
    return null;
  }

  return /^[a-z]:[\\/]|^\\\\/i.test(trimmed) ? trimmed.replace(/\\/g, '/').toLowerCase() : trimmed;
}

function emitChange() {
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function beginMarkedSelectionHydration(folderPath: string) {
  const key = normalizeHydrationFolderKey(folderPath);
  if (!key) {
    return;
  }
  if (unhydratedFolderKeys.size === 1 && unhydratedFolderKeys.has(key)) {
    return;
  }

  unhydratedFolderKeys.clear();
  unhydratedFolderKeys.add(key);
  emitChange();
}

export function completeMarkedSelectionHydration(folderPath: string) {
  const key = normalizeHydrationFolderKey(folderPath);
  if (!key || !unhydratedFolderKeys.delete(key)) {
    return;
  }

  emitChange();
}

export function clearMarkedSelectionHydration(folderPath?: string | null) {
  if (folderPath !== undefined) {
    const key = normalizeHydrationFolderKey(folderPath);
    if (!key || !unhydratedFolderKeys.delete(key)) {
      return;
    }
    emitChange();
    return;
  }

  if (unhydratedFolderKeys.size === 0) {
    return;
  }

  unhydratedFolderKeys.clear();
  emitChange();
}

export function isMarkedSelectionHydrated(folderPath: string | null | undefined): boolean {
  const key = normalizeHydrationFolderKey(folderPath);
  return key ? !unhydratedFolderKeys.has(key) : true;
}

export function useMarkedSelectionHydrated(folderPath: string | null | undefined): boolean {
  return useSyncExternalStore(
    subscribe,
    () => isMarkedSelectionHydrated(folderPath),
    () => true
  );
}

export function resetMarkedSelectionHydrationForTests() {
  if (unhydratedFolderKeys.size === 0) {
    return;
  }

  unhydratedFolderKeys.clear();
  emitChange();
}
