import { describe, expect, it } from 'vitest';
import { getCropPreviewLayout, getImageStyle, getRenderedImageBounds } from './imageCanvasLayout';

function makeDomRect(left: number, top: number, width: number, height: number): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  } as DOMRect;
}

describe('getImageStyle', () => {
  it('pins actual-size previews to metadata dimensions before full resolution is ready', () => {
    expect(
      getImageStyle({
        zoomMode: 'actual',
        panX: 4,
        panY: -2,
        rotation: 90,
        zoomLevel: 1,
        isFullResolutionReady: false,
        metadata: {
          width: 1200,
          height: 800,
          file_size_bytes: 1,
          format: 'jpeg',
          codec_backend: 'browser',
          native_decode_supported: true,
          detail_backend: 'browser',
          detail_supported: true,
          browser_renderable: true,
          rust_decode_supported: true,
          metadata_supported: true,
          thumbnail_supported: true,
        },
        pendingCropPreview: null,
        isCropMode: false,
      })
    ).toMatchObject({
      width: '1200px',
      height: '800px',
      transform: 'translate(4px, -2px) rotate(90deg)',
      maxWidth: 'none',
      maxHeight: 'none',
    });
  });

  it('adds a crop clip only while the crop editor is closed', () => {
    const options = {
      zoomMode: 'fit' as const,
      panX: 0,
      panY: 0,
      rotation: 0,
      zoomLevel: 1,
      isFullResolutionReady: true,
      metadata: null,
      pendingCropPreview: { x: 0.1, y: 0.2, width: 0.5, height: 0.4 },
      isCropMode: false,
    };

    const style = getImageStyle(options);
    expect(style.clipPath).toContain('inset(20% 40%');
    expect(style.clipPath).toContain('10%');
    expect(style.transformOrigin).toBe('center center');
    expect(getImageStyle({ ...options, isCropMode: true })).not.toHaveProperty('clipPath');
  });

  it('adjusts fit-mode crop preview clipPath for letterboxed container-sized img elements', () => {
    const containerRect = makeDomRect(0, 0, 800, 600);
    const imageRect = makeDomRect(0, 0, 800, 600);
    const image = { naturalWidth: 1600, naturalHeight: 800 } as HTMLImageElement;

    const renderedBounds = getRenderedImageBounds({
      containerRect,
      image,
      imageRect,
      metadata: null,
      zoomMode: 'fit',
    });
    expect(renderedBounds).toEqual({ left: 0, top: 100, width: 800, height: 400 });

    const cropPreviewLayout = getCropPreviewLayout({
      containerRect,
      imageRect,
      renderedBounds,
    });

    const style = getImageStyle({
      zoomMode: 'fit',
      panX: 0,
      panY: 0,
      rotation: 0,
      zoomLevel: 1,
      isFullResolutionReady: true,
      metadata: null,
      pendingCropPreview: { x: 0.1, y: 0.25, width: 0.5, height: 0.5 },
      cropPreviewLayout,
      isCropMode: false,
    });

    // Rendered height is 400 centered in 600 -> top offset 100px.
    // y=0.25 -> (100 + 0.25 * 400) / 600 = 200 / 600 = 33.3333%
    // bottom -> 1 - (100 + 0.75 * 400) / 600 = 1 - 400 / 600 = 33.3333%
    expect(style.clipPath).toBe('inset(33.3333% 40% 33.3333% 10%)');
  });

  it('falls back to raw rect percentages without NaN when layout box is 0x0', () => {
    const style = getImageStyle({
      zoomMode: 'fit',
      panX: 0,
      panY: 0,
      rotation: 0,
      zoomLevel: 1,
      isFullResolutionReady: true,
      metadata: null,
      pendingCropPreview: { x: 0.1, y: 0.2, width: 0.5, height: 0.4 },
      cropPreviewLayout: {
        elementWidth: 0,
        elementHeight: 0,
        offsetLeftInElement: 0,
        offsetTopInElement: 0,
        renderedWidth: 0,
        renderedHeight: 0,
      },
      isCropMode: false,
    });

    expect(style.clipPath).toBe('inset(20% 40% 40% 10%)');
    expect(style.clipPath).not.toContain('NaN');
  });

  it('computes cover-scaled bounds in fill mode', () => {
    const containerRect = makeDomRect(10, 20, 800, 600);
    const imageRect = makeDomRect(10, 20, 800, 600);
    const image = { naturalWidth: 1600, naturalHeight: 800 } as HTMLImageElement;

    const bounds = getRenderedImageBounds({
      containerRect,
      image,
      imageRect,
      metadata: null,
      zoomMode: 'fill',
    });

    expect(bounds).toEqual({
      left: -200,
      top: 0,
      width: 1200,
      height: 600,
    });
  });
});
