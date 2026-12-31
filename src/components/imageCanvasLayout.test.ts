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

  it('accounts for 0, 90, 180, and 270 degree rotations in rendered bounds and fit-mode crop preview clipPath', () => {
    const containerRect = makeDomRect(0, 0, 800, 600);
    const image = { naturalWidth: 1600, naturalHeight: 800 } as HTMLImageElement;
    const crop = { x: 0.1, y: 0.2, width: 0.3, height: 0.4 };

    // 0deg: 1600x800 in 800x600 -> rendered 800x400 centered (top=100)
    const imageRect0 = makeDomRect(0, 0, 800, 600);
    const bounds0 = getRenderedImageBounds({
      containerRect,
      image,
      imageRect: imageRect0,
      metadata: null,
      zoomMode: 'fit',
      rotation: 0,
    });
    expect(bounds0).toEqual({ left: 0, top: 100, width: 800, height: 400 });
    const layout0 = getCropPreviewLayout({
      containerRect,
      imageRect: imageRect0,
      renderedBounds: bounds0,
      rotation: 0,
    });
    expect(
      getImageStyle({
        zoomMode: 'fit',
        panX: 0,
        panY: 0,
        rotation: 0,
        zoomLevel: 1,
        isFullResolutionReady: true,
        metadata: null,
        pendingCropPreview: crop,
        cropPreviewLayout: layout0,
        isCropMode: false,
      }).clipPath
    ).toBe('inset(30% 60% 43.3333% 10%)');

    // 180deg: same rendered bounds (800x400), inverse local rect = (0.6, 0.4, 0.3, 0.4)
    const bounds180 = getRenderedImageBounds({
      containerRect,
      image,
      imageRect: imageRect0,
      metadata: null,
      zoomMode: 'fit',
      rotation: 180,
    });
    expect(bounds180).toEqual({ left: 0, top: 100, width: 800, height: 400 });
    const layout180 = getCropPreviewLayout({
      containerRect,
      imageRect: imageRect0,
      renderedBounds: bounds180,
      rotation: 180,
    });
    // local top = (100 + 0.4*400)/600 = 260/600 = 43.3333%
    // local right = 1 - (0 + 0.9*800)/800 = 10%
    // local bottom = 1 - (100 + 0.8*400)/600 = 1 - 420/600 = 30%
    // local left = 60%
    expect(
      getImageStyle({
        zoomMode: 'fit',
        panX: 0,
        panY: 0,
        rotation: 180,
        zoomLevel: 1,
        isFullResolutionReady: true,
        metadata: null,
        pendingCropPreview: crop,
        cropPreviewLayout: layout180,
        isCropMode: false,
      }).clipPath
    ).toBe('inset(43.3333% 10% 30% 60%)');

    // 90deg CW: pre-transform img box is 600x800, post-transform imageRect is 800x600.
    // Rotated intrinsic is 800x1600 -> fits in 800x600 as 300x600 (left=250, top=0).
    // Pre-transform box 600x800 has rendered 600x300 (offsetLeft=0, offsetTop=250).
    // Inverse local rect for 90deg CW: lx = y = 0.2, ly = 1 - (x+w) = 0.6, lw = h = 0.4, lh = w = 0.3
    const bounds90 = getRenderedImageBounds({
      containerRect,
      image,
      imageRect: imageRect0,
      metadata: null,
      zoomMode: 'fit',
      rotation: 90,
    });
    expect(bounds90).toEqual({ left: 250, top: 0, width: 300, height: 600 });
    const layout90 = getCropPreviewLayout({
      containerRect,
      imageRect: imageRect0,
      renderedBounds: bounds90,
      rotation: 90,
    });
    expect(layout90).toEqual({
      elementWidth: 600,
      elementHeight: 800,
      offsetLeftInElement: 0,
      offsetTopInElement: 250,
      renderedWidth: 600,
      renderedHeight: 300,
    });
    // local left = 0.2 = 20%, right = 1 - 0.6 = 40%
    // local top = (250 + 0.6*300)/800 = 430/800 = 53.75%
    // local bottom = 1 - (250 + 0.9*300)/800 = 1 - 520/800 = 35%
    expect(
      getImageStyle({
        zoomMode: 'fit',
        panX: 0,
        panY: 0,
        rotation: 90,
        zoomLevel: 1,
        isFullResolutionReady: true,
        metadata: null,
        pendingCropPreview: crop,
        cropPreviewLayout: layout90,
        isCropMode: false,
      }).clipPath
    ).toBe('inset(53.75% 40% 35% 20%)');

    // 270deg CW: same bounds/layout as 90deg; inverse local rect: lx = 1-(y+h)=0.4, ly=x=0.1, lw=0.4, lh=0.3
    const bounds270 = getRenderedImageBounds({
      containerRect,
      image,
      imageRect: imageRect0,
      metadata: null,
      zoomMode: 'fit',
      rotation: 270,
    });
    expect(bounds270).toEqual({ left: 250, top: 0, width: 300, height: 600 });
    const layout270 = getCropPreviewLayout({
      containerRect,
      imageRect: imageRect0,
      renderedBounds: bounds270,
      rotation: 270,
    });
    // local left = 40%, right = 1 - 0.8 = 20%
    // local top = (250 + 0.1*300)/800 = 280/800 = 35%
    // local bottom = 1 - (250 + 0.4*300)/800 = 1 - 370/800 = 53.75%
    expect(
      getImageStyle({
        zoomMode: 'fit',
        panX: 0,
        panY: 0,
        rotation: 270,
        zoomLevel: 1,
        isFullResolutionReady: true,
        metadata: null,
        pendingCropPreview: crop,
        cropPreviewLayout: layout270,
        isCropMode: false,
      }).clipPath
    ).toBe('inset(35% 20% 53.75% 40%)');
  });
});
