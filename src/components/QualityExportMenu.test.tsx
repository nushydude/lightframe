import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { QualityExportMenu } from './QualityExportMenu';
import { grantOutput } from '../services/folderSession';
import { getImageMetadata, saveScaledCopy } from '../services/tauriCommands';
import { useEditQueueStore } from '../state/editQueueStore';
import { useToastStore } from '../state/toastStore';
import { useViewerStore } from '../state/viewerStore';

vi.mock(import('../services/folderSession'), async (importOriginal) => ({
  ...(await importOriginal()),
  grantOutput: vi.fn(),
}));

vi.mock('../services/imageAssetCache', () => ({
  getPreviewAsset: vi.fn(async () => ''),
}));

vi.mock(import('../services/tauriCommands'), async (importOriginal) => ({
  ...(await importOriginal()),
  getImageMetadata: vi.fn(),
  saveScaledCopy: vi.fn(),
}));

describe('QualityExportMenu', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useViewerStore.getState().reset();
    useEditQueueStore.getState().reset();
    useToastStore.getState().clearToasts();
    vi.mocked(getImageMetadata).mockResolvedValue({
      width: 1200,
      height: 800,
      file_size_bytes: 1000,
      format: 'JPEG',
    });
    vi.mocked(saveScaledCopy).mockResolvedValue(undefined);
  });

  it('builds scaled export paths without corrupting matching parent folder names or $ patterns', async () => {
    vi.mocked(grantOutput).mockImplementation(async (path: string) => ({
      grantId: 'output-grant',
      path,
    }));

    const { rerender } = render(
      <QualityExportMenu
        currentImagePath={'C:\\Photos\\cat.jpg\\cat.jpg'}
        onQueueOpened={vi.fn()}
      />
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    });

    expect(grantOutput).toHaveBeenCalledWith('C:\\Photos\\cat.jpg\\cat-scaled-1200x800.jpg');
    expect(saveScaledCopy).toHaveBeenCalledWith(
      'C:\\Photos\\cat.jpg\\cat.jpg',
      { grantId: 'output-grant', path: 'C:\\Photos\\cat.jpg\\cat-scaled-1200x800.jpg' },
      1200,
      800,
      0,
      0
    );

    vi.mocked(grantOutput).mockClear();
    rerender(
      <QualityExportMenu currentImagePath={'C:\\dir\\a$&b.png\\a$&b.png'} onQueueOpened={vi.fn()} />
    );

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    });

    expect(grantOutput).toHaveBeenCalledWith('C:\\dir\\a$&b.png\\a$&b-scaled-1200x800.png');
  });
});
