import { useCallback, useEffect, useRef, useState } from 'react';
import { getAnimationFrame, getAnimationInfo, type AnimationInfo } from '../services/tauriCommands';
import { useViewerStore } from '../state/viewerStore';

const ANIMATED_EXTENSION_RE = /\.(?:gif|webp)$/i;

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
  activePathRef.current = filePath;

  useEffect(() => {
    return () => {
      frameRequestIdRef.current += 1;
    };
  }, []);

  const resetFrame = useCallback(() => {
    frameRequestIdRef.current += 1;
    setFrameEntry(null);
    setLoadingPath(null);
  }, []);

  const loadFrame = useCallback((targetPath: string, frameIndex: number) => {
    const requestId = ++frameRequestIdRef.current;
    setLoadingPath(targetPath);
    void getAnimationFrame(targetPath, frameIndex)
      .then((dataUrl) => {
        if (frameRequestIdRef.current === requestId && activePathRef.current === targetPath) {
          setFrameEntry({ path: targetPath, src: dataUrl });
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
  }, []);

  return {
    pausedFrameSrc: frameEntry && frameEntry.path === filePath ? frameEntry.src : null,
    isLoadingFrame: Boolean(filePath && loadingPath === filePath),
    loadFrame,
    resetFrame,
  };
}

export function useAnimationPlayback(filePath: string | null): AnimationPlaybackState {
  const info = useAnimationMetadata(filePath);
  const [playback, setPlayback] = useState<{
    path: string;
    isPlaying: boolean;
    currentFrame: number;
  } | null>(null);
  const { pausedFrameSrc, isLoadingFrame, loadFrame, resetFrame } = useFrameLoader(filePath);

  useEffect(() => {
    resetFrame();
  }, [filePath, resetFrame]);

  const isAnimated = Boolean(info?.isAnimated && info.frameCount > 1);
  const frameCount = info?.frameCount ?? 1;
  const isPlaying = playback && playback.path === filePath ? playback.isPlaying : true;
  const currentFrame = playback && playback.path === filePath ? playback.currentFrame : 0;

  const seekFrame = useCallback(
    (frameIndex: number) => {
      if (!filePath || !isAnimated) return;
      const clamped = Math.max(0, Math.min(frameCount - 1, Math.trunc(frameIndex)));
      setPlayback({ path: filePath, isPlaying: false, currentFrame: clamped });
      loadFrame(filePath, clamped);
    },
    [filePath, frameCount, isAnimated, loadFrame]
  );

  const togglePlayPause = useCallback(() => {
    if (!filePath || !isAnimated) return;
    if (isPlaying) {
      setPlayback({ path: filePath, isPlaying: false, currentFrame });
      loadFrame(filePath, currentFrame);
    } else {
      setPlayback({ path: filePath, isPlaying: true, currentFrame });
      resetFrame();
    }
  }, [currentFrame, filePath, isAnimated, isPlaying, loadFrame, resetFrame]);

  const stepNext = useCallback(() => {
    if (isAnimated) seekFrame((currentFrame + 1) % frameCount);
  }, [currentFrame, frameCount, isAnimated, seekFrame]);

  const stepPrev = useCallback(() => {
    if (isAnimated) seekFrame((currentFrame - 1 + frameCount) % frameCount);
  }, [currentFrame, frameCount, isAnimated, seekFrame]);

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
