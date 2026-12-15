import { useCallback, useEffect, useRef, useState } from 'react';
import { getAnimationFrame, getAnimationInfo, type AnimationInfo } from '../services/tauriCommands';
import { useViewerStore } from '../state/viewerStore';

const ANIMATED_EXTENSION_RE = /\.(?:gif|webp)$/i;
const SEEK_FRAME_DEBOUNCE_MS = 40;

function isPotentiallyAnimatedPath(filePath: string | null): boolean {
  return Boolean(filePath && ANIMATED_EXTENSION_RE.test(filePath));
}

function isEditableElement(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT' ||
    target.isContentEditable
  );
}

function isAnimationShortcutBlocked(event: KeyboardEvent): boolean {
  if (event.ctrlKey || event.metaKey || event.altKey || isEditableElement(event.target)) {
    return true;
  }
  const { showSettings, showCommandPalette, isCropMode, viewMode } = useViewerStore.getState();
  if (showSettings || showCommandPalette || isCropMode || viewMode !== 'viewer') {
    return true;
  }
  return Boolean(document.querySelector('[role="dialog"], [aria-modal="true"]'));
}

export interface AnimationPlaybackState {
  isAnimated: boolean;
  frameCount: number;
  currentFrame: number;
  isPlaying: boolean;
  isLoadingFrame: boolean;
  pausedFrameSrc: string | null;
  togglePlayPause: () => void;
  stepPrev: () => void;
  stepNext: () => void;
  seekFrame: (frameIndex: number) => void;
}

function useAnimationMetadata(filePath: string | null): AnimationInfo | null {
  const [entry, setEntry] = useState<{ path: string; info: AnimationInfo } | null>(null);

  useEffect(() => {
    if (!filePath || !isPotentiallyAnimatedPath(filePath)) return;

    let cancelled = false;
    void getAnimationInfo(filePath)
      .then((result) => {
        if (!cancelled && result.isAnimated && result.frameCount > 1) {
          setEntry({ path: filePath, info: result });
        }
      })
      .catch(() => {
        // Non-animated or unsupported files simply omit animation controls.
      });

    return () => {
      cancelled = true;
    };
  }, [filePath]);

  return entry && entry.path === filePath ? entry.info : null;
}

