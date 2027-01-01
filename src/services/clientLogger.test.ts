import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import {
  MAX_CLIENT_LOG_ENTRIES,
  clearClientLogEntriesForTests,
  getClientLogEntries,
  installGlobalErrorHandlers,
  logClientError,
  logClientInfo,
  logClientWarn,
  sanitizeLogText,
} from './clientLogger';

describe('clientLogger', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-06-01T00:00:00.000Z'));
    clearClientLogEntriesForTests();
    vi.mocked(invoke).mockResolvedValue(undefined);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('redacts Windows drive paths, UNC paths, POSIX home paths, and asset URLs', () => {
    expect(sanitizeLogText('Failed opening C:\\Users\\Alice\\Pictures\\cat.jpg: denied')).toBe(
      'Failed opening [redacted-path]: denied'
    );
    expect(
      sanitizeLogText('C:\\Users\\Alice Smith\\AppData\\Local\\com.lightframe.app\\model.onnx')
    ).toBe('[redacted-path]');
    expect(sanitizeLogText('Network share \\\\nas01\\photos\\trip\\01.png failed')).toBe(
      'Network share [redacted-unc-path] failed'
    );
    expect(sanitizeLogText('POSIX /Users/alice/img.png and /home/bob/shot.jpg')).toBe(
      'POSIX [redacted-path] and [redacted-path]'
    );
    expect(
      sanitizeLogText(
        'Load failed for asset://localhost/C%3A/Users/Alice/a.jpg and http://asset.localhost/C%3A/b.jpg?v=1'
      )
    ).toBe('Load failed for [redacted-asset-url] and [redacted-asset-url]');
    expect(
      sanitizeLogText(
        'Media failed for lightframe-media://localhost/session/s1/image/i1 and http://lightframe-media.localhost/generated/previews/a.jpg?v=1'
      )
    ).toBe('Media failed for [redacted-asset-url] and [redacted-asset-url]');
    expect(
      sanitizeLogText('Failed reading \\\\?\\C:\\Users\\Alice\\My 2026 Summer Vacation\\photo.jpg')
    ).toBe('Failed reading [redacted-path]');
    expect(
      sanitizeLogText('Failed reading \\\\?\\UNC\\nas\\My Share\\album\\pic.jpg from share')
    ).toBe('Failed reading [redacted-unc-path] from share');
    expect(
      sanitizeLogText(
        'Export failed for /Users/Alice Smith/My 2026 Summer Vacation/pic.heic: eperm'
      )
    ).toBe('Export failed for [redacted-path]: eperm');
    expect(sanitizeLogText('Loaded file:///Users/alice/pic.jpg cleanly')).toBe(
      'Loaded [redacted-path] cleanly'
    );
    expect(sanitizeLogText('See https://example.com/docs/v1 for details')).toBe(
      'See https://example.com/docs/v1 for details'
    );
  });

  it('redacts real-world paths with spaces, apostrophes, parentheses, commas, dotted stems, and unquoted folders', () => {
    expect(
      sanitizeLogText('Failed to read C:\\Users\\Alice Smith\\My Photos\\my secret photo.jpg')
    ).toBe('Failed to read [redacted-path]');
    expect(sanitizeLogText("Error in C:\\Users\\Alice\\Alice's Photos\\secret.jpg")).toBe(
      'Error in [redacted-path]'
    );
    expect(sanitizeLogText('Error in /Users/Alice Smith/My Photos/my secret photo.jpg')).toBe(
      'Error in [redacted-path]'
    );
    expect(sanitizeLogText('Failed to open C:\\Users\\Alice\\My Secret Folder')).toBe(
      'Failed to open [redacted-path]'
    );
    expect(
      sanitizeLogText('Failed to open C:\\Users\\Alice\\My Secret Folder: Permission denied')
    ).toBe('Failed to open [redacted-path]: Permission denied');
    expect(sanitizeLogText("C:\\Users\\Alice\\Alice's Photos\\IMG (1).jpg")).toBe(
      '[redacted-path]'
    );
    expect(sanitizeLogText('C:\\Users\\Alice\\Vacation (2026)\\secret.jpg')).toBe(
      '[redacted-path]'
    );
    expect(sanitizeLogText('C:\\Users\\Alice\\Photos, Summer\\secret.jpg')).toBe('[redacted-path]');
    expect(sanitizeLogText('C:\\Users\\Alice\\john.doe Pictures\\secret.jpg')).toBe(
      '[redacted-path]'
    );
    expect(sanitizeLogText('C:\\Users\\Alice\\my.photo 2.jpg')).toBe('[redacted-path]');
    expect(
      sanitizeLogText('Read /Volumes/Alice Drive/Photos (2026)/pic.heic and /mnt/data/My Folder')
    ).toBe('Read [redacted-path] and [redacted-path]');
    expect(sanitizeLogText('Temp /tmp/my secret export.png failed')).toBe(
      'Temp [redacted-path] failed'
    );
    expect(sanitizeLogText("Error in 'C:\\Users\\Alice\\Alice's Photos\\secret.jpg': denied")).toBe(
      "Error in '[redacted-path]': denied"
    );
    expect(sanitizeLogText("'C:\\Users\\O'Connor\\secret.jpg'")).toBe("'[redacted-path]'");
    expect(sanitizeLogText("'C:\\Users\\Chris' Photos\\secret.jpg'")).toBe("'[redacted-path]'");
    expect(sanitizeLogText('Failed on C:\\Users\\Alice\\Mom and Dad\\Bride and Groom.jpg')).toBe(
      'Failed on [redacted-path]'
    );
    expect(sanitizeLogText('Failed on C:\\Users\\Alice\\Trip to Paris.jpg with code 5')).toBe(
      'Failed on [redacted-path] with code 5'
    );
  });

  it('redacts pathological spaced and single-quoted inputs in linear time', () => {
    const longSpaced = `Failed on C:\\a ${'word '.repeat(3000)}end`;
    const startedSpaced = performance.now();
    const scrubbedSpaced = sanitizeLogText(longSpaced);
    const elapsedSpaced = performance.now() - startedSpaced;
    expect(scrubbedSpaced).toBe('Failed on [redacted-path]');
    expect(elapsedSpaced).toBeLessThan(100);

    const longQuotes = `'C:\\Users\\Alice\\a'${"'".repeat(5000)}`;
    const startedQuotes = performance.now();
    const scrubbedQuotes = sanitizeLogText(longQuotes);
    const elapsedQuotes = performance.now() - startedQuotes;
    expect(scrubbedQuotes).not.toContain('Alice');
    expect(elapsedQuotes).toBeLessThan(100);
  });

  it('keeps a bounded ring buffer of 150 entries', () => {
    for (let index = 0; index < MAX_CLIENT_LOG_ENTRIES + 25; index += 1) {
      logClientInfo('TestSource', `Event ${index}`);
    }

    const entries = getClientLogEntries();
    expect(entries).toHaveLength(MAX_CLIENT_LOG_ENTRIES);
    expect(entries[0]?.message).toBe('Event 25');
    expect(entries[entries.length - 1]?.message).toBe(`Event ${MAX_CLIENT_LOG_ENTRIES + 24}`);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('forwards error and warn entries with 2s deduplication and 20-per-10s rate limit', () => {
    logClientWarn('Viewer', 'Same warning');
    logClientWarn('Viewer', 'Same warning');
    expect(invoke).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(2100);
    logClientWarn('Viewer', 'Same warning');
    expect(invoke).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(10_500);
    for (let index = 0; index < 25; index += 1) {
      logClientError('Batch', new Error(`Failure ${index} at C:\\Users\\Alice\\${index}.jpg`));
    }
    // 2 earlier forwards + 20 in current 10s window = 22 total
    expect(invoke).toHaveBeenCalledTimes(22);
    expect(vi.mocked(invoke).mock.calls[2]).toEqual([
      'log_client_event',
      {
        level: 'error',
        source: 'Batch',
        message: 'Failure 0 at [redacted-path]',
        context: expect.any(String),
      },
    ]);
  });

  it('swallows IPC transport errors safely without throwing or looping', async () => {
    vi.mocked(invoke).mockRejectedValueOnce(new Error('backend offline'));
    const entry = logClientError('Test', new Error('boom'));
    expect(entry.message).toBe('boom');
    await Promise.resolve();
    expect(getClientLogEntries()).toHaveLength(1);
  });

  it('captures global window error and unhandledrejection events until cleaned up', () => {
    const cleanup = installGlobalErrorHandlers();

    window.dispatchEvent(
      new ErrorEvent('error', {
        message: 'Uncaught failure in C:\\Users\\Alice\\app.tsx',
        error: new Error('Boom at C:\\Users\\Alice\\photo.jpg'),
        filename: 'C:\\Users\\Alice\\app.tsx',
        lineno: 12,
        colno: 4,
      })
    );

    const rejectionEvent = new Event('unhandledrejection') as PromiseRejectionEvent;
    Object.defineProperty(rejectionEvent, 'reason', {
      value: new Error('Async fail /Users/alice/test.png'),
    });
    window.dispatchEvent(rejectionEvent);

    const entries = getClientLogEntries();
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({
      level: 'error',
      source: 'window.error',
      message: 'Boom at [redacted-path]',
    });
    expect(entries[1]).toMatchObject({
      level: 'error',
      source: 'window.unhandledrejection',
      message: 'Async fail [redacted-path]',
    });

    cleanup();

    window.dispatchEvent(new ErrorEvent('error', { message: 'Ignored after cleanup' }));
    expect(getClientLogEntries()).toHaveLength(2);
  });
});
