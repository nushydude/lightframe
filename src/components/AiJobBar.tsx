import { useEffect } from 'react';
import { listenToAiJobUpdates, type AiJobSnapshot } from '../services/tauriCommands';
import { useAiStore } from '../state/aiStore';
import { useViewerStore } from '../state/viewerStore';

function formatDownloadMb(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '~176 MB';
  return `~${Math.round(bytes / (1024 * 1024))} MB`;
}

function formatProgressLabel(job: AiJobSnapshot): string {
  if (
    job.total <= 0 ||
    job.kind === 'extractText' ||
    job.kind === 'suggestSmartCrops' ||
    job.kind === 'removeBackground'
  ) {
    return '';
  }
  if (job.kind === 'downloadModel') {
    const percent = Math.max(0, Math.min(100, Math.round((job.completed / job.total) * 100)));
    return `${percent}%`;
  }
  return `${job.completed} / ${job.total}`;
}

type DownloadPromptKind =
  | 'findSimilar'
  | 'semanticSearch'
  | 'findDuplicates'
  | 'autoTag'
  | 'rankBestShots'
  | 'detectFaces'
  | 'removeBackground';

const DOWNLOAD_CONFIRM_LABELS: Record<DownloadPromptKind, string> = {
  findSimilar: 'Download & Scan',
  semanticSearch: 'Download & Search',
  findDuplicates: 'Download & Scan',
  autoTag: 'Download & Tag',
  rankBestShots: 'Download & Rank',
  detectFaces: 'Download & Detect Faces',
  removeBackground: 'Download & Cut Out',
};

function AiDownloadPrompt({
  expectedBytes,
  requestKind,
  onConfirm,
  onDismiss,
}: {
  expectedBytes: number;
  requestKind: DownloadPromptKind;
  onConfirm: () => void;
  onDismiss: () => void;
}) {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onDismiss();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [onDismiss]);

  return (
    <div
      className="ai-download-prompt-overlay"
      role="dialog"
      aria-modal="true"
      aria-label="Download local CPU AI models"
    >
      <div className="ai-download-prompt">
        <h3>Download CPU AI Models</h3>
        <p>
          Find Similar Images, AI Search, Duplicates, AI Tags, Best Shots, Face Detection, and
          Subject Cutout run 100% locally on your CPU using CLIP ViT-B/32 (INT8), YuNet, U²-Net-p,
          and ONNX Runtime ({formatDownloadMb(expectedBytes)}, SHA-256 verified). Nothing is sent to
          the cloud.
        </p>
        <div className="ai-download-prompt-actions">
          <button type="button" className="setting-button-secondary" onClick={onDismiss}>
            Cancel
          </button>
          <button type="button" className="ai-primary-button" onClick={onConfirm}>
            {DOWNLOAD_CONFIRM_LABELS[requestKind]}
          </button>
        </div>
      </div>
    </div>
  );
}

function AiProgressPill({
  job,
  onCancel,
}: {
  job: AiJobSnapshot;
  onCancel: (jobId: string) => void;
}) {
  const ratio = job.total > 0 ? Math.max(0, Math.min(1, job.completed / job.total)) : 0;

  return (
    <div className="ai-job-bar" role="status" aria-live="polite" aria-label="AI job progress">
      <div className="ai-job-bar-meta">
        <span className="ai-job-bar-phase">{job.phase}</span>
        <span className="ai-job-bar-count">{formatProgressLabel(job)}</span>
      </div>
      {job.message && <div className="ai-job-bar-message">{job.message}</div>}
      <div className="ai-job-bar-track" aria-hidden="true">
        <div className="ai-job-bar-fill" style={{ width: `${Math.round(ratio * 100)}%` }} />
      </div>
      <button type="button" className="ai-job-bar-cancel" onClick={() => onCancel(job.jobId)}>
        Cancel
      </button>
    </div>
  );
}

function useAiJobLifecycle() {
  const applyJobUpdate = useAiStore((state) => state.applyJobUpdate);
  const hydrateJobs = useAiStore((state) => state.hydrateJobs);
  const cancelActiveSimilarityJob = useAiStore((state) => state.cancelActiveSimilarityJob);
  const exitSimilarityMode = useAiStore((state) => state.exitSimilarityMode);
  const exitDuplicateMode = useAiStore((state) => state.exitDuplicateMode);
  const exitAutoTagMode = useAiStore((state) => state.exitAutoTagMode);
  const exitBestShotMode = useAiStore((state) => state.exitBestShotMode);
  const exitFaceMode = useAiStore((state) => state.exitFaceMode);
  const clearSmartCropSuggestions = useAiStore((state) => state.clearSmartCropSuggestions);
  const folderPath = useViewerStore((state) => state.folderPath);

  useEffect(() => {
    let unlisten: (() => void) | null = null;
    let disposed = false;

    void hydrateJobs();
    void listenToAiJobUpdates((snapshot) => {
      if (!disposed) {
        applyJobUpdate(snapshot);
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [applyJobUpdate, hydrateJobs]);

  useEffect(() => {
    void cancelActiveSimilarityJob();
    exitSimilarityMode();
    exitDuplicateMode();
    exitAutoTagMode();
    exitBestShotMode();
    exitFaceMode();
    clearSmartCropSuggestions();
  }, [
    cancelActiveSimilarityJob,
    clearSmartCropSuggestions,
    exitAutoTagMode,
    exitBestShotMode,
    exitDuplicateMode,
    exitFaceMode,
    exitSimilarityMode,
    folderPath,
  ]);
}

export function AiJobBar() {
  useAiJobLifecycle();
  const activeJob = useAiStore((state) => state.activeJob);
  const status = useAiStore((state) => state.status);
  const downloadPromptRequest = useAiStore((state) => state.downloadPromptRequest);
  const cancelJob = useAiStore((state) => state.cancelJob);
  const confirmDownloadAndContinue = useAiStore((state) => state.confirmDownloadAndContinue);
  const dismissDownloadPrompt = useAiStore((state) => state.dismissDownloadPrompt);

  return (
    <>
      {downloadPromptRequest && (
        <AiDownloadPrompt
          expectedBytes={status?.expectedDownloadBytes ?? 0}
          requestKind={downloadPromptRequest.kind}
          onConfirm={() => void confirmDownloadAndContinue()}
          onDismiss={dismissDownloadPrompt}
        />
      )}
      {activeJob && <AiProgressPill job={activeJob} onCancel={(id) => void cancelJob(id)} />}
    </>
  );
}
