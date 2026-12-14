import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ContactSheetQuickPreview } from './ContactSheetQuickPreview';
import type { ContactSheetSearchResult } from '../services/contactSheetSearch';
import { useViewerStore } from '../state/viewerStore';

const {
  getCachedThumbnailMock,
  getPreviewAssetMock,
  getSharedImageMetadataMock,
  requestFullAssetMock,
} = vi.hoisted(() => ({
  getCachedThumbnailMock: vi.fn(),
  getPreviewAssetMock: vi.fn(),
  getSharedImageMetadataMock: vi.fn(),
  requestFullAssetMock: vi.fn(),
}));

vi.mock('../services/thumbnailCache', () => ({
  getCachedThumbnail: getCachedThumbnailMock,
}));

vi.mock('../services/imageAssetCache', () => ({
  getPreviewAsset: getPreviewAssetMock,
  requestFullAsset: requestFullAssetMock,
}));

vi.mock('../services/imageMetadataCache', () => ({
  getSharedImageMetadata: getSharedImageMetadataMock,
}));

function createResult(name: string, sourceIndex = 0): ContactSheetSearchResult {
  return {
    sourceIndex,
    image: {
      path: `C:/images/${name}`,
      file_name: name,
      extension: 'jpg',
      size_bytes: 1024,
      modified_at: '100',
    },
  };
}

