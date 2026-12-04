import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { AiSettingsSection } from '../AiSettingsSection';
import { useAiStore } from '../../state/aiStore';

describe('AiSettingsSection', () => {
  beforeEach(() => {
    useAiStore.setState({
      status: null,
      statusLoading: false,
      statusError: null,
      activeJob: null,
      refreshStatus: vi.fn().mockResolvedValue(null),
      startDownloadModel: vi.fn().mockResolvedValue(undefined),
      removeModel: vi.fn().mockResolvedValue(undefined),
      clearEmbeddingCache: vi.fn().mockResolvedValue(undefined),
      cancelJob: vi.fn().mockResolvedValue(undefined),
    });
  });

  it('shows Not installed and triggers Download model when clicked', () => {
    const startDownloadModel = vi.fn().mockResolvedValue(undefined);
    useAiStore.setState({
      status: {
        ready: false,
        modelInstalled: false,
        runtimeInstalled: false,
        modelId: 'clip-vit-base-patch32-int8',
        modelName: 'CLIP ViT-B/32 Vision (INT8 CPU)',
        modelSizeBytes: 0,
        runtimeSizeBytes: 0,
        expectedDownloadBytes: 117_000_000,
        embeddingCacheSizeBytes: 0,
        embeddingCacheEntries: 0,
        totalDiskUsageBytes: 0,
        executionProvider: 'CPU',
        platformSupported: true,
      },
      startDownloadModel,
    });

    render(<AiSettingsSection />);
    expect(screen.getByTestId('ai-status-label')).toHaveTextContent('Not installed');
    fireEvent.click(screen.getByRole('button', { name: 'Download model' }));
    expect(startDownloadModel).toHaveBeenCalledTimes(1);
  });

  it('shows Ready (CPU) with Remove model and Clear embedding cache controls', () => {
    const removeModel = vi.fn().mockResolvedValue(undefined);
    const clearEmbeddingCache = vi.fn().mockResolvedValue(undefined);
    useAiStore.setState({
      status: {
        ready: true,
        modelInstalled: true,
        runtimeInstalled: true,
        modelId: 'clip-vit-base-patch32-int8',
        modelName: 'CLIP ViT-B/32 Vision (INT8 CPU)',
        modelSizeBytes: 89_000_000,
        runtimeSizeBytes: 28_000_000,
        expectedDownloadBytes: 117_000_000,
        embeddingCacheSizeBytes: 204_800,
        embeddingCacheEntries: 42,
        totalDiskUsageBytes: 117_204_800,
        executionProvider: 'CPU',
        platformSupported: true,
      },
      removeModel,
      clearEmbeddingCache,
    });

    render(<AiSettingsSection />);
    expect(screen.getByTestId('ai-status-label')).toHaveTextContent('Ready (CPU)');
    expect(screen.getByTestId('ai-disk-usage')).toHaveTextContent('42 items');

    fireEvent.click(screen.getByRole('button', { name: 'Remove model' }));
    expect(removeModel).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Clear embedding cache' }));
    expect(clearEmbeddingCache).toHaveBeenCalledTimes(1);
  });
});
