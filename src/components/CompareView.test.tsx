import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CompareView } from './CompareView';
import { useViewerStore } from '../state/viewerStore';
import { useSettingsStore } from '../state/settingsStore';
import { DEFAULT_SETTINGS } from '../types/settings';

const { getPreviewAssetMock } = vi.hoisted(() => ({
  getPreviewAssetMock: vi.fn<
    (path: string, maxDimension?: number, options?: { signal?: AbortSignal }) => Promise<string>
  >(async (path) => `asset://localhost/cache/${encodeURIComponent(path)}.jpg`),
}));

vi.mock('../services/imageAssetCache', () => ({
  getPreviewAsset: getPreviewAssetMock,
}));

describe('CompareView', () => {
  beforeEach(() => {
    useViewerStore.getState().reset();
    useSettingsStore.setState((state) => ({
      ...state,
      settings: DEFAULT_SETTINGS,
    }));
    vi.clearAllMocks();
  });

  it('renders two compare panes with focused state', async () => {
    useViewerStore.setState({
      images: [
        {
          path: 'c:/test/a.jpg',
          file_name: 'a.jpg',
          extension: 'jpg',
          size_bytes: 0,
          modified_at: null,
        },
        {
          path: 'c:/test/b.jpg',
          file_name: 'b.jpg',
          extension: 'jpg',
          size_bytes: 0,
          modified_at: null,
        },
      ],
      currentIndex: 0,
      currentImagePath: 'c:/test/a.jpg',
    });
    useViewerStore.getState().enterCompareMode();

    render(<CompareView />);

    await waitFor(() => {
      expect(getPreviewAssetMock).toHaveBeenCalledTimes(2);
    });
    expect(screen.getByText('a.jpg')).toBeInTheDocument();
    expect(screen.getByText('b.jpg')).toBeInTheDocument();

    const primaryPane = screen.getByLabelText('Primary image pane');
    const secondaryPane = screen.getByLabelText('Candidate image pane');
    expect(primaryPane).not.toHaveClass('focused');
    expect(secondaryPane).toHaveClass('focused');

    act(() => {
      useViewerStore.getState().switchCompareFocus();
    });

    expect(primaryPane).toHaveClass('focused');
    expect(secondaryPane).not.toHaveClass('focused');
  });

  it('applies wheel zoom to both compare panes together', async () => {
    useViewerStore.setState({
      images: [
        {
          path: 'c:/test/a.jpg',
          file_name: 'a.jpg',
          extension: 'jpg',
          size_bytes: 0,
          modified_at: null,
        },
        {
          path: 'c:/test/b.jpg',
          file_name: 'b.jpg',
          extension: 'jpg',
          size_bytes: 0,
          modified_at: null,
        },
      ],
      currentIndex: 0,
      currentImagePath: 'c:/test/a.jpg',
    });
    useViewerStore.getState().enterCompareMode();

    render(<CompareView />);

    await waitFor(() => {
      expect(getPreviewAssetMock).toHaveBeenCalledTimes(2);
    });

    const panes = Array.from(
      document.querySelectorAll<HTMLImageElement>('.compare-pane-canvas img')
    );
    const primaryCanvas = screen
      .getByLabelText('Primary image pane')
      .querySelector('.compare-pane-canvas') as HTMLDivElement;

    fireEvent.wheel(primaryCanvas, { deltaY: -100 });

    await waitFor(() => {
      expect(useViewerStore.getState().zoomMode).toBe('custom');
    });
    expect(useViewerStore.getState().zoomLevel).toBeGreaterThan(1);
    expect((panes[0] as HTMLImageElement).style.transform).toBe(
      (panes[1] as HTMLImageElement).style.transform
    );
  });

  it('pans both compare panes together while zoomed', async () => {
    useViewerStore.setState({
      images: [
        {
          path: 'c:/test/a.jpg',
          file_name: 'a.jpg',
          extension: 'jpg',
          size_bytes: 0,
          modified_at: null,
        },
        {
          path: 'c:/test/b.jpg',
          file_name: 'b.jpg',
          extension: 'jpg',
          size_bytes: 0,
          modified_at: null,
        },
      ],
      currentIndex: 0,
      currentImagePath: 'c:/test/a.jpg',
    });
    useViewerStore.getState().enterCompareMode();
    useViewerStore.getState().setZoomLevel(2);

    render(<CompareView />);

    await waitFor(() => {
      expect(getPreviewAssetMock).toHaveBeenCalledTimes(2);
    });

    const primaryPane = screen.getByLabelText('Primary image pane');
    const primaryCanvas = primaryPane.querySelector('.compare-pane-canvas') as HTMLDivElement;
    const images = Array.from(
      document.querySelectorAll<HTMLImageElement>('.compare-pane-canvas img')
    );

    fireEvent.mouseDown(primaryCanvas, { clientX: 10, clientY: 10 });
    fireEvent.mouseMove(primaryCanvas, { clientX: 35, clientY: 50 });
    fireEvent.mouseUp(primaryCanvas);

    expect(useViewerStore.getState().panX).toBe(25);
    expect(useViewerStore.getState().panY).toBe(40);
    expect(images[0].style.transform).toBe(images[1].style.transform);
    expect(images[0].style.transform).toContain('translate(25px, 40px)');
  });

  it('uses wheel navigation to cycle the focused compare image when navigation mode is enabled', async () => {
    useSettingsStore.setState((state) => ({
      ...state,
      settings: {
        ...state.settings,
        mouseWheelBehavior: 'navigate',
      },
    }));
    useViewerStore.setState({
      images: [
        {
          path: 'c:/test/a.jpg',
          file_name: 'a.jpg',
          extension: 'jpg',
          size_bytes: 0,
          modified_at: null,
        },
        {
          path: 'c:/test/b.jpg',
          file_name: 'b.jpg',
          extension: 'jpg',
          size_bytes: 0,
          modified_at: null,
        },
        {
          path: 'c:/test/c.jpg',
          file_name: 'c.jpg',
          extension: 'jpg',
          size_bytes: 0,
          modified_at: null,
        },
      ],
      currentIndex: 0,
      currentImagePath: 'c:/test/a.jpg',
    });
    useViewerStore.getState().enterCompareMode();

    render(<CompareView />);

    await waitFor(() => {
      expect(getPreviewAssetMock).toHaveBeenCalledTimes(2);
    });

    const candidateCanvas = screen
      .getByLabelText('Candidate image pane')
      .querySelector('.compare-pane-canvas') as HTMLDivElement;

    fireEvent.wheel(candidateCanvas, { deltaY: 100 });

    await waitFor(() => {
      expect(useViewerStore.getState().compareSecondaryIndex).toBe(2);
    });
    expect(useViewerStore.getState().zoomMode).toBe('fit');
    expect(screen.getByText('c.jpg')).toBeInTheDocument();
  });

  it('aborts only the changed pane consumer and aborts both on unmount', async () => {
    const images = ['a', 'b', 'c'].map((name) => ({
      path: name + '.jpg',
      file_name: name + '.jpg',
      extension: 'jpg',
      size_bytes: 1,
      modified_at: '1',
    }));
    useViewerStore.setState({ images, currentImagePath: images[0].path, currentIndex: 0 });
    useViewerStore.getState().enterCompareMode();
    const { unmount } = render(<CompareView />);
    await waitFor(() => expect(getPreviewAssetMock).toHaveBeenCalledTimes(2));
    const primary = getPreviewAssetMock.mock.calls[0][2]!.signal!;
    const candidate = getPreviewAssetMock.mock.calls[1][2]!.signal!;
    act(() => useViewerStore.setState({ compareSecondaryIndex: 2 }));
    expect(candidate.aborted).toBe(true);
    expect(primary.aborted).toBe(false);
    const nextCandidate = getPreviewAssetMock.mock.calls[2][2]!.signal!;
    unmount();
    expect(primary.aborted).toBe(true);
    expect(nextCandidate.aborted).toBe(true);
  });

  it('switches to 4-Up mode and renders up to four synced compare panes', async () => {
    const images = ['a', 'b', 'c', 'd', 'e'].map((name) => ({
      path: `c:/test/${name}.jpg`,
      file_name: `${name}.jpg`,
      extension: 'jpg',
      size_bytes: 1,
      modified_at: '1',
    }));
    useViewerStore.setState({ images, currentImagePath: images[0].path, currentIndex: 0 });
    useViewerStore.getState().enterCompareMode();

    render(<CompareView />);
    fireEvent.click(screen.getByRole('button', { name: '4-Up' }));

    await waitFor(() => {
      expect(screen.getByText('d.jpg')).toBeInTheDocument();
    });
    expect(screen.getByLabelText('Primary image pane')).toBeInTheDocument();
    expect(screen.getByLabelText('Candidate 1 image pane')).toBeInTheDocument();
    expect(screen.getByLabelText('Candidate 2 image pane')).toBeInTheDocument();
    expect(screen.getByLabelText('Candidate 3 image pane')).toBeInTheDocument();

    fireEvent.click(screen.getByLabelText('Candidate 2 image pane'));
    expect(screen.getByLabelText('Candidate 2 image pane')).toHaveClass('focused');
  });

  it('supports Split Wipe curtain slider and updates clip-path', async () => {
    const images = ['a', 'b'].map((name) => ({
      path: `c:/test/${name}.jpg`,
      file_name: `${name}.jpg`,
      extension: 'jpg',
      size_bytes: 1,
      modified_at: '1',
    }));
    useViewerStore.setState({ images, currentImagePath: images[0].path, currentIndex: 0 });
    useViewerStore.getState().enterCompareMode();

    render(<CompareView />);
    fireEvent.click(screen.getByRole('button', { name: 'Split Wipe' }));

    await waitFor(() => {
      expect(document.querySelector('.compare-wipe-primary')).toBeInTheDocument();
    });

    const slider = screen.getByLabelText('Split wipe position');
    fireEvent.change(slider, { target: { value: '25' } });
    const primaryClip = document.querySelector<HTMLDivElement>('.compare-wipe-primary-clip');
    expect(primaryClip?.style.clipPath).toBe('inset(0px 75% 0px 0px)');
  });

  it('focuses either pane reliably on click in 2-Up mode and keeps 4-Up badge synced with store focus', async () => {
    const images = ['a', 'b', 'c', 'd'].map((name) => ({
      path: `c:/test/${name}.jpg`,
      file_name: `${name}.jpg`,
      extension: 'jpg',
      size_bytes: 1,
      modified_at: '1',
    }));
    useViewerStore.setState({ images, currentImagePath: images[0].path, currentIndex: 0 });
    useViewerStore.getState().enterCompareMode();

    render(<CompareView />);
    await waitFor(() => expect(getPreviewAssetMock).toHaveBeenCalledTimes(2));

    const primaryPane = screen.getByLabelText('Primary image pane');
    const candidatePane = screen.getByLabelText('Candidate image pane');
    expect(useViewerStore.getState().compareFocusedPane).toBe('secondary');

    fireEvent.click(primaryPane);
    expect(useViewerStore.getState().compareFocusedPane).toBe('primary');
    expect(primaryPane).toHaveClass('focused');

    fireEvent.click(candidatePane);
    expect(useViewerStore.getState().compareFocusedPane).toBe('secondary');
    expect(candidatePane).toHaveClass('focused');

    fireEvent.click(screen.getByRole('button', { name: '4-Up' }));
    await waitFor(() =>
      expect(screen.getByLabelText('Candidate 1 image pane')).toBeInTheDocument()
    );
    expect(screen.getByLabelText('Candidate 1 image pane')).toHaveClass('focused');

    fireEvent.click(screen.getByLabelText('Primary image pane'));
    expect(useViewerStore.getState().compareFocusedPane).toBe('primary');
    expect(screen.getByLabelText('Primary image pane')).toHaveClass('focused');
  });

  it('allows panning in Split Wipe and Flicker modes when zoomed and keeps wipe clip aligned', async () => {
    const images = ['a', 'b'].map((name) => ({
      path: `c:/test/${name}.jpg`,
      file_name: `${name}.jpg`,
      extension: 'jpg',
      size_bytes: 1,
      modified_at: '1',
    }));
    useViewerStore.setState({ images, currentImagePath: images[0].path, currentIndex: 0 });
    useViewerStore.getState().enterCompareMode();
    useViewerStore.getState().setZoomLevel(2);

    render(<CompareView />);
    fireEvent.click(screen.getByRole('button', { name: 'Split Wipe' }));

    await waitFor(() => {
      expect(document.querySelector('.compare-wipe-primary')).toBeInTheDocument();
    });

    const wipeCanvas = document.querySelector<HTMLDivElement>('.compare-wipe-canvas')!;
    fireEvent.mouseDown(wipeCanvas, { button: 0, clientX: 20, clientY: 30 });
    fireEvent.mouseMove(wipeCanvas, { clientX: 50, clientY: 70 });
    fireEvent.mouseUp(wipeCanvas);

    expect(useViewerStore.getState().panX).toBe(30);
    expect(useViewerStore.getState().panY).toBe(40);
    const primaryClip = document.querySelector<HTMLDivElement>('.compare-wipe-primary-clip')!;
    expect(primaryClip.style.transform).toBe('');
    expect(primaryClip.style.clipPath).toBe('inset(0px 50% 0px 0px)');

    fireEvent.click(screen.getByRole('button', { name: 'Flicker / Diff' }));
    await waitFor(() => {
      expect(document.querySelector('.compare-flicker-canvas')).toBeInTheDocument();
    });

    const flickerCanvas = document.querySelector<HTMLDivElement>('.compare-flicker-canvas')!;
    fireEvent.mouseDown(flickerCanvas, { button: 0, clientX: 10, clientY: 10 });
    fireEvent.mouseMove(flickerCanvas, { clientX: 25, clientY: 35 });
    fireEvent.mouseUp(flickerCanvas);

    expect(useViewerStore.getState().panX).toBe(45);
    expect(useViewerStore.getState().panY).toBe(65);
  });

  it('supports Flicker A/B toggle and Difference blend mode', async () => {
    const images = ['a', 'b'].map((name) => ({
      path: `c:/test/${name}.jpg`,
      file_name: `${name}.jpg`,
      extension: 'jpg',
      size_bytes: 1,
      modified_at: '1',
    }));
    useViewerStore.setState({ images, currentImagePath: images[0].path, currentIndex: 0 });
    useViewerStore.getState().enterCompareMode();

    render(<CompareView />);
    fireEvent.click(screen.getByRole('button', { name: 'Flicker / Diff' }));

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Showing Primary' })).toBeInTheDocument();
    });

    const primaryImg = document.querySelector<HTMLImageElement>('.compare-flicker-primary');
    const secondaryImg = document.querySelector<HTMLImageElement>('.compare-flicker-secondary');
    expect(primaryImg).toBeInTheDocument();
    expect(secondaryImg).toBeInTheDocument();
    expect(primaryImg?.style.opacity).toBe('1');
    expect(secondaryImg?.style.opacity).toBe('0');
    expect(primaryImg?.style.visibility).toBe('');
    expect(secondaryImg?.style.visibility).toBe('');
    expect(primaryImg).toHaveAttribute('decoding', 'async');

    fireEvent.click(screen.getByRole('button', { name: 'Showing Primary' }));
    expect(screen.getByRole('button', { name: 'Showing Candidate' })).toBeInTheDocument();
    expect(primaryImg?.style.opacity).toBe('0');
    expect(secondaryImg?.style.opacity).toBe('1');

    fireEvent.click(screen.getByRole('button', { name: 'Difference' }));
    const diffImg = document.querySelector<HTMLImageElement>('.compare-diff-layer');
    expect(diffImg).toBeInTheDocument();
    expect(diffImg?.style.mixBlendMode).toBe('difference');
  });

  it('guards Split Wipe divider drag with primary button, pointer capture, and separator ARIA values', async () => {
    const images = ['a', 'b'].map((name) => ({
      path: `c:/test/${name}.jpg`,
      file_name: `${name}.jpg`,
      extension: 'jpg',
      size_bytes: 1,
      modified_at: '1',
    }));
    useViewerStore.setState({ images, currentImagePath: images[0].path, currentIndex: 0 });
    useViewerStore.getState().enterCompareMode();

    render(<CompareView />);
    fireEvent.click(screen.getByRole('button', { name: 'Split Wipe' }));

    const separator = await screen.findByRole('separator', { name: 'Split wipe divider' });
    expect(separator).toHaveAttribute('aria-valuemin', '0');
    expect(separator).toHaveAttribute('aria-valuemax', '100');
    expect(separator).toHaveAttribute('aria-valuenow', '50');

    const stage = document.querySelector<HTMLDivElement>('.compare-wipe-canvas')!;
    vi.spyOn(stage, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 200,
      height: 100,
      right: 200,
      bottom: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });

    const setPointerCapture = vi.fn();
    const hasPointerCapture = vi.fn(() => true);
    const releasePointerCapture = vi.fn();
    Object.assign(separator, { setPointerCapture, hasPointerCapture, releasePointerCapture });

    // Non-primary button does not start drag.
    fireEvent.pointerDown(separator, { button: 2, pointerId: 1, clientX: 40 });
    expect(setPointerCapture).not.toHaveBeenCalled();
    expect(separator).toHaveAttribute('aria-valuenow', '50');

    // Primary button captures pointer and updates across pointerLeave until pointerCancel.
    fireEvent.pointerDown(separator, { button: 0, pointerId: 7, clientX: 40 });
    expect(setPointerCapture).toHaveBeenCalledWith(7);
    expect(separator).toHaveAttribute('aria-valuenow', '20');

    fireEvent.pointerLeave(stage, { pointerId: 7 });
    fireEvent.pointerMove(separator, { pointerId: 7, clientX: 160 });
    expect(separator).toHaveAttribute('aria-valuenow', '80');

    fireEvent.pointerCancel(separator, { pointerId: 7 });
    expect(releasePointerCapture).toHaveBeenCalledWith(7);

    // Further pointerMove after cancel does not move wipe.
    fireEvent.pointerMove(separator, { pointerId: 7, clientX: 100 });
    expect(separator).toHaveAttribute('aria-valuenow', '80');
  });

  it('sets crossOrigin="anonymous" on preview img elements across 2-Up, Split Wipe, and Flicker modes', async () => {
    const images = ['a', 'b'].map((name) => ({
      path: `c:/test/${name}.jpg`,
      file_name: `${name}.jpg`,
      extension: 'jpg',
      size_bytes: 1,
      modified_at: '1',
    }));
    useViewerStore.setState({ images, currentImagePath: images[0].path, currentIndex: 0 });
    useViewerStore.getState().enterCompareMode();

    render(<CompareView />);
    await waitFor(() => {
      expect(document.querySelectorAll('.compare-pane-canvas img')).toHaveLength(2);
    });
    for (const img of document.querySelectorAll('.compare-pane-canvas img')) {
      expect(img).toHaveAttribute('crossOrigin', 'anonymous');
    }

    fireEvent.click(screen.getByRole('button', { name: 'Split Wipe' }));
    await waitFor(() => {
      expect(document.querySelector('.compare-wipe-primary')).toBeInTheDocument();
      expect(document.querySelector('.compare-wipe-secondary')).toBeInTheDocument();
    });
    expect(document.querySelector('.compare-wipe-primary')).toHaveAttribute(
      'crossOrigin',
      'anonymous'
    );
    expect(document.querySelector('.compare-wipe-secondary')).toHaveAttribute(
      'crossOrigin',
      'anonymous'
    );

    fireEvent.click(screen.getByRole('button', { name: 'Flicker / Diff' }));
    await waitFor(() => {
      expect(document.querySelector('.compare-flicker-primary')).toBeInTheDocument();
      expect(document.querySelector('.compare-flicker-secondary')).toBeInTheDocument();
    });
    expect(document.querySelector('.compare-flicker-primary')).toHaveAttribute(
      'crossOrigin',
      'anonymous'
    );
    expect(document.querySelector('.compare-flicker-secondary')).toHaveAttribute(
      'crossOrigin',
      'anonymous'
    );
  });
});
