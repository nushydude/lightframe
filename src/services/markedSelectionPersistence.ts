import {
  MAX_MARKED_PATHS_PER_FOLDER,
  MAX_PERSISTED_MARKED_FOLDERS,
  type AppSettings,
  type PersistedMarkedFolder,
} from '../types/settings';
import { resolvePersistedFolderPath, resolvePersistedImagePath } from './folderSession';

function normalizePathKey(path: string): string {
  return resolvePersistedFolderPath(path) ?? path;
}

function sanitizeMarkedPaths(paths: string[]): string[] {
  const seen = new Set<string>();
  const sanitized: string[] = [];
  for (const path of paths) {
    const trimmedPath = path.trim();
    if (!trimmedPath) {
      continue;
    }

    const canonicalPath = resolvePersistedImagePath(trimmedPath) ?? trimmedPath;
    const normalizedPath = canonicalPath;
    if (seen.has(normalizedPath)) {
      continue;
    }

    seen.add(normalizedPath);
    sanitized.push(canonicalPath);
    if (sanitized.length >= MAX_MARKED_PATHS_PER_FOLDER) {
      break;
    }
  }

  return sanitized;
}

function selectionsEqual(left: PersistedMarkedFolder[], right: PersistedMarkedFolder[]): boolean {
  if (left.length !== right.length) {
    return false;
  }

  return left.every((folder, index) => {
    const other = right[index];
    return (
      folder.folderPath === other.folderPath &&
      folder.updatedAt === other.updatedAt &&
      folder.markedPaths.length === other.markedPaths.length &&
      folder.markedPaths.every((path, pathIndex) => path === other.markedPaths[pathIndex])
    );
  });
}

export function getPersistedMarkedPathsForFolder(
  settings: Pick<AppSettings, 'persistedMarkedFolders'>,
  folderPath: string | null
): string[] {
  const trimmedFolderPath = folderPath?.trim();
  if (!trimmedFolderPath) {
    return [];
  }

  const normalizedFolderPath = normalizePathKey(trimmedFolderPath);
  const exact = settings.persistedMarkedFolders.find(
    (folder) => folder.folderPath === trimmedFolderPath
  );
  const matches = settings.persistedMarkedFolders.filter(
    (folder) => normalizePathKey(folder.folderPath) === normalizedFolderPath
  );
  const stored = exact ?? (matches.length === 1 ? matches[0] : undefined);
  return stored ? sanitizeMarkedPaths(stored.markedPaths) : [];
}

export function updatePersistedMarkedFolders(
  settings: Pick<AppSettings, 'persistedMarkedFolders'>,
  folderPath: string | null,
  markedPaths: string[]
): PersistedMarkedFolder[] {
  const trimmedFolderPath = folderPath?.trim();
  if (!trimmedFolderPath) {
    return settings.persistedMarkedFolders;
  }

  const normalizedFolderPath = normalizePathKey(trimmedFolderPath);
  const sanitizedMarkedPaths = sanitizeMarkedPaths(markedPaths);

  // Avoid rewriting disk solely to bump `updatedAt` or reorder when the folder's
  // persisted `markedPaths` set is unchanged (even if stored at index 1..11).
  if (sanitizedMarkedPaths.length > 0) {
    const matchingEntries = settings.persistedMarkedFolders.filter(
      (folder) => normalizePathKey(folder.folderPath) === normalizedFolderPath
    );
    if (matchingEntries.length === 1) {
      const existing = matchingEntries[0];
      if (existing.markedPaths.length === sanitizedMarkedPaths.length) {
        const existingSet = new Set(existing.markedPaths);
        if (sanitizedMarkedPaths.every((path) => existingSet.has(path))) {
          return settings.persistedMarkedFolders;
        }
      }
    }
  }

  const remainingFolders = settings.persistedMarkedFolders.filter(
    (folder) => normalizePathKey(folder.folderPath) !== normalizedFolderPath
  );

  const nextFolders =
    sanitizedMarkedPaths.length === 0
      ? remainingFolders
      : [
          {
            folderPath: trimmedFolderPath,
            markedPaths: sanitizedMarkedPaths,
            updatedAt: Date.now(),
          },
          ...remainingFolders,
        ].slice(0, MAX_PERSISTED_MARKED_FOLDERS);

  return selectionsEqual(settings.persistedMarkedFolders, nextFolders)
    ? settings.persistedMarkedFolders
    : nextFolders;
}
