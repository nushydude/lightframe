import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { SettingsPanel } from './SettingsPanel';
import { useSettingsStore } from '../state/settingsStore';
import { useViewerStore } from '../state/viewerStore';
import { DEFAULT_SETTINGS } from '../types/settings';
import { grantDestination, grantExternalEditor } from '../services/folderSession';
import * as tauriCommands from '../services/tauriCommands';

vi.mock(import('../services/folderSession'), async (importOriginal) => ({
  ...(await importOriginal()),
  grantDestination: vi.fn(),
  grantExternalEditor: vi.fn(),
}));

describe('SettingsPanel', () => {
  it('stores the display path selected by the native destination grant dialog', async () => {
    const updateSettings = vi
      .spyOn(useSettingsStore.getState(), 'updateSettings')
      .mockResolvedValue(true);
    vi.mocked(grantDestination).mockResolvedValue({ grantId: 'dest-grant', path: 'D:/Picks' });
    render(<SettingsPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'Add folder' }));
    await waitFor(() =>
      expect(updateSettings).toHaveBeenCalledWith({
        quickDestinations: [expect.objectContaining({ path: 'D:/Picks', label: 'Picks' })],
      })
    );
    expect(grantDestination).toHaveBeenCalledWith();
    updateSettings.mockRestore();
  });

  it('stores the editor display hint selected by the native editor grant dialog', async () => {
    const updateSettings = vi
      .spyOn(useSettingsStore.getState(), 'updateSettings')
      .mockResolvedValue(true);
    vi.mocked(grantExternalEditor).mockResolvedValue({
      grantId: 'editor-grant',
      path: 'C:/Apps/editor.exe',
    });
    render(<SettingsPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'Choose app' }));
    await waitFor(() =>
      expect(updateSettings).toHaveBeenCalledWith({
        externalEditorPath: 'C:/Apps/editor.exe',
        externalEditorLabel: 'editor',
      })
    );
    expect(grantExternalEditor).toHaveBeenCalledWith();
    updateSettings.mockRestore();
  });

  beforeEach(() => {
    useSettingsStore.setState((state) => ({
      ...state,
      settings: DEFAULT_SETTINGS,
      isLoaded: true,
      loadStatus: 'idle',
      saveStatus: 'idle',
      saveError: null,
      loadError: null,
    }));
    useViewerStore.getState().reset();
    vi.mocked(invoke).mockImplementation(async (command: string) => {
      if (command === 'get_codec_health') {
        return {
          platform: 'windows',
          entries: [],
          generatedCache: {
            buckets: [],
            totalFileCount: 0,
            totalSizeBytes: 0,
            rawNativeFailureCount: 0,
          },
          runtimeStats: {
            nativePreviewTiming: { sampleCount: 0, totalMs: 0, maxMs: 0 },
            rustPreviewTiming: { sampleCount: 0, totalMs: 0, maxMs: 0 },
            placeholderPreviewTiming: { sampleCount: 0, totalMs: 0, maxMs: 0 },
            nativeTileTiming: { sampleCount: 0, totalMs: 0, maxMs: 0 },
            rustTileTiming: { sampleCount: 0, totalMs: 0, maxMs: 0 },
            thumbnailCacheHits: 0,
            previewCacheHits: 0,
            tileCacheHits: 0,
            nativeThumbnailGenerations: 0,
            nativePreviewGenerations: 0,
            rustThumbnailGenerations: 0,
            rustPreviewGenerations: 0,
            placeholderThumbnailGenerations: 0,
            placeholderPreviewGenerations: 0,
            tileGenerations: 0,
            resourcePolicyRejections: 0,
          },
        };
      }

      return {};
    });
  });

  it('renders the diagnostics section without entering a render loop', async () => {
    render(<SettingsPanel />);

    expect(screen.getByRole('dialog', { name: 'Settings' })).toBeInTheDocument();
    expect(screen.getByText('Diagnostics')).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByText('Format Support')).toBeInTheDocument();
    });
  });

  it.each([true, false])(
    'reports diagnostics saved only when native saving succeeds (%s)',
    async (saved) => {
      const saveSnapshot = vi
        .spyOn(tauriCommands, 'saveDiagnosticsSnapshot')
        .mockResolvedValueOnce(saved);
      render(<SettingsPanel />);
      const saveButton = screen.getByRole('button', { name: 'Save JSON' });
      fireEvent.click(saveButton);
      await waitFor(() => expect(saveSnapshot).toHaveBeenCalledWith(expect.any(String)));
      await waitFor(() => expect(saveButton).toBeEnabled());
      expect(screen.queryByText('Diagnostics saved') !== null).toBe(saved);
      saveSnapshot.mockRestore();
    }
  );

  it('renders the update channel setting', async () => {
    render(<SettingsPanel />);

    expect(screen.getByLabelText('Update channel')).toHaveValue('stable');
    expect(screen.getByText('Preview / beta releases')).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.getByText('Format Support')).toBeInTheDocument();
    });
  });

  it('updates the slideshow direction setting', async () => {
    render(<SettingsPanel />);

    const select = screen.getByLabelText('Slideshow direction');
    expect(select).toHaveValue('forward');

    fireEvent.change(select, { target: { value: 'reverse' } });

    await waitFor(() => {
      expect(useSettingsStore.getState().settings.slideshowDirection).toBe('reverse');
    });
  });

  it('persists the image caption visibility setting', async () => {
    render(<SettingsPanel />);

    const toggle = screen.getByLabelText('Show image captions');
    expect(toggle).toBeChecked();

    fireEvent.click(toggle);

    await waitFor(() => {
      expect(useSettingsStore.getState().settings.showImageCaptions).toBe(false);
    });
  });

  it('persists skip delete confirmation and XMP sidecar sync settings', async () => {
    render(<SettingsPanel />);

    const skipToggle = screen.getByLabelText('Skip delete confirmation');
    expect(skipToggle).not.toBeChecked();
    fireEvent.click(skipToggle);
    await waitFor(() => {
      expect(useSettingsStore.getState().settings.skipDeleteConfirmation).toBe(true);
    });

    const xmpToggle = screen.getByLabelText('Sync curation to XMP sidecars');
    expect(xmpToggle).not.toBeChecked();
    fireEvent.click(xmpToggle);
    await waitFor(() => {
      expect(useSettingsStore.getState().settings.syncCurationToXmpSidecar).toBe(true);
    });
  });

  it('shows saving state and a retryable save error', async () => {
    const retrySaveSettings = vi.fn().mockResolvedValue(true);
    useSettingsStore.setState({
      saveStatus: 'saving',
      saveError: null,
      loadError: null,
      retrySaveSettings,
    });

    render(<SettingsPanel />);
    expect(screen.getByRole('status')).toHaveTextContent('Saving settings…');

    useSettingsStore.setState({ saveStatus: 'error', saveError: 'disk full' });
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Settings could not be saved. disk full'
    );
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(retrySaveSettings).toHaveBeenCalledTimes(1);
  });

  it('shows load errors separately with recovery actions, surfaces reset save errors, and disables buttons while saving', async () => {
    const loadSettings = vi.fn().mockResolvedValue(undefined);
    const resetSettingsAfterLoadError = vi.fn().mockResolvedValue(true);
    useSettingsStore.setState({
      saveStatus: 'error',
      saveError: 'disk write failed',
      loadStatus: 'error',
      loadError: 'settings file unavailable',
      loadSettings,
      resetSettingsAfterLoadError,
    });

    render(<SettingsPanel />);

    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent(
      'Saved settings could not be loaded. Defaults are in use. settings file unavailable'
    );
    expect(alert).toHaveTextContent('Reset failed: disk write failed');
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry Load' }));
    expect(loadSettings).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Reset Saved Settings' }));
    expect(resetSettingsAfterLoadError).toHaveBeenCalledTimes(1);

    useSettingsStore.setState({ saveStatus: 'saving' });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Retry Load' })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Reset Saved Settings' })).toBeDisabled();
    });
  });

  it('copies an enriched crash report and opens the logs folder from Diagnostics', async () => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) },
    });
    const getLogsSpy = vi.spyOn(tauriCommands, 'getDiagnosticsLogs').mockResolvedValue({
      logDir: 'logs',
      recentLines: ['[INFO] app ready'],
      lastPanic: {
        timestamp: '2026-06-01T00:00:00Z',
        version: '9.7.0',
        thread: 'main',
        location: 'src-tauri/src/lib.rs:50:1',
        message: 'boom at C:\\Users\\Alice\\photo.jpg',
        backtracePreview: '0: backtrace',
      },
      settingsQuarantineNotice: null,
    });
    const getAiStatusSpy = vi.spyOn(tauriCommands, 'getAiStatus').mockResolvedValue({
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
      modelId: 'clip',
      modelName: 'CLIP',
      modelPath: 'C:\\Users\\Alice\\AppData\\Local\\clip.onnx',
      runtimePath: 'C:\\Users\\Alice\\AppData\\Local\\onnxruntime.dll',
      modelSizeBytes: 10,
      runtimeSizeBytes: 20,
      expectedDownloadBytes: 0,
      embeddingCacheSizeBytes: 0,
      embeddingCacheEntries: 0,
      totalDiskUsageBytes: 30,
      executionProvider: 'CPU',
      platformSupported: true,
    });
    const openLogsSpy = vi.spyOn(tauriCommands, 'openLogsFolder').mockResolvedValue(undefined);

    render(<SettingsPanel />);

    expect(await screen.findByText(/Last recorded crash/)).toHaveTextContent(
      'boom at [redacted-path]'
    );

    fireEvent.click(screen.getByRole('button', { name: 'Copy Crash Report' }));

    await waitFor(() => {
      expect(screen.getByText('Crash report copied')).toBeInTheDocument();
    });

    const reportText = vi.mocked(navigator.clipboard.writeText).mock.calls[0]?.[0] ?? '';
    expect(reportText).toContain('LightFrame Crash Report');
    expect(reportText).toContain('boom at [redacted-path]');
    expect(reportText).toContain('Model Path: [redacted-path]');
    expect(reportText).not.toContain('C:\\Users\\Alice');

    fireEvent.click(screen.getByRole('button', { name: 'Open Logs Folder' }));
    await waitFor(() => expect(openLogsSpy).toHaveBeenCalledTimes(1));

    getLogsSpy.mockRestore();
    getAiStatusSpy.mockRestore();
    openLogsSpy.mockRestore();
  });

  it('renders human-readable labels for folderIndex and tempFallback generated cache buckets', async () => {
    const getCodecHealthSpy = vi.spyOn(tauriCommands, 'getCodecHealth').mockResolvedValue({
      platform: 'windows',
      entries: [],
      generatedCache: {
        buckets: [
          { scope: 'folderIndex', path: 'C:/cache/folder-index', fileCount: 12, sizeBytes: 4096 },
          { scope: 'tempFallback', path: 'C:/temp/fallback', fileCount: 3, sizeBytes: 2048 },
        ],
        totalFileCount: 15,
        totalSizeBytes: 6144,
        rawNativeFailureCount: 0,
      },
      runtimeStats: {
        nativePreviewTiming: { sampleCount: 0, totalMs: 0, maxMs: 0 },
        rustPreviewTiming: { sampleCount: 0, totalMs: 0, maxMs: 0 },
        placeholderPreviewTiming: { sampleCount: 0, totalMs: 0, maxMs: 0 },
        nativeTileTiming: { sampleCount: 0, totalMs: 0, maxMs: 0 },
        rustTileTiming: { sampleCount: 0, totalMs: 0, maxMs: 0 },
        thumbnailCacheHits: 0,
        previewCacheHits: 0,
        tileCacheHits: 0,
        nativeThumbnailGenerations: 0,
        nativePreviewGenerations: 0,
        rustThumbnailGenerations: 0,
        rustPreviewGenerations: 0,
        jpegReducedThumbnailDecodes: 0,
        jpegReducedPreviewDecodes: 0,
        jpegFullDecodes: 0,
        jpegFallbackDecodes: 0,
        jpegReducedMaxOutputWidth: 0,
        jpegReducedMaxOutputHeight: 0,
        jpegFullMaxOutputWidth: 0,
        jpegFullMaxOutputHeight: 0,
        placeholderThumbnailGenerations: 0,
        placeholderPreviewGenerations: 0,
        tileGenerations: 0,
        resourcePolicyRejections: 0,
      },
    });

    render(<SettingsPanel />);

    expect(await screen.findByText('Folder Index')).toBeInTheDocument();
    expect(await screen.findByText('Temp Fallback')).toBeInTheDocument();

    getCodecHealthSpy.mockRestore();
  });

  it('sets aria-modal, closes on Escape, and restores focus on unmount', () => {
    const trigger = document.createElement('button');
    trigger.textContent = 'Open Settings';
    document.body.appendChild(trigger);
    trigger.focus();

    const setShowSettings = vi.fn();
    useViewerStore.setState({ showSettings: true, setShowSettings });

    const { unmount } = render(<SettingsPanel />);
    const dialog = screen.getByRole('dialog', { name: 'Settings' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog.contains(document.activeElement)).toBe(true);

    fireEvent.keyDown(dialog, { key: 'Escape' });
    expect(setShowSettings).toHaveBeenCalledWith(false);

    unmount();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });

  it('reads fresh quickDestinations after grantDestination resolves so concurrent updates are preserved', async () => {
    let resolveGrant!: (value: { grantId: string; path: string }) => void;
    vi.mocked(grantDestination).mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveGrant = resolve;
        })
    );
    const updateSettings = vi
      .spyOn(useSettingsStore.getState(), 'updateSettings')
      .mockResolvedValue(true);

    render(<SettingsPanel />);
    fireEvent.click(screen.getByRole('button', { name: 'Add folder' }));

    // Simulate a concurrent quickDestination addition while the native picker is open
    useSettingsStore.setState((state) => ({
      ...state,
      settings: {
        ...state.settings,
        quickDestinations: [{ id: 'existing-1', label: 'Existing', path: 'D:/Existing' }],
      },
    }));

    resolveGrant({ grantId: 'dest-2', path: 'D:/Picks' });

    await waitFor(() =>
      expect(updateSettings).toHaveBeenCalledWith({
        quickDestinations: [
          { id: 'existing-1', label: 'Existing', path: 'D:/Existing' },
          expect.objectContaining({ path: 'D:/Picks', label: 'Picks' }),
        ],
      })
    );
    updateSettings.mockRestore();
  });

  it('ignores CodecHealthSettings async resolution after unmount', async () => {
    let resolveHealth!: (value: tauriCommands.CodecHealthReport) => void;
    const getCodecHealthSpy = vi.spyOn(tauriCommands, 'getCodecHealth').mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveHealth = resolve;
        })
    );
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    try {
      const { unmount } = render(<SettingsPanel />);
      unmount();

      resolveHealth({
        platform: 'windows',
        entries: [],
        generatedCache: {
          buckets: [],
          totalFileCount: 0,
          totalSizeBytes: 0,
          rawNativeFailureCount: 0,
        },
        runtimeStats: {
          nativePreviewTiming: { sampleCount: 0, totalMs: 0, maxMs: 0 },
          rustPreviewTiming: { sampleCount: 0, totalMs: 0, maxMs: 0 },
          placeholderPreviewTiming: { sampleCount: 0, totalMs: 0, maxMs: 0 },
          nativeTileTiming: { sampleCount: 0, totalMs: 0, maxMs: 0 },
          rustTileTiming: { sampleCount: 0, totalMs: 0, maxMs: 0 },
          thumbnailCacheHits: 0,
          previewCacheHits: 0,
          tileCacheHits: 0,
          nativeThumbnailGenerations: 0,
          nativePreviewGenerations: 0,
          rustThumbnailGenerations: 0,
          rustPreviewGenerations: 0,
          jpegReducedThumbnailDecodes: 0,
          jpegReducedPreviewDecodes: 0,
          jpegFullDecodes: 0,
          jpegFallbackDecodes: 0,
          jpegReducedMaxOutputWidth: 0,
          jpegReducedMaxOutputHeight: 0,
          jpegFullMaxOutputWidth: 0,
          jpegFullMaxOutputHeight: 0,
          placeholderThumbnailGenerations: 0,
          placeholderPreviewGenerations: 0,
          tileGenerations: 0,
          resourcePolicyRejections: 0,
        },
      });
      await Promise.resolve();
      await Promise.resolve();

      expect(consoleErrorSpy).not.toHaveBeenCalled();
    } finally {
      consoleErrorSpy.mockRestore();
      getCodecHealthSpy.mockRestore();
    }
  });
});
