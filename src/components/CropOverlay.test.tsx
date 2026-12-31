import { fireEvent, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CropOverlay } from './CropOverlay';

const updateCropRectMock = vi.fn();

vi.mock('../state/viewerStore', () => ({
  useViewerStore: (
    selector: (state: {
      cropAspectRatio: 'free';
      updateCropRect: typeof updateCropRectMock;
    }) => unknown
  ) =>
    selector({
      cropAspectRatio: 'free',
      updateCropRect: updateCropRectMock,
    }),
}));

describe('CropOverlay', () => {
  beforeEach(() => {
    updateCropRectMock.mockReset();
  });

  it('renders four scrim panels instead of a giant box-shadow halo', () => {
    const { container } = render(
      <CropOverlay
        imageBounds={{ left: 10, top: 20, width: 200, height: 100 }}
        cropRect={{ x: 0.25, y: 0.2, width: 0.5, height: 0.6 }}
      />
    );

    const scrims = container.querySelectorAll('.crop-scrim');
    expect(scrims).toHaveLength(4);

    const selection = container.querySelector('.crop-selection') as HTMLDivElement;
    expect(selection).not.toBeNull();
    expect(selection.style.boxShadow).toBe('');
  });

  it('ignores non-primary mouse buttons when starting move or resize drags', () => {
    const { container } = render(
      <CropOverlay
        imageBounds={{ left: 0, top: 0, width: 200, height: 100 }}
        cropRect={{ x: 0.25, y: 0.2, width: 0.5, height: 0.6 }}
      />
    );

    const overlay = container.querySelector('.crop-overlay') as HTMLDivElement;
    const selection = container.querySelector('.crop-selection') as HTMLDivElement;
    const handle = container.querySelector('.crop-handle-se') as HTMLButtonElement;

    fireEvent.pointerDown(selection, { button: 2, pointerId: 1, clientX: 60, clientY: 40 });
    fireEvent(
      window,
      new MouseEvent('pointermove', { clientX: 80, clientY: 50, bubbles: true }) as unknown as Event
    );
    expect(overlay).not.toHaveClass('dragging');
    expect(updateCropRectMock).not.toHaveBeenCalled();

    fireEvent.pointerDown(handle, { button: 2, pointerId: 2, clientX: 150, clientY: 80 });
    expect(overlay).not.toHaveClass('dragging');
    expect(updateCropRectMock).not.toHaveBeenCalled();
  });

  it('ignores secondary pointers during an active drag and resets dragging on pointercancel and window blur', () => {
    const { container } = render(
      <CropOverlay
        imageBounds={{ left: 0, top: 0, width: 200, height: 100 }}
        cropRect={{ x: 0.25, y: 0.2, width: 0.5, height: 0.6 }}
      />
    );

    const overlay = container.querySelector('.crop-overlay') as HTMLDivElement;
    const selection = container.querySelector('.crop-selection') as HTMLDivElement;
    const handle = container.querySelector('.crop-handle-se') as HTMLButtonElement;

    fireEvent.pointerDown(selection, { button: 0, pointerId: 1, clientX: 60, clientY: 40 });
    expect(overlay).toHaveClass('dragging');

    // Second pointer cannot start a competing resize or hijack move events
    fireEvent.pointerDown(handle, { button: 0, pointerId: 2, clientX: 150, clientY: 80 });
    fireEvent.pointerMove(window, { pointerId: 2, clientX: 190, clientY: 95 });
    expect(updateCropRectMock).not.toHaveBeenCalled();

    // Primary pointer moves the crop rect
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 80, clientY: 50 });
    expect(updateCropRectMock).toHaveBeenCalledTimes(1);

    // Secondary pointerup does not end the active drag; pointercancel for primary pointer does
    fireEvent.pointerUp(window, { pointerId: 2 });
    expect(overlay).toHaveClass('dragging');

    fireEvent.pointerCancel(window, { pointerId: 1 });
    expect(overlay).not.toHaveClass('dragging');

    // Window blur also resets dragging state
    fireEvent.pointerDown(handle, { button: 0, pointerId: 3, clientX: 150, clientY: 80 });
    expect(overlay).toHaveClass('dragging');

    fireEvent.blur(window);
    expect(overlay).not.toHaveClass('dragging');

    fireEvent.pointerMove(window, { pointerId: 3, clientX: 170, clientY: 90 });
    expect(updateCropRectMock).toHaveBeenCalledTimes(1);
  });

  it('does not wedge dragging when imageBounds changes mid-drag before pointerup', () => {
    const { container, rerender } = render(
      <CropOverlay
        imageBounds={{ left: 0, top: 0, width: 200, height: 100 }}
        cropRect={{ x: 0.25, y: 0.2, width: 0.5, height: 0.6 }}
      />
    );

    const overlay = container.querySelector('.crop-overlay') as HTMLDivElement;
    const selection = container.querySelector('.crop-selection') as HTMLDivElement;

    fireEvent.pointerDown(selection, { button: 0, pointerId: 1, clientX: 60, clientY: 40 });
    expect(overlay).toHaveClass('dragging');

    // Window resize updates imageBounds mid-drag
    rerender(
      <CropOverlay
        imageBounds={{ left: 10, top: 20, width: 400, height: 200 }}
        cropRect={{ x: 0.25, y: 0.2, width: 0.5, height: 0.6 }}
      />
    );

    expect(overlay).toHaveClass('dragging');

    fireEvent.pointerMove(window, { pointerId: 1, clientX: 100, clientY: 60 });
    expect(updateCropRectMock).toHaveBeenCalledTimes(1);

    fireEvent.pointerUp(window, { pointerId: 1 });
    expect(overlay).not.toHaveClass('dragging');
  });
});
