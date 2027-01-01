import { beforeEach, describe, expect, it, vi } from 'vitest';
import { registerSession } from './folderSession';
import { DEFAULT_SETTINGS } from '../types/settings';
import {
  getPersistedMarkedPathsForFolder,
  updatePersistedMarkedFolders,
} from './markedSelectionPersistence';

describe('markedSelectionPersistence', () => {
  beforeEach(() => {
    registerSession({ sessionId: 'empty', folderPath: '', images: [] });
  });
  it('restores legacy Windows folder and mark aliases only against authorized images', () => {
    const path = 'C:\\Photos\\Bird.png';
    registerSession({
      sessionId: 'windows',
      folderPath: 'C:\\Photos',
      images: [
        {
          image_id: 'bird',
          session_id: 'windows',
          path,
          file_name: 'Bird.png',
          extension: 'png',
          size_bytes: 1,
          modified_at: null,
        },
      ],
    });
    const settings = {
      ...DEFAULT_SETTINGS,
      persistedMarkedFolders: [
        { folderPath: 'c:/PHOTOS', markedPaths: ['c:/photos/BIRD.PNG'], updatedAt: 1 },
      ],
    };
    expect(getPersistedMarkedPathsForFolder(settings, 'C:\\Photos')).toEqual([path]);
    expect(updatePersistedMarkedFolders(settings, 'C:\\Photos', [path])).toHaveLength(1);
  });
  it('prefers an exact folder record over legacy aliases and preserves Unix distinctions', () => {
    const paths = [
      '/photos/A.png',
      '/photos/a.png',
      '/photos/album\\photo.png',
      '/photos/album/photo.png',
    ];
    registerSession({
      sessionId: 'unix',
      folderPath: '/photos',
      images: paths.map((path, index) => ({
        image_id: `id-${index}`,
        session_id: 'unix',
        path,
        file_name: path,
        extension: 'png',
        size_bytes: 1,
        modified_at: null,
      })),
    });
    const settings = {
      ...DEFAULT_SETTINGS,
      persistedMarkedFolders: [{ folderPath: '/photos', markedPaths: paths, updatedAt: 1 }],
    };
    expect(getPersistedMarkedPathsForFolder(settings, '/photos')).toEqual(paths);
    expect(getPersistedMarkedPathsForFolder(settings, '/PHOTOS')).toEqual([]);
  });
  it('returns persisted marks for the matching folder', () => {
    const settings = {
      ...DEFAULT_SETTINGS,
      persistedMarkedFolders: [
        {
          folderPath: 'C:/Images',
          markedPaths: ['C:/Images/a.jpg', 'C:/Images/b.jpg'],
          updatedAt: 1,
        },
      ],
    };

    expect(getPersistedMarkedPathsForFolder(settings, 'C:/Images')).toEqual([
      'C:/Images/a.jpg',
      'C:/Images/b.jpg',
    ]);
    expect(getPersistedMarkedPathsForFolder(settings, 'c:/Images')).toEqual([]);
    expect(getPersistedMarkedPathsForFolder(settings, 'C:\\Images')).toEqual([]);
  });
  it('uses an exact Windows folder record before an older alias record', () => {
    const path = 'C:/Photos/Bird.png';
    registerSession({
      sessionId: 'windows',
      folderPath: 'C:/Photos',
      images: [
        {
          image_id: 'bird',
          session_id: 'windows',
          path,
          file_name: 'Bird.png',
          extension: 'png',
          size_bytes: 1,
          modified_at: null,
        },
      ],
    });
    const settings = {
      ...DEFAULT_SETTINGS,
      persistedMarkedFolders: [
        { folderPath: 'c:\\PHOTOS', markedPaths: [], updatedAt: 2 },
        { folderPath: 'C:/Photos', markedPaths: [path], updatedAt: 1 },
      ],
    };
    expect(getPersistedMarkedPathsForFolder(settings, 'C:/Photos')).toEqual([path]);
  });

  it('stores a deduplicated marked selection for the active folder', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1234);
    const settings = { ...DEFAULT_SETTINGS, persistedMarkedFolders: [] };

    expect(
      updatePersistedMarkedFolders(settings, 'C:/Images', [
        'C:/Images/a.jpg',
        'c:\\images\\A.jpg',
        'C:/Images/b.jpg',
      ])
    ).toEqual([
      {
        folderPath: 'C:/Images',
        markedPaths: ['C:/Images/a.jpg', 'c:\\images\\A.jpg', 'C:/Images/b.jpg'],
        updatedAt: 1234,
      },
    ]);
  });

  it('removes the persisted entry when the folder no longer has marks', () => {
    const settings = {
      ...DEFAULT_SETTINGS,
      persistedMarkedFolders: [
        {
          folderPath: 'C:/Images',
          markedPaths: ['C:/Images/a.jpg'],
          updatedAt: 1,
        },
      ],
    };

    expect(updatePersistedMarkedFolders(settings, 'C:/Images', [])).toEqual([]);
  });

  it('returns the same selection array when nothing changed', () => {
    const settings = {
      ...DEFAULT_SETTINGS,
      persistedMarkedFolders: [
        {
          folderPath: 'C:/Images',
          markedPaths: ['C:/Images/a.jpg'],
          updatedAt: 1,
        },
      ],
    };

    expect(updatePersistedMarkedFolders(settings, 'C:/Images', ['C:/Images/a.jpg'])).toBe(
      settings.persistedMarkedFolders
    );
  });

  it('does not rewrite or bump updatedAt when an unchanged folder is at index 1..11', () => {
    const settings = {
      ...DEFAULT_SETTINGS,
      persistedMarkedFolders: [
        {
          folderPath: 'C:/Recent',
          markedPaths: ['C:/Recent/r.jpg'],
          updatedAt: 20,
        },
        {
          folderPath: 'C:/Older',
          markedPaths: ['C:/Older/a.jpg', 'C:/Older/b.jpg'],
          updatedAt: 10,
        },
      ],
    };

    expect(
      updatePersistedMarkedFolders(settings, 'C:/Older', ['C:/Older/b.jpg', 'C:/Older/a.jpg'])
    ).toBe(settings.persistedMarkedFolders);
  });
});
