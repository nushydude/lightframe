import { describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { registerSession } from './folderSession';
import {
  acquireSlideshowDisplayInhibition,
  getAnimationFrame,
  getImageCaption,
  getParentFolder,
  releaseSlideshowDisplayInhibition,
  revealFolderInFileManager,
  setWebviewMemoryUsageTarget,
  updateRecentFoldersJumpList,
} from './tauriCommands';

describe('tauriCommands path helpers', () => {
  it('preserves Windows drive roots when extracting a parent folder', () => {
    expect(getParentFolder('C:\\photo.jpg')).toBe('C:\\');
  });

  it('preserves POSIX roots when extracting a parent folder', () => {
    expect(getParentFolder('/photo.jpg')).toBe('/');
  });

  it('preserves UNC share roots when extracting a parent folder', () => {
    expect(getParentFolder('\\\\server\\share\\photo.jpg')).toBe('\\\\server\\share');
  });
});

describe('tauriCommands caption wrapper', () => {
  it('requests a same-basename image caption', async () => {
    registerSession({
      sessionId: 'session',
      folderPath: 'C:/Images',
      images: [
        {
          image_id: 'image',
          session_id: 'session',
          path: 'C:/Images/photo.png',
          file_name: 'photo.png',
          extension: 'png',
          size_bytes: 1,
          modified_at: null,
        },
      ],
    });
    vi.mocked(invoke).mockResolvedValue({
      text: 'portrait, soft light',
      sidecar_path: 'C:/Images/photo.txt',
      extension: 'txt',
    });

    await expect(getImageCaption('C:/Images/photo.png')).resolves.toMatchObject({
      text: 'portrait, soft light',
    });

    expect(vi.mocked(invoke).mock.calls[vi.mocked(invoke).mock.calls.length - 1]).toEqual([
      'get_image_caption',
      {
        sessionId: 'session',
        imageId: 'image',
        request: {
          requestId: expect.any(String),
          priority: 'current-metadata',
          generationToken: undefined,
        },
      },
    ]);
  });
});

describe('tauriCommands display inhibition wrappers', () => {
  it('invoke the native acquire and release commands', async () => {
    vi.mocked(invoke).mockResolvedValue(undefined);

    await acquireSlideshowDisplayInhibition();
    await releaseSlideshowDisplayInhibition();

    expect(vi.mocked(invoke).mock.calls.slice(-2)).toEqual([
      ['acquire_slideshow_display_inhibition'],
      ['release_slideshow_display_inhibition'],
    ]);
  });
});

describe('tauriCommands recent folder wrappers', () => {
  it('updates the native Jump List using the persisted folder shape', async () => {
    vi.mocked(invoke).mockResolvedValue(['C:/Removed']);

    await expect(
      updateRecentFoldersJumpList([{ path: 'C:/Images', label: 'Images', openedAt: 123 }])
    ).resolves.toEqual(['C:/Removed']);

    expect(vi.mocked(invoke).mock.calls[vi.mocked(invoke).mock.calls.length - 1]).toEqual([
      'update_recent_folders_jump_list',
      {
        recentFolders: [{ path: 'C:/Images', label: 'Images', opened_at: 123 }],
      },
    ]);
  });
});

describe('tauriCommands memory target and animation frame cache wrappers', () => {
  it('invokes set_webview_memory_usage_target and converts cached animation frames', async () => {
    registerSession({
      sessionId: 'anim-session',
      folderPath: 'C:/Images',
      images: [
        {
          image_id: 'anim-img',
          session_id: 'anim-session',
          path: 'C:/Images/anim.gif',
          file_name: 'anim.gif',
          extension: 'gif',
          size_bytes: 100,
          modified_at: null,
        },
      ],
    });
    vi.mocked(invoke).mockResolvedValueOnce(undefined).mockResolvedValueOnce({
      file_path: 'C:/cache/animation-frames/frame-0.png',
      cache_key: 'k0',
    });

    await setWebviewMemoryUsageTarget('low');
    expect(vi.mocked(invoke)).toHaveBeenLastCalledWith('set_webview_memory_usage_target', {
      target: 'low',
    });

    const url = await getAnimationFrame('C:/Images/anim.gif', 0);
    expect(vi.mocked(invoke)).toHaveBeenLastCalledWith('get_animation_frame', {
      sessionId: 'anim-session',
      imageId: 'anim-img',
      frameIndex: 0,
    });
    expect(url).toContain('frame-0.png');
    expect(url).toContain('v=k0');
  });
});

describe('tauriCommands file manager wrappers', () => {
  it('invokes reveal_folder with the active sessionId', async () => {
    registerSession({
      sessionId: 'folder-session',
      folderPath: 'C:/Images',
      images: [],
    });
    vi.mocked(invoke).mockResolvedValueOnce(undefined);

    await revealFolderInFileManager('C:/Images');

    expect(vi.mocked(invoke)).toHaveBeenLastCalledWith('reveal_folder', {
      sessionId: 'folder-session',
    });
  });
});
