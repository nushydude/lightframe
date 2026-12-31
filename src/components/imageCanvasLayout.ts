import type { CSSProperties } from 'react';
import type { NormalizedCropRect } from '../services/cropMath';
import type { ImageMetadata } from '../types/image';
import type { ZoomMode } from '../state/viewerStore';
import { getPreviewClipPath, type CropPreviewLayout } from './cropPreview';

export type ImageStyleOptions = {
  zoomMode: ZoomMode;
  panX: number;
  panY: number;
  rotation: number;
  zoomLevel: number;
  isFullResolutionReady: boolean;
  metadata: ImageMetadata | null;
  pendingCropPreview: NormalizedCropRect | null;
  cropPreviewLayout?: CropPreviewLayout | null;
  isCropMode: boolean;
};

function getRotationTransform(rotation: number): string {
  return rotation !== 0 ? `rotate(${rotation}deg)` : '';
}

function applyZoomStyle(
  style: CSSProperties,
  {
    zoomMode,
    panX,
    panY,
    rotation,
    zoomLevel,
  }: Pick<ImageStyleOptions, 'zoomMode' | 'panX' | 'panY' | 'rotation' | 'zoomLevel'>
): void {
  const rotationStr = getRotationTransform(rotation);

  if (zoomMode === 'actual') {
    style.transform = `translate(${panX}px, ${panY}px) ${rotationStr}`;
    style.maxWidth = 'none';
    style.maxHeight = 'none';
    return;
  }

  if (zoomMode === 'custom') {
    style.transform = `translate(${panX}px, ${panY}px) scale(${zoomLevel}) ${rotationStr}`;
    style.maxWidth = 'none';
    style.maxHeight = 'none';
    return;
  }

  if (zoomMode === 'fill') {
    style.width = '100%';
    style.height = '100%';
    style.objectFit = 'cover';
    style.transform = rotationStr;
    return;
  }

  style.transform = rotationStr;
  if (rotation === 90 || rotation === 270) {
    style.maxWidth = '100vh';
    style.maxHeight = '100vw';
  }
}

function applyPreviewDimensions(
  style: CSSProperties,
  {
    zoomMode,
    isFullResolutionReady,
    metadata,
  }: Pick<ImageStyleOptions, 'zoomMode' | 'isFullResolutionReady' | 'metadata'>
): void {
  const shouldPinPreviewSize =
    !isFullResolutionReady &&
    metadata?.width != null &&
    metadata?.height != null &&
    (zoomMode === 'actual' || zoomMode === 'custom');

  if (!shouldPinPreviewSize) return;

  style.width = `${metadata.width}px`;
  style.height = `${metadata.height}px`;
}

function applyCropPreviewStyle(
  style: CSSProperties,
  {
    pendingCropPreview,
    cropPreviewLayout,
    isCropMode,
    rotation,
  }: Pick<ImageStyleOptions, 'pendingCropPreview' | 'cropPreviewLayout' | 'isCropMode' | 'rotation'>
): void {
  if (!pendingCropPreview || isCropMode) return;

  style.clipPath = getPreviewClipPath(pendingCropPreview, cropPreviewLayout, rotation);
  style.transformOrigin = 'center center';
}

/** Composes the image display style from zoom, metadata, and crop-preview state. */
export function getImageStyle(options: ImageStyleOptions): CSSProperties {
  const style: CSSProperties = {};
  applyZoomStyle(style, options);
  applyPreviewDimensions(style, options);
  applyCropPreviewStyle(style, options);
  return style;
}

export type ImageBounds = {
  left: number;
  top: number;
  width: number;
  height: number;
};

function isQuarterTurnRotation(rotation: number): boolean {
  const normalized = (((Math.round(rotation / 90) * 90) % 360) + 360) % 360;
  return normalized === 90 || normalized === 270;
}

/** Returns the visible image rectangle, correcting letterbox and cover offsets in fit/fill modes. */
export function getRenderedImageBounds({
  containerRect,
  image,
  imageRect,
  metadata,
  zoomMode,
  rotation = 0,
}: {
  containerRect: DOMRect;
  image: HTMLImageElement;
  imageRect: DOMRect;
  metadata: ImageMetadata | null;
  zoomMode: ZoomMode;
  rotation?: number;
}): ImageBounds {
  const baseBounds = {
    left: imageRect.left - containerRect.left,
    top: imageRect.top - containerRect.top,
    width: imageRect.width,
    height: imageRect.height,
  };

  if (zoomMode !== 'fit' && zoomMode !== 'fill') return baseBounds;

  const naturalWidth = image.naturalWidth || metadata?.width || 0;
  const naturalHeight = image.naturalHeight || metadata?.height || 0;
  const quarterTurn = isQuarterTurnRotation(rotation);
  const intrinsicWidth = quarterTurn ? naturalHeight : naturalWidth;
  const intrinsicHeight = quarterTurn ? naturalWidth : naturalHeight;
  if (
    intrinsicWidth <= 0 ||
    intrinsicHeight <= 0 ||
    imageRect.width <= 0 ||
    imageRect.height <= 0
  ) {
    return baseBounds;
  }

  const scale =
    zoomMode === 'fill'
      ? Math.max(imageRect.width / intrinsicWidth, imageRect.height / intrinsicHeight)
      : Math.min(imageRect.width / intrinsicWidth, imageRect.height / intrinsicHeight);
  const width = intrinsicWidth * scale;
  const height = intrinsicHeight * scale;

  return {
    left: baseBounds.left + (imageRect.width - width) / 2,
    top: baseBounds.top + (imageRect.height - height) / 2,
    width,
    height,
  };
}

export function getCropPreviewLayout({
  containerRect,
  imageRect,
  renderedBounds,
  rotation = 0,
}: {
  containerRect: DOMRect;
  imageRect: DOMRect;
  renderedBounds: ImageBounds;
  rotation?: number;
}): CropPreviewLayout {
  if (isQuarterTurnRotation(rotation)) {
    // CSS clip-path is evaluated in the element's pre-transform coordinate box.
    // A 90/270deg rotation swaps width and height between pre-transform and post-transform rects.
    const elementWidth = imageRect.height;
    const elementHeight = imageRect.width;
    const renderedWidth = renderedBounds.height;
    const renderedHeight = renderedBounds.width;
    return {
      elementWidth,
      elementHeight,
      offsetLeftInElement: (elementWidth - renderedWidth) / 2,
      offsetTopInElement: (elementHeight - renderedHeight) / 2,
      renderedWidth,
      renderedHeight,
    };
  }

  const elementLeft = imageRect.left - containerRect.left;
  const elementTop = imageRect.top - containerRect.top;
  return {
    elementWidth: imageRect.width,
    elementHeight: imageRect.height,
    offsetLeftInElement: renderedBounds.left - elementLeft,
    offsetTopInElement: renderedBounds.top - elementTop,
    renderedWidth: renderedBounds.width,
    renderedHeight: renderedBounds.height,
  };
}
