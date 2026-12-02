import { act, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UpdateNotification } from './UpdateNotification';
import { useSettingsStore } from '../state/settingsStore';
import { DEFAULT_SETTINGS } from '../types/settings';
const mocks = vi.hoisted(() => ({ check: vi.fn(), relaunch: vi.fn() }));
vi.mock('../services/updateService', () => ({
  checkUpdateChannel: mocks.check,
  updateChannelLabel: (channel: string) => channel,
}));
vi.mock('@tauri-apps/plugin-process', () => ({ relaunch: mocks.relaunch }));
beforeEach(() => {
  vi.clearAllMocks();
  useSettingsStore.setState({ settings: DEFAULT_SETTINGS, isLoaded: true });
});
afterEach(() => {
  vi.useRealTimers();
});
describe('update availability handles', () => {
  it.each(['stable', 'preview'] as const)(
    'closes a positive %s check after copying metadata',
    async (channel) => {
      const close = vi.fn(async () => undefined);
      mocks.check.mockResolvedValue({ version: '9.0.0', body: '', close });
      useSettingsStore.setState({ settings: { ...DEFAULT_SETTINGS, updateChannel: channel } });
      render(<UpdateNotification initialCheckDelayMs={0} />);
      await waitFor(() => expect(close).toHaveBeenCalledTimes(1));
      expect(screen.getByText(/9.0.0/)).toBeInTheDocument();
    }
  );
  it('closes a positive result that arrives after its consumer is cancelled', async () => {
    let finish!: (value: unknown) => void;
    mocks.check.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    const close = vi.fn(async () => undefined);
    const { unmount } = render(<UpdateNotification initialCheckDelayMs={0} />);
    await waitFor(() => expect(mocks.check).toHaveBeenCalledTimes(1));
    unmount();
    await act(async () => {
      finish({ version: '9.0.0', close });
    });
    expect(close).toHaveBeenCalledTimes(1);
  });
  it('defers the initial update check and cancels it if unmounted before the delay', async () => {
    vi.useFakeTimers();
    mocks.check.mockResolvedValue(null);

    const { unmount } = render(<UpdateNotification />);
    expect(mocks.check).not.toHaveBeenCalled();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(7999);
    });
    expect(mocks.check).not.toHaveBeenCalled();

    unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(mocks.check).not.toHaveBeenCalled();

    render(<UpdateNotification />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(8000);
    });
    expect(mocks.check).toHaveBeenCalledTimes(1);
  });
});
