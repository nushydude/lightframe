import { describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { registerSession } from './folderSession';
import {
  acquireSlideshowDisplayInhibition,
  convertFileSrc,
  generatedImageAssetToUrl,
  getAnimationFrame,
  getDiagnosticsLogs,
  getImageCaption,
  getParentFolder,
  logClientEvent,
  openLogsFolder,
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
    expect(url).toBe('lightframe-media://localhost/generated/animation-frames/frame-0.png?v=k0');
  });

  it('builds session-scoped lightframe-media URLs and rejects unauthorized paths', () => {
    registerSession({
      sessionId: 'media-session-1',
      folderPath: 'C:/Photos',
      images: [
        {
          image_id: 'img-42',
          session_id: 'media-session-1',
          path: 'C:/Photos/cat.jpg',
          file_name: 'cat.jpg',
          extension: 'jpg',
          size_bytes: 512,
          modified_at: null,
        },
      ],
    });

    expect(convertFileSrc('C:/Photos/cat.jpg')).toBe(
      'lightframe-media://localhost/session/media-session-1/image/img-42'
    );
    expect(() => convertFileSrc('C:/Windows/System32/secret.jpg')).toThrow();

    expect(
      generatedImageAssetToUrl({
        file_path: 'C:/cache/thumbnails/thumb-1.jpg',
        cache_key: 'hash1',
        media_path: 'generated/thumbnails/thumb-1.jpg',
      })
    ).toBe('lightframe-media://localhost/generated/thumbnails/thumb-1.jpg?v=hash1');

    expect(
      generatedImageAssetToUrl({
        file_path: 'C:/Temp/lightframe-generated-assets/fallback-1.jpg',
        cache_key: 'hash2',
      })
    ).toBe('lightframe-media://localhost/generated/temp-fallback/fallback-1.jpg?v=hash2');

    expect(() =>
      generatedImageAssetToUrl({
        file_path: 'C:/Windows/System32/drivers/etc/hosts',
        cache_key: 'bad',
      })
    ).toThrow(/outside allowed media cache buckets/);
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

describe('tauriCommands logging and diagnostics wrappers', () => {
  it('invokes log_client_event with explicit context null fallback', async () => {
    vi.mocked(invoke).mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);

    await logClientEvent({
      level: 'error',
      source: 'ErrorBoundary',
      message: 'Something broke',
    });
    expect(vi.mocked(invoke)).toHaveBeenLastCalledWith('log_client_event', {
      level: 'error',
      source: 'ErrorBoundary',
      message: 'Something broke',
      context: null,
    });

    await logClientEvent({
      level: 'warn',
      source: 'window.error',
      message: 'Warn text',
      context: 'at stack:1:1',
    });
    expect(vi.mocked(invoke)).toHaveBeenLastCalledWith('log_client_event', {
      level: 'warn',
      source: 'window.error',
      message: 'Warn text',
      context: 'at stack:1:1',
    });
  });

  it('invokes get_diagnostics_logs and open_logs_folder', async () => {
    const payload = {
      logDir: 'logs',
      recentLines: ['[INFO] started'],
      lastPanic: null,
      settingsQuarantineNotice: null,
    };
    vi.mocked(invoke).mockResolvedValueOnce(payload).mockResolvedValueOnce(undefined);

    await expect(getDiagnosticsLogs(50)).resolves.toEqual(payload);
    expect(vi.mocked(invoke)).toHaveBeenLastCalledWith('get_diagnostics_logs', { maxLines: 50 });

    await openLogsFolder();
    expect(vi.mocked(invoke)).toHaveBeenLastCalledWith('open_logs_folder');
  });
});
