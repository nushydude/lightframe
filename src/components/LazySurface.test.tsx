import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { clearClientLogEntriesForTests, getClientLogEntries } from '../services/clientLogger';
import { LazySurface } from './LazySurface';

function LoadedSurface() {
  return <div>loaded surface</div>;
}

describe('LazySurface', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearClientLogEntriesForTests();
    vi.mocked(invoke).mockResolvedValue(undefined);
  });

  it('shows a recoverable alert and retries a rejected import while logging to clientLogger', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const loader = vi
      .fn()
      .mockRejectedValueOnce(new Error('chunk unavailable'))
      .mockResolvedValue({ default: LoadedSurface });
    render(<LazySurface label="Settings" loader={loader} props={{}} />);

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load Settings.');
    expect(getClientLogEntries()).toEqual([
      expect.objectContaining({
        level: 'error',
        source: 'LazySurface:Settings',
        message: 'chunk unavailable',
      }),
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('loaded surface')).toBeInTheDocument();
    expect(loader).toHaveBeenCalledTimes(2);
    vi.restoreAllMocks();
  });

  it('opens and closes repeatedly without reusing a failed surface state', async () => {
    const loader = vi.fn().mockResolvedValue({ default: LoadedSurface });
    const first = render(<LazySurface label="Contact sheet" loader={loader} props={{}} />);
    expect(await screen.findByText('loaded surface')).toBeInTheDocument();
    first.unmount();

    render(<LazySurface label="Contact sheet" loader={loader} props={{}} />);
    expect(await screen.findByText('loaded surface')).toBeInTheDocument();
    expect(loader).toHaveBeenCalledTimes(2);
  });
});
