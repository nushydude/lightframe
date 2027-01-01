import { act, fireEvent, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useAnimationPlayback } from './useAnimationPlayback';
import { useViewerStore } from '../state/viewerStore';

const mockGetAnimationInfo = vi.fn();
const mockGetAnimationFrame = vi.fn();

vi.mock('../services/tauriCommands', () => ({
  getAnimationInfo: (...args: unknown[]) => mockGetAnimationInfo(...args),
  getAnimationFrame: (...args: unknown[]) => mockGetAnimationFrame(...args),
}));

describe('useAnimationPlayback', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useViewerStore.setState({
      showSettings: false,
      showCommandPalette: false,
      isCropMode: false,
      viewMode: 'viewer',
    });
  });

  it('does not update state or throw when unmounted while getAnimationFrame is pending', async () => {
    mockGetAnimationInfo.mockResolvedValue({
      isAnimated: true,
      frameCount: 4,
      durationsMs: [100, 100, 100, 100],
    });
    let resolveFrame!: (value: string) => void;
    mockGetAnimationFrame.mockReturnValue(
      new Promise<string>((resolve) => {
        resolveFrame = resolve;
      })
    );

    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { result, unmount } = renderHook(({ path }) => useAnimationPlayback(path), {
      initialProps: { path: 'C:/photos/anim.gif' as string | null },
    });

    await waitFor(() => expect(result.current.isAnimated).toBe(true));

    act(() => {
      result.current.togglePlayPause();
    });
    expect(mockGetAnimationFrame).toHaveBeenCalledWith('C:/photos/anim.gif', 0);

    unmount();

    await act(async () => {
      resolveFrame('data:image/png;base64,AAA=');
      await Promise.resolve();
    });

    expect(errorSpy).not.toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it('immediately resets pausedFrameSrc and isPlaying on the first render after filePath changes', async () => {
    mockGetAnimationInfo.mockResolvedValue({
      isAnimated: true,
      frameCount: 3,
      durationsMs: [100, 100, 100],
    });
    mockGetAnimationFrame.mockResolvedValue('data:image/png;base64,FRAME0');

    const observedStates: Array<{
      path: string | null;
      isPlaying: boolean;
      pausedFrameSrc: string | null;
      isAnimated: boolean;
    }> = [];

    const { result, rerender } = renderHook(
      ({ path }) => {
        const state = useAnimationPlayback(path);
        observedStates.push({
          path,
          isPlaying: state.isPlaying,
          pausedFrameSrc: state.pausedFrameSrc,
          isAnimated: state.isAnimated,
        });
        return state;
      },
      { initialProps: { path: 'C:/photos/anim.gif' as string | null } }
    );

    await waitFor(() => expect(result.current.isAnimated).toBe(true));

    act(() => {
      result.current.togglePlayPause();
    });
    await waitFor(() => expect(result.current.pausedFrameSrc).toBe('data:image/png;base64,FRAME0'));

    observedStates.length = 0;
    rerender({ path: 'C:/photos/next.jpg' });

    // The very first render with the new filePath must not expose the previous paused frame.
    expect(observedStates[0]).toEqual({
      path: 'C:/photos/next.jpg',
      isPlaying: true,
      pausedFrameSrc: null,
      isAnimated: false,
    });
  });

  it('steps frames with , and . in viewer mode, and ignores them in inputs or modal/non-viewer modes', async () => {
    mockGetAnimationInfo.mockResolvedValue({
      isAnimated: true,
      frameCount: 3,
      durationsMs: [100, 100, 100],
    });
    mockGetAnimationFrame.mockResolvedValue('data:image/png;base64,STEP');

    const { result } = renderHook(() => useAnimationPlayback('C:/photos/anim.gif'));
    await waitFor(() => expect(result.current.isAnimated).toBe(true));

    // Active single viewer: '.' steps forward, ',' steps backward
    act(() => {
      fireEvent.keyDown(window, { key: '.' });
    });
    expect(result.current.currentFrame).toBe(1);
    expect(result.current.isPlaying).toBe(false);

    act(() => {
      fireEvent.keyDown(window, { key: ',' });
    });
    expect(result.current.currentFrame).toBe(0);

    // Input focused: ignored
    const input = document.createElement('input');
    document.body.appendChild(input);
    act(() => {
      fireEvent.keyDown(input, { key: '.' });
    });
    expect(result.current.currentFrame).toBe(0);
    document.body.removeChild(input);

    // Settings open: ignored
    useViewerStore.setState({ showSettings: true });
    act(() => {
      fireEvent.keyDown(window, { key: '.' });
    });
    expect(result.current.currentFrame).toBe(0);
    useViewerStore.setState({ showSettings: false });

    // Command Palette open: ignored
    useViewerStore.setState({ showCommandPalette: true });
    act(() => {
      fireEvent.keyDown(window, { key: '.' });
    });
    expect(result.current.currentFrame).toBe(0);
    useViewerStore.setState({ showCommandPalette: false });

    // Crop mode active: ignored
    useViewerStore.setState({ isCropMode: true });
    act(() => {
      fireEvent.keyDown(window, { key: '.' });
    });
    expect(result.current.currentFrame).toBe(0);
    useViewerStore.setState({ isCropMode: false });

    // Non-viewer mode (grid): ignored
    useViewerStore.setState({ viewMode: 'grid' });
    act(() => {
      fireEvent.keyDown(window, { key: '.' });
    });
    expect(result.current.currentFrame).toBe(0);
    useViewerStore.setState({ viewMode: 'viewer' });

    // Modal dialog in DOM: ignored
    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    document.body.appendChild(dialog);
    act(() => {
      fireEvent.keyDown(window, { key: '.' });
    });
    expect(result.current.currentFrame).toBe(0);
    document.body.removeChild(dialog);
  });

  it('debounces rapid seekFrame updates and preserves paused frame state on idle trim', async () => {
    vi.useFakeTimers();
    try {
      mockGetAnimationInfo.mockResolvedValue({
        isAnimated: true,
        frameCount: 10,
        durationsMs: new Array(10).fill(100),
      });
      mockGetAnimationFrame.mockResolvedValue('asset://localhost/cache/animation-frames/frame.png');

      const { result } = renderHook(() => useAnimationPlayback('C:/photos/anim.gif'));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(result.current.isAnimated).toBe(true);

      act(() => {
        result.current.seekFrame(2);
        result.current.seekFrame(5);
        result.current.seekFrame(8);
      });
      expect(mockGetAnimationFrame).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(40);
      });
      expect(mockGetAnimationFrame).toHaveBeenCalledTimes(1);
      expect(mockGetAnimationFrame).toHaveBeenCalledWith('C:/photos/anim.gif', 8);
      expect(result.current.pausedFrameSrc).toBe(
        'asset://localhost/cache/animation-frames/frame.png'
      );

      act(() => {
        window.dispatchEvent(new CustomEvent('lightframe:idle-memory-trim'));
      });
      expect(result.current.isPlaying).toBe(false);
      expect(result.current.currentFrame).toBe(8);
      expect(result.current.pausedFrameSrc).toBe(
        'asset://localhost/cache/animation-frames/frame.png'
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not drop rapid consecutive frame steps within the same render batch', async () => {
    mockGetAnimationInfo.mockResolvedValue({
      isAnimated: true,
      frameCount: 6,
      durationsMs: new Array(6).fill(100),
    });
    mockGetAnimationFrame.mockResolvedValue('data:image/png;base64,FRAME');

    const { result } = renderHook(() => useAnimationPlayback('C:/photos/anim.gif'));
    await waitFor(() => expect(result.current.isAnimated).toBe(true));

    await act(async () => {
      result.current.stepNext();
      result.current.stepNext();
      result.current.stepNext();
      await Promise.resolve();
    });

    expect(result.current.isPlaying).toBe(false);
    expect(result.current.currentFrame).toBe(3);
    expect(mockGetAnimationFrame).toHaveBeenLastCalledWith('C:/photos/anim.gif', 3);

    await act(async () => {
      result.current.stepPrev();
      result.current.stepPrev();
      await Promise.resolve();
    });

    expect(result.current.currentFrame).toBe(1);
    expect(mockGetAnimationFrame).toHaveBeenLastCalledWith('C:/photos/anim.gif', 1);
  });
});
