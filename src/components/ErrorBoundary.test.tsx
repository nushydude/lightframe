import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { ErrorBoundary } from './ErrorBoundary';
import { clearClientLogEntriesForTests, getClientLogEntries } from '../services/clientLogger';
import { useSettingsStore } from '../state/settingsStore';

function ThrowingComponent(): never {
  throw new Error('Render crash at C:\\Users\\Alice\\Pictures\\secret.jpg');
}

describe('ErrorBoundary', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearClientLogEntriesForTests();
    vi.mocked(invoke).mockResolvedValue(undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('logs caught errors to clientLogger and copies a sanitized crash report', async () => {
    useSettingsStore.setState({
      loadStatus: 'error',
      loadError: 'Failed reading C:\\Users\\Alice\\settings.json',
    });

    render(
      <ErrorBoundary>
        <ThrowingComponent />
      </ErrorBoundary>
    );

    expect(screen.getByText('Something went wrong.')).toBeInTheDocument();
    expect(screen.getByText('Render crash at [redacted-path]')).toBeInTheDocument();

    const entries = getClientLogEntries();
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      level: 'error',
      source: 'ErrorBoundary',
      message: 'Render crash at [redacted-path]',
    });

    fireEvent.click(screen.getByRole('button', { name: 'Copy Crash Report' }));

    await waitFor(() => {
      expect(screen.getByRole('status')).toHaveTextContent('Crash report copied');
    });

    const writeText = vi.mocked(navigator.clipboard.writeText);
    expect(writeText).toHaveBeenCalledTimes(1);
    const reportText = writeText.mock.calls[0]?.[0] ?? '';
    expect(reportText).toContain('LightFrame Crash Report');
    expect(reportText).toContain('Render crash at [redacted-path]');
    expect(reportText).toContain('Failed reading [redacted-path]');
    expect(reportText).not.toContain('C:\\Users\\Alice');
  });
});
