import { useEffect } from 'react';
import { useAiStore } from '../state/aiStore';
import type { AiJobSnapshot, AiStatus } from '../services/tauriCommands';

function formatAiBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value >= 10 || index === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[index]}`;
}

function isFullyReady(status: AiStatus | null): boolean {
  return Boolean(
    status?.ready && status.semanticSearchReady && status.faceDetectionReady && status.cutoutReady
  );
}

function hasAnyInstalledArtifacts(status: AiStatus | null): boolean {
  if (!status) return false;
  return Boolean(
    status.ready ||
    status.semanticSearchReady ||
    status.faceDetectionReady ||
    status.cutoutReady ||
    status.modelInstalled ||
    status.textModelInstalled ||
    status.tokenizerInstalled ||
    status.faceModelInstalled ||
    status.cutoutModelInstalled ||
    status.runtimeInstalled ||
    status.modelSizeBytes > 0 ||
    status.runtimeSizeBytes > 0
  );
}

function getMissingModelLabels(status: AiStatus): string[] {
  const missing: string[] = [];
  if (!status.runtimeInstalled) {
    missing.push('ONNX Runtime');
  }
  if (!status.modelInstalled || (status.runtimeInstalled && !status.ready)) {
    missing.push('CLIP Vision');
  }
  if (
    !status.textModelInstalled ||
    !status.tokenizerInstalled ||
    (status.ready && !status.semanticSearchReady)
  ) {
    missing.push('CLIP Text');
  }
  if (!status.faceModelInstalled || (status.runtimeInstalled && !status.faceDetectionReady)) {
    missing.push('YuNet');
  }
  if (!status.cutoutModelInstalled || (status.runtimeInstalled && !status.cutoutReady)) {
    missing.push('U²-Net-p');
  }
  return missing;
}

function getAiStatusLabel(status: AiStatus | null, loading: boolean): string {
  if (loading && !status) return 'Checking…';
  if (!status) return 'Not installed';
  if (isFullyReady(status)) {
    return 'Ready (CPU · Vision + Text + Faces + Cutout)';
  }
  if (hasAnyInstalledArtifacts(status)) {
    const missing = getMissingModelLabels(status);
    if (missing.length > 0) {
      return `Partially installed (missing ${missing.join(', ')})`;
    }
    return 'Partially installed';
  }
  return 'Not installed';
}

function formatDiskUsageSummary(status: AiStatus | null): string {
  const model = formatAiBytes(status?.modelSizeBytes ?? 0);
  const runtime = formatAiBytes(status?.runtimeSizeBytes ?? 0);
  const cache = formatAiBytes(status?.embeddingCacheSizeBytes ?? 0);
  const entries = status?.embeddingCacheEntries ?? 0;
  return `Model ${model} · Runtime ${runtime} · Cache ${cache} (${entries} items)`;
}

function AiArtifactActionButtons({
  status,
  activeJob,
  onDownload,
  onRemove,
  onCancel,
}: {
  status: AiStatus | null;
  activeJob: AiJobSnapshot | null;
  onDownload: () => void;
  onRemove: () => void;
  onCancel: (jobId: string) => void;
}) {
  if (activeJob?.kind === 'downloadModel') {
    return (
      <button
        type="button"
        className="setting-button-secondary"
        onClick={() => onCancel(activeJob.jobId)}
      >
        Cancel download
      </button>
    );
  }

  const fullyReady = isFullyReady(status);
  const hasInstalled = hasAnyInstalledArtifacts(status);

  return (
    <>
      {!fullyReady && (
        <button
          type="button"
          className="setting-button-secondary"
          disabled={activeJob !== null || status?.platformSupported === false}
          onClick={onDownload}
        >
          {hasInstalled ? 'Download missing models' : 'Download models'}
        </button>
      )}
      {hasInstalled && (
        <button
          type="button"
          className="setting-button-secondary"
          disabled={activeJob !== null}
          onClick={onRemove}
        >
          Remove models
        </button>
      )}
    </>
  );
}

export function AiSettingsSection() {
  const status = useAiStore((state) => state.status);
  const statusLoading = useAiStore((state) => state.statusLoading);
  const statusError = useAiStore((state) => state.statusError);
  const activeJob = useAiStore((state) => state.activeJob);
  const refreshStatus = useAiStore((state) => state.refreshStatus);
  const startDownloadModel = useAiStore((state) => state.startDownloadModel);
  const removeModel = useAiStore((state) => state.removeModel);
  const clearEmbeddingCache = useAiStore((state) => state.clearEmbeddingCache);
  const cancelJob = useAiStore((state) => state.cancelJob);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  const cacheEmpty = (status?.embeddingCacheEntries ?? 0) === 0;

  return (
    <div className="settings-group" id="settings-group-ai-cpu">
      <div className="settings-group-title">AI (CPU)</div>
      <p className="setting-help">
        Local CPU-only visual similarity, natural-language AI search, face detection, and subject
        cutout (ONNX Runtime + CLIP ViT-B/32 INT8, YuNet, U²-Net-p). Models are downloaded on demand
        with SHA-256 verification and never bundled in the installer.
      </p>

      {statusError && (
        <div className="settings-status-error" role="alert">
          Could not read AI status: {statusError}
        </div>
      )}

      <div className="setting-row">
        <span className="setting-label">Status</span>
        <span className="setting-value" data-testid="ai-status-label">
          {getAiStatusLabel(status, statusLoading)}
        </span>
      </div>

      <div className="setting-row">
        <span className="setting-label">Model</span>
        <span className="setting-value">
          {status?.modelName ?? 'CLIP ViT-B/32 Vision + Text (INT8 CPU)'}
        </span>
      </div>

      <div className="setting-row">
        <span className="setting-label">Disk usage</span>
        <span className="setting-value" data-testid="ai-disk-usage">
          {formatDiskUsageSummary(status)}
        </span>
      </div>

      <div className="setting-row">
        <span className="setting-label">Local artifacts</span>
        <div className="setting-button-row">
          <AiArtifactActionButtons
            status={status}
            activeJob={activeJob}
            onDownload={() => void startDownloadModel()}
            onRemove={() => void removeModel()}
            onCancel={(jobId) => void cancelJob(jobId)}
          />
          <button
            type="button"
            className="setting-button-secondary"
            disabled={activeJob !== null || cacheEmpty}
            onClick={() => void clearEmbeddingCache()}
          >
            Clear embedding cache
          </button>
        </div>
      </div>
    </div>
  );
}