describe('ContactSheetQuickPreview', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useViewerStore.getState().reset();
    getCachedThumbnailMock.mockReturnValue('blob:thumb-a');
    getPreviewAssetMock.mockResolvedValue('blob:preview-a');
    getSharedImageMetadataMock.mockResolvedValue({
      width: 1200,
      height: 900,
      file_size_bytes: 1024,
      format: 'JPEG',
      codec_backend: 'rust_image',
      detail_backend: 'rust_image',
      detail_supported: true,
      native_decode_supported: true,
      rust_decode_supported: true,
    });
    requestFullAssetMock.mockResolvedValue('asset://full-a');
  });

  it('progressively loads thumbnail, preview, and full asset on zoom', async () => {
    render(
      <ContactSheetQuickPreview
        result={createResult('a.jpg', 0)}
        resultIndex={0}
        totalResults={3}
        isFavorite={false}
        isMarked={false}
        onClose={vi.fn()}
        onOpenInViewer={vi.fn()}
        onStep={vi.fn()}
        onToggleFavorite={vi.fn()}
        onToggleMark={vi.fn()}
        onCopyImage={vi.fn()}
        onCopyPath={vi.fn()}
      />
    );

    const img = screen.getByRole('img', { name: 'a.jpg' });
    expect(img).toHaveAttribute('src', 'blob:thumb-a');
    expect(screen.getByText('1 / 3')).toBeInTheDocument();

    await waitFor(() => {
      expect(img).toHaveAttribute('src', 'blob:preview-a');
    });
    expect(requestFullAssetMock).not.toHaveBeenCalled();

    fireEvent.doubleClick(img);
    await waitFor(() => {
      expect(requestFullAssetMock).toHaveBeenCalledWith('C:/images/a.jpg', expect.any(Object));
      expect(img).toHaveAttribute('src', 'asset://full-a');
    });
    expect(screen.getByRole('button', { name: 'Reset zoom' })).toHaveTextContent('200%');

    fireEvent.click(screen.getByRole('button', { name: 'Reset zoom' }));
    expect(screen.getByRole('button', { name: 'Reset zoom' })).toHaveTextContent('100%');
  });

  it('blocks full-res decode when metadata fails full-resolution safety guards', async () => {
    getSharedImageMetadataMock.mockResolvedValue({
      width: 12000,
      height: 8000,
      file_size_bytes: 90_000_000,
      format: 'JPEG',
      codec_backend: 'rust_image',
      detail_backend: 'rust_image',
      detail_supported: true,
      native_decode_supported: false,
      rust_decode_supported: true,
    });

    render(
      <ContactSheetQuickPreview
        result={createResult('huge.jpg', 0)}
        resultIndex={0}
        totalResults={1}
        isFavorite={false}
        isMarked={false}
        onClose={vi.fn()}
        onOpenInViewer={vi.fn()}
        onStep={vi.fn()}
        onToggleFavorite={vi.fn()}
        onToggleMark={vi.fn()}
        onCopyImage={vi.fn()}
        onCopyPath={vi.fn()}
      />
    );

    const img = screen.getByRole('img', { name: 'huge.jpg' });
    await waitFor(() => {
      expect(img).toHaveAttribute('src', 'blob:preview-a');
    });

    fireEvent.doubleClick(img);
    await waitFor(() => {
      expect(getSharedImageMetadataMock).toHaveBeenCalledWith('C:/images/huge.jpg');
    });
    expect(requestFullAssetMock).not.toHaveBeenCalled();
    expect(img).toHaveAttribute('src', 'blob:preview-a');
  });

  it('promotes immediately to Viewer on a rapid 2nd click within 280ms', async () => {
    const onOpenInViewer = vi.fn();
    const onClose = vi.fn();
    const result = createResult('fast.jpg', 2);

    render(
      <ContactSheetQuickPreview
        result={result}
        resultIndex={2}
        totalResults={5}
        isFavorite={false}
        isMarked={false}
        openedFromTileAt={Date.now()}
        onClose={onClose}
        onOpenInViewer={onOpenInViewer}
        onStep={vi.fn()}
        onToggleFavorite={vi.fn()}
        onToggleMark={vi.fn()}
        onCopyImage={vi.fn()}
        onCopyPath={vi.fn()}
      />
    );

    fireEvent.click(screen.getByTestId('quick-preview-stage'));
    expect(onOpenInViewer).toHaveBeenCalledWith(result);
    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(getPreviewAssetMock).toHaveBeenCalled();
    });
  });

  it('supports keyboard stepping, actions, zoom keys, and backdrop/Escape dismissal', async () => {
    const onClose = vi.fn();
    const onOpenInViewer = vi.fn();
    const onStep = vi.fn();
    const onToggleFavorite = vi.fn();
    const onToggleMark = vi.fn();
    const onCopyImage = vi.fn();
    const onCopyPath = vi.fn();
    const result = createResult('photo.jpg', 1);

    render(
      <ContactSheetQuickPreview
        result={result}
        resultIndex={1}
        totalResults={3}
        isFavorite={true}
        isMarked={true}
        openedFromTileAt={Date.now() - 1000}
        onClose={onClose}
        onOpenInViewer={onOpenInViewer}
        onStep={onStep}
        onToggleFavorite={onToggleFavorite}
        onToggleMark={onToggleMark}
        onCopyImage={onCopyImage}
        onCopyPath={onCopyPath}
      />
    );

    await waitFor(() => {
      expect(screen.getByRole('img', { name: 'photo.jpg' })).toHaveAttribute(
        'src',
        'blob:preview-a'
      );
    });

    fireEvent.keyDown(window, { key: 'ArrowRight' });
    expect(onStep).toHaveBeenCalledWith(1);

    fireEvent.keyDown(window, { key: 'ArrowLeft' });
    expect(onStep).toHaveBeenCalledWith(-1);

    fireEvent.keyDown(window, { key: 'f' });
    expect(onToggleFavorite).toHaveBeenCalledWith('C:/images/photo.jpg');

    fireEvent.keyDown(window, { key: 'm' });
    expect(onToggleMark).toHaveBeenCalledWith('C:/images/photo.jpg');

    fireEvent.keyDown(window, { key: '1' });
    expect(screen.getByRole('button', { name: 'Reset zoom' })).toHaveTextContent('200%');

    fireEvent.keyDown(window, { key: '0' });
    expect(screen.getByRole('button', { name: 'Reset zoom' })).toHaveTextContent('100%');

    fireEvent.click(screen.getByRole('button', { name: 'Copy Image' }));
    expect(onCopyImage).toHaveBeenCalledWith('C:/images/photo.jpg');

    fireEvent.click(screen.getByRole('button', { name: 'Copy Path' }));
    expect(onCopyPath).toHaveBeenCalledWith('C:/images/photo.jpg');

    fireEvent.keyDown(window, { key: 'Enter' });
    expect(onOpenInViewer).toHaveBeenCalledWith(result);

    fireEvent.click(screen.getByTestId('quick-preview-stage'));
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('ignores stale preview resolutions after switching image path', async () => {
    let resolveFirst!: (url: string) => void;
    let resolveSecond!: (url: string) => void;
    getPreviewAssetMock
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            resolveFirst = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise<string>((resolve) => {
            resolveSecond = resolve;
          })
      );

    const { rerender } = render(
      <ContactSheetQuickPreview
        result={createResult('first.jpg', 0)}
        resultIndex={0}
        totalResults={2}
        isFavorite={false}
        isMarked={false}
        onClose={vi.fn()}
        onOpenInViewer={vi.fn()}
        onStep={vi.fn()}
        onToggleFavorite={vi.fn()}
        onToggleMark={vi.fn()}
        onCopyImage={vi.fn()}
        onCopyPath={vi.fn()}
      />
    );

    rerender(
      <ContactSheetQuickPreview
        result={createResult('second.jpg', 1)}
        resultIndex={1}
        totalResults={2}
        isFavorite={false}
        isMarked={false}
        onClose={vi.fn()}
        onOpenInViewer={vi.fn()}
        onStep={vi.fn()}
        onToggleFavorite={vi.fn()}
        onToggleMark={vi.fn()}
        onCopyImage={vi.fn()}
        onCopyPath={vi.fn()}
      />
    );

    resolveSecond('blob:preview-second');
    await waitFor(() => {
      expect(screen.getByRole('img', { name: 'second.jpg' })).toHaveAttribute(
        'src',
        'blob:preview-second'
      );
    });

    resolveFirst('blob:preview-first');
    await Promise.resolve();
    expect(screen.getByRole('img', { name: 'second.jpg' })).toHaveAttribute(
      'src',
      'blob:preview-second'
    );
  });

  it('ignores keyboard shortcuts when Settings, Command Palette, or an input is active', async () => {
    const onClose = vi.fn();
    const onOpenInViewer = vi.fn();
    const onToggleFavorite = vi.fn();
    const onToggleMark = vi.fn();

    render(
      <div>
        <input aria-label="External input" />
        <ContactSheetQuickPreview
          result={createResult('guarded.jpg', 0)}
          resultIndex={0}
          totalResults={2}
          isFavorite={false}
          isMarked={false}
          onClose={onClose}
          onOpenInViewer={onOpenInViewer}
          onStep={vi.fn()}
          onToggleFavorite={onToggleFavorite}
          onToggleMark={onToggleMark}
          onCopyImage={vi.fn()}
          onCopyPath={vi.fn()}
        />
      </div>
    );

    await waitFor(() => {
      expect(screen.getByRole('img', { name: 'guarded.jpg' })).toHaveAttribute(
        'src',
        'blob:preview-a'
      );
    });

    const input = screen.getByRole('textbox', { name: 'External input' });
    for (const key of ['Escape', 'f', 'm', 'Enter']) {
      fireEvent.keyDown(input, { key });
    }

    useViewerStore.setState({ showCommandPalette: true });
    for (const key of ['Escape', 'f', 'm', 'Enter']) {
      fireEvent.keyDown(window, { key });
    }

    useViewerStore.setState({ showCommandPalette: false, showSettings: true });
    for (const key of ['Escape', 'f', 'm', 'Enter']) {
      fireEvent.keyDown(window, { key });
    }

    expect(onClose).not.toHaveBeenCalled();
    expect(onOpenInViewer).not.toHaveBeenCalled();
    expect(onToggleFavorite).not.toHaveBeenCalled();
    expect(onToggleMark).not.toHaveBeenCalled();
  });
});