function useAnimationKeyBindings(
  isAnimated: boolean,
  stepPrev: () => void,
  stepNext: () => void
): void {
  useEffect(() => {
    if (!isAnimated) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (isAnimationShortcutBlocked(event)) return;
      if (event.key === ',') {
        event.preventDefault();
        stepPrev();
      } else if (event.key === '.') {
        event.preventDefault();
        stepNext();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isAnimated, stepNext, stepPrev]);
}

function useFrameLoader(filePath: string | null) {
  const [frameEntry, setFrameEntry] = useState<{ path: string; src: string } | null>(null);
  const [loadingPath, setLoadingPath] = useState<string | null>(null);
  const frameRequestIdRef = useRef(0);
  const activePathRef = useRef(filePath);
  const seekDebounceTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  activePathRef.current = filePath;

  const cancelPendingSeek = useCallback(() => {
    if (seekDebounceTimerRef.current !== null) {
      clearTimeout(seekDebounceTimerRef.current);
      seekDebounceTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      cancelPendingSeek();
      frameRequestIdRef.current += 1;
    };
  }, [cancelPendingSeek]);

  const resetFrame = useCallback(() => {
    cancelPendingSeek();
    frameRequestIdRef.current += 1;
    setFrameEntry(null);
    setLoadingPath(null);
  }, [cancelPendingSeek]);

  const loadFrameImmediate = useCallback(
    (targetPath: string, frameIndex: number) => {
      cancelPendingSeek();
      const requestId = ++frameRequestIdRef.current;
      setLoadingPath(targetPath);
      void getAnimationFrame(targetPath, frameIndex)
        .then((frameUrl) => {
          if (frameRequestIdRef.current === requestId && activePathRef.current === targetPath) {
            setFrameEntry({ path: targetPath, src: frameUrl });
          }
        })
        .catch((error) => {
          console.warn('Failed to decode animation frame:', error);
        })
        .finally(() => {
          if (frameRequestIdRef.current === requestId) {
            setLoadingPath(null);
          }
        });
    },
    [cancelPendingSeek]
  );

  const loadFrameDebounced = useCallback(
    (targetPath: string, frameIndex: number) => {
      cancelPendingSeek();
      seekDebounceTimerRef.current = setTimeout(() => {
        seekDebounceTimerRef.current = null;
        loadFrameImmediate(targetPath, frameIndex);
      }, SEEK_FRAME_DEBOUNCE_MS);
    },
    [cancelPendingSeek, loadFrameImmediate]
  );

  return {
    pausedFrameSrc: frameEntry && frameEntry.path === filePath ? frameEntry.src : null,
    isLoadingFrame: Boolean(filePath && loadingPath === filePath),
    loadFrameImmediate,
    loadFrameDebounced,
    resetFrame,
  };
}

function useAnimationIdleReset(onReset: () => void): void {
  useEffect(() => {
    window.addEventListener('lightframe:idle-memory-trim', onReset);
    return () => {
      window.removeEventListener('lightframe:idle-memory-trim', onReset);
    };
  }, [onReset]);
}

function useAnimationActions({
  filePath,
  isAnimated,
  frameCount,
  isPlaying,
  currentFrame,
  setPlayback,
  loadFrameImmediate,
  loadFrameDebounced,
  resetFrame,
}: {
  filePath: string | null;
  isAnimated: boolean;
  frameCount: number;
  isPlaying: boolean;
  currentFrame: number;
  setPlayback: (value: { path: string; isPlaying: boolean; currentFrame: number } | null) => void;
  loadFrameImmediate: (targetPath: string, frameIndex: number) => void;
  loadFrameDebounced: (targetPath: string, frameIndex: number) => void;
  resetFrame: () => void;
}) {
  const seekFrame = useCallback(
    (frameIndex: number) => {
      if (!filePath || !isAnimated) return;
      const clamped = Math.max(0, Math.min(frameCount - 1, Math.trunc(frameIndex)));
      setPlayback({ path: filePath, isPlaying: false, currentFrame: clamped });
      loadFrameDebounced(filePath, clamped);
    },
    [filePath, frameCount, isAnimated, loadFrameDebounced, setPlayback]
  );

  const stepFrame = useCallback(
    (delta: -1 | 1) => {
      if (!filePath || !isAnimated) return;
      const targetFrame = (currentFrame + delta + frameCount) % frameCount;
      setPlayback({ path: filePath, isPlaying: false, currentFrame: targetFrame });
      loadFrameImmediate(filePath, targetFrame);
    },
    [currentFrame, filePath, frameCount, isAnimated, loadFrameImmediate, setPlayback]
  );

  const togglePlayPause = useCallback(() => {
    if (!filePath || !isAnimated) return;
    setPlayback({ path: filePath, isPlaying: !isPlaying, currentFrame });
    if (isPlaying) loadFrameImmediate(filePath, currentFrame);
    else resetFrame();
  }, [currentFrame, filePath, isAnimated, isPlaying, loadFrameImmediate, resetFrame, setPlayback]);

  const stepNext = useCallback(() => stepFrame(1), [stepFrame]);
  const stepPrev = useCallback(() => stepFrame(-1), [stepFrame]);

  return { seekFrame, togglePlayPause, stepNext, stepPrev };
}

export function useAnimationPlayback(filePath: string | null): AnimationPlaybackState {
  const info = useAnimationMetadata(filePath);
  const [playback, setPlayback] = useState<{
    path: string;
    isPlaying: boolean;
    currentFrame: number;
  } | null>(null);
  const { pausedFrameSrc, isLoadingFrame, loadFrameImmediate, loadFrameDebounced, resetFrame } =
    useFrameLoader(filePath);

  useEffect(() => {
    resetFrame();
  }, [filePath, resetFrame]);

  const handleIdleReset = useCallback(() => {
    setPlayback(null);
    resetFrame();
  }, [resetFrame]);
  useAnimationIdleReset(handleIdleReset);

  const isAnimated = Boolean(info?.isAnimated && info.frameCount > 1);
  const frameCount = info?.frameCount ?? 1;
  const activePlayback = playback?.path === filePath ? playback : null;
  const isPlaying = activePlayback ? activePlayback.isPlaying : true;
  const currentFrame = activePlayback ? activePlayback.currentFrame : 0;

  const { seekFrame, togglePlayPause, stepNext, stepPrev } = useAnimationActions({
    filePath,
    isAnimated,
    frameCount,
    isPlaying,
    currentFrame,
    setPlayback,
    loadFrameImmediate,
    loadFrameDebounced,
    resetFrame,
  });

  useAnimationKeyBindings(isAnimated, stepPrev, stepNext);

  return {
    isAnimated,
    frameCount,
    currentFrame,
    isPlaying,
    isLoadingFrame,
    pausedFrameSrc,
    togglePlayPause,
    stepPrev,
    stepNext,
    seekFrame,
  };
}
