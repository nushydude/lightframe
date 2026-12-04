import { act, renderHook } from '@testing-library/react';
import type { Window } from '@tauri-apps/api/window';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useMouseHistoryNavigation } from './useMouseHistoryNavigation';
import { useAppViewerActions } from './useAppViewerActions';
import { useViewerStore } from '../state/viewerStore';

const { confirmMock, closeSecondaryWindowMock } = vi.hoisted(() => ({
  confirmMock: vi.fn(),
  closeSecondaryWindowMock: vi.fn(async () => undefined),
}));

vi.mock('@tauri-apps/plugin-dialog', () => ({
  confirm: confirmMock,
}));

vi.mock('../services/tauriCommands', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    closeSecondaryWindow: closeSecondaryWindowMock,
    openSecondaryWindow: vi.fn(async () => undefined),
  };
});

describe('useMouseHistoryNavigation', () => {
  it('prevents default and dispatches back/forward for mouse side buttons 3 and 4 only', () => {
    const onNavigate = vi.fn();
    const { unmount } = renderHook(() => useMouseHistoryNavigation(true, onNavigate));

    const backDown = new MouseEvent('mousedown', { button: 3, cancelable: true });
    window.dispatchEvent(backDown);
    expect(backDown.defaultPrevented).toBe(true);
    expect(onNavigate).not.toHaveBeenCalled();

    const backUp = new MouseEvent('mouseup', { button: 3, cancelable: true });
    window.dispatchEvent(backUp);
    expect(backUp.defaultPrevented).toBe(true);
    expect(onNavigate).toHaveBeenNthCalledWith(1, 'back');

    const backAux = new MouseEvent('auxclick', { button: 3, cancelable: true });
    window.dispatchEvent(backAux);
    expect(backAux.defaultPrevented).toBe(true);

    const forwardDown = new MouseEvent('mousedown', { button: 4, cancelable: true });
    window.dispatchEvent(forwardDown);
    expect(forwardDown.defaultPrevented).toBe(true);

    const forwardUp = new MouseEvent('mouseup', { button: 4, cancelable: true });
    window.dispatchEvent(forwardUp);
    expect(forwardUp.defaultPrevented).toBe(true);
    expect(onNavigate).toHaveBeenNthCalledWith(2, 'forward');

    const forwardAux = new MouseEvent('auxclick', { button: 4, cancelable: true });
    window.dispatchEvent(forwardAux);
    expect(forwardAux.defaultPrevented).toBe(true);

    for (const button of [0, 1, 2]) {
      const down = new MouseEvent('mousedown', { button, cancelable: true });
      const up = new MouseEvent('mouseup', { button, cancelable: true });
      const aux = new MouseEvent('auxclick', { button, cancelable: true });
      window.dispatchEvent(down);
      window.dispatchEvent(up);
      window.dispatchEvent(aux);
      expect(down.defaultPrevented).toBe(false);
      expect(up.defaultPrevented).toBe(false);
      expect(aux.defaultPrevented).toBe(false);
    }

    expect(onNavigate).toHaveBeenCalledTimes(2);
    unmount();
  });

  it('does not intercept side buttons when disabled', () => {
    const onNavigate = vi.fn();
    const { unmount } = renderHook(() => useMouseHistoryNavigation(false, onNavigate));

    const backUp = new MouseEvent('mouseup', { button: 3, cancelable: true });
    window.dispatchEvent(backUp);
    expect(backUp.defaultPrevented).toBe(false);
    expect(onNavigate).not.toHaveBeenCalled();
    unmount();
  });
});

describe('useAppViewerActions handleNavigateViewHistory projector guard', () => {
  const sampleImages = [
    {
      image_id: 'a',
      path: 'c:/proj/a.jpg',
      file_name: 'a.jpg',
      extension: 'jpg',
      size_bytes: 100,
      modified_at: '1',
    },
    {
      image_id: 'b',
      path: 'c:/proj/b.jpg',
      file_name: 'b.jpg',
      extension: 'jpg',
      size_bytes: 100,
      modified_at: '2',
    },
  ];

  beforeEach(() => {
    vi.clearAllMocks();
    useViewerStore.getState().reset();
    useViewerStore.getState().setImages(sampleImages);
    useViewerStore.getState().setCurrentIndex(0);
    // Record history: viewer(a) -> grid(a)
    useViewerStore.getState().setViewMode('grid');
  });

  function renderViewerActions(
    isProjectorOpen: boolean,
    refreshProjectorState = vi.fn(async () => undefined)
  ) {
    const appWindow = { setFullscreen: vi.fn(async () => undefined) } as unknown as Window;
    return renderHook(() =>
      useAppViewerActions({
        appWindow,
        currentImagePath: 'c:/proj/a.jpg',
        isFullscreen: false,
        isSecondary: false,
        isProjectorOpen,
        openFolder: vi.fn(async () => undefined),
        openFilePicker: vi.fn(async () => undefined),
        openFolderPicker: vi.fn(async () => undefined),
        goNext: vi.fn(() => true),
        goPrev: vi.fn(() => true),
        goFirst: vi.fn(),
        goLast: vi.fn(),
        refreshProjectorState,
        startSlideshow: vi.fn(async () => undefined),
        setFullscreen: vi.fn(),
        setShowPerformanceTelemetry: vi.fn(),
        reset: vi.fn(),
      })
    );
  }

  it('stays in grid and preserves history index when projector confirmation is canceled', async () => {
    confirmMock.mockResolvedValueOnce(false);
    const refreshProjectorState = vi.fn(async () => undefined);
    const { result } = renderViewerActions(true, refreshProjectorState);

    let navigated = true;
    await act(async () => {
      navigated = await result.current.handleNavigateViewHistory('back');
    });

    expect(navigated).toBe(false);
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(closeSecondaryWindowMock).not.toHaveBeenCalled();
    expect(refreshProjectorState).not.toHaveBeenCalled();
    expect(useViewerStore.getState().viewMode).toBe('grid');
    expect(useViewerStore.getState().viewHistory.index).toBe(1);
  });

  it('closes projector window and navigates history when confirmation is accepted', async () => {
    confirmMock.mockResolvedValueOnce(true);
    const refreshProjectorState = vi.fn(async () => undefined);
    const { result } = renderViewerActions(true, refreshProjectorState);

    let navigated = false;
    await act(async () => {
      navigated = await result.current.handleNavigateViewHistory('back');
    });

    expect(navigated).toBe(true);
    expect(confirmMock).toHaveBeenCalledTimes(1);
    expect(closeSecondaryWindowMock).toHaveBeenCalledTimes(1);
    expect(refreshProjectorState).toHaveBeenCalledTimes(1);
    expect(useViewerStore.getState().viewMode).toBe('viewer');
    expect(useViewerStore.getState().viewHistory.index).toBe(0);
  });
});
