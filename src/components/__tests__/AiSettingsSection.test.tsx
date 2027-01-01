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

  it('shows Not installed and triggers Download models when clicked', () => {
    const startDownloadModel = vi.fn().mockResolvedValue(undefined);
    useAiStore.setState({
      status: {
        ready: false,
        semanticSearchReady: false,
        faceDetectionReady: false,
        cutoutReady: false,
        modelInstalled: false,
        textModelInstalled: false,
        tokenizerInstalled: false,
        faceModelInstalled: false,
        cutoutModelInstalled: false,
        runtimeInstalled: false,
        modelId: 'clip-vit-base-patch32-int8',
        modelName: 'CLIP ViT-B/32 Vision + Text (INT8 CPU)',
        modelSizeBytes: 0,
        runtimeSizeBytes: 0,
        expectedDownloadBytes: 184_000_000,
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
    fireEvent.click(screen.getByRole('button', { name: 'Download models' }));
    expect(startDownloadModel).toHaveBeenCalledTimes(1);
  });

  it('shows Ready (CPU · Vision + Text) with Remove models and Clear embedding cache controls', () => {
    const removeModel = vi.fn().mockResolvedValue(undefined);
    const clearEmbeddingCache = vi.fn().mockResolvedValue(undefined);
    useAiStore.setState({
      status: {
        ready: true,
        semanticSearchReady: true,
        faceDetectionReady: true,
        cutoutReady: true,
        modelInstalled: true,
        textModelInstalled: true,
        tokenizerInstalled: true,
        faceModelInstalled: true,
        cutoutModelInstalled: true,
        runtimeInstalled: true,
        modelId: 'clip-vit-base-patch32-int8',
        modelName: 'CLIP ViT-B/32 Vision + Text (INT8 CPU)',
        modelSizeBytes: 155_800_000,
        runtimeSizeBytes: 28_500_000,
        expectedDownloadBytes: 184_300_000,
        embeddingCacheSizeBytes: 204_800,
        embeddingCacheEntries: 42,
        totalDiskUsageBytes: 184_504_800,
        executionProvider: 'CPU',
        platformSupported: true,
      },
      removeModel,
      clearEmbeddingCache,
    });

    render(<AiSettingsSection />);
    expect(screen.getByTestId('ai-status-label')).toHaveTextContent(
      'Ready (CPU · Vision + Text + Faces + Cutout)'
    );
    expect(screen.getByTestId('ai-disk-usage')).toHaveTextContent('42 items');
    expect(screen.queryByRole('button', { name: /Download/i })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Remove models' }));
    expect(removeModel).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Clear embedding cache' }));
    expect(clearEmbeddingCache).toHaveBeenCalledTimes(1);
  });

  it('shows accurate partial-install status when YuNet or U²-Net-p is missing and allows both downloading missing models and removing installed ones', () => {
    const startDownloadModel = vi.fn().mockResolvedValue(undefined);
    const removeModel = vi.fn().mockResolvedValue(undefined);
    useAiStore.setState({
      status: {
        ready: true,
        semanticSearchReady: true,
        faceDetectionReady: false,
        cutoutReady: false,
        modelInstalled: true,
        textModelInstalled: true,
        tokenizerInstalled: true,
        faceModelInstalled: false,
        cutoutModelInstalled: false,
        runtimeInstalled: true,
        modelId: 'clip-vit-base-patch32-int8',
        modelName: 'CLIP ViT-B/32 Vision + Text (INT8 CPU)',
        modelSizeBytes: 150_000_000,
        runtimeSizeBytes: 28_500_000,
        expectedDownloadBytes: 184_300_000,
        embeddingCacheSizeBytes: 0,
        embeddingCacheEntries: 0,
        totalDiskUsageBytes: 178_500_000,
        executionProvider: 'CPU',
        platformSupported: true,
      },
      startDownloadModel,
      removeModel,
    });

    render(<AiSettingsSection />);
    expect(screen.getByTestId('ai-status-label')).toHaveTextContent(
      'Partially installed (missing YuNet, U²-Net-p)'
    );

    fireEvent.click(screen.getByRole('button', { name: 'Download missing models' }));
    expect(startDownloadModel).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Remove models' }));
    expect(removeModel).toHaveBeenCalledTimes(1);
  });

  it('shows partial-install status and Remove models when only YuNet/U²-Net-p or runtime is installed without CLIP', () => {
    const startDownloadModel = vi.fn().mockResolvedValue(undefined);
    const removeModel = vi.fn().mockResolvedValue(undefined);
    useAiStore.setState({
      status: {
        ready: false,
        semanticSearchReady: false,
        faceDetectionReady: true,
        cutoutReady: false,
        modelInstalled: false,
        textModelInstalled: false,
        tokenizerInstalled: false,
        faceModelInstalled: true,
        cutoutModelInstalled: false,
        runtimeInstalled: true,
        modelId: 'clip-vit-base-patch32-int8',
        modelName: 'CLIP ViT-B/32 Vision + Text (INT8 CPU)',
        modelSizeBytes: 350_000,
        runtimeSizeBytes: 28_500_000,
        expectedDownloadBytes: 184_300_000,
        embeddingCacheSizeBytes: 0,
        embeddingCacheEntries: 0,
        totalDiskUsageBytes: 28_850_000,
        executionProvider: 'CPU',
        platformSupported: true,
      },
      startDownloadModel,
      removeModel,
    });

    render(<AiSettingsSection />);
    expect(screen.getByTestId('ai-status-label')).toHaveTextContent(
      'Partially installed (missing CLIP Vision, CLIP Text, U²-Net-p)'
    );

    fireEvent.click(screen.getByRole('button', { name: 'Download missing models' }));
    expect(startDownloadModel).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Remove models' }));
    expect(removeModel).toHaveBeenCalledTimes(1);
  });
});
