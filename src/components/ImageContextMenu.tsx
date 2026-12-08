import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useAiStore } from '../state/aiStore';
import { copyCurrentImage, revealCurrentImage } from '../services/viewerActions';
import { clampMenuPosition } from '../services/contextMenuPosition';

const DEFAULT_MENU_WIDTH = 216;
const DEFAULT_MENU_HEIGHT = 160;

export function ImageContextMenu() {
  const contextMenu = useAiStore((state) => state.contextMenu);
  const closeContextMenu = useAiStore((state) => state.closeContextMenu);
  const requestFindSimilar = useAiStore((state) => state.requestFindSimilar);
  const requestExtractText = useAiStore((state) => state.requestExtractText);
  const requestRemoveBackground = useAiStore((state) => state.requestRemoveBackground);
  const menuRef = useRef<HTMLDivElement>(null);
  const [measuredSize, setMeasuredSize] = useState({
    width: DEFAULT_MENU_WIDTH,
    height: DEFAULT_MENU_HEIGHT,
  });

  useLayoutEffect(() => {
    if (!contextMenu || !menuRef.current) return;
    const rect = menuRef.current.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      setMeasuredSize({ width: rect.width, height: rect.height });
    }
  }, [contextMenu]);

  useEffect(() => {
    if (!contextMenu) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeContextMenu();
      }
    };

    const handlePointerDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        closeContextMenu();
      }
    };

    const handleDismiss = () => closeContextMenu();

    window.addEventListener('keydown', handleKeyDown, true);
    window.addEventListener('mousedown', handlePointerDown);
    window.addEventListener('scroll', handleDismiss, true);
    window.addEventListener('resize', handleDismiss);
    return () => {
      window.removeEventListener('keydown', handleKeyDown, true);
      window.removeEventListener('mousedown', handlePointerDown);
      window.removeEventListener('scroll', handleDismiss, true);
      window.removeEventListener('resize', handleDismiss);
    };
  }, [closeContextMenu, contextMenu]);

  if (!contextMenu) return null;

  const position = clampMenuPosition(
    contextMenu.x,
    contextMenu.y,
    measuredSize.width,
    measuredSize.height,
    window.innerWidth,
    window.innerHeight
  );

  const handleFindSimilar = () => {
    const path = contextMenu.imagePath;
    closeContextMenu();
    void requestFindSimilar(path);
  };

  const handleCopyText = () => {
    const path = contextMenu.imagePath;
    closeContextMenu();
    void requestExtractText(path);
  };

  const handleRemoveBackground = () => {
    const path = contextMenu.imagePath;
    closeContextMenu();
    void requestRemoveBackground(path);
  };

  const handleCopyImage = () => {
    const path = contextMenu.imagePath;
    closeContextMenu();
    void copyCurrentImage(path);
  };

  const handleRevealInExplorer = () => {
    const path = contextMenu.imagePath;
    closeContextMenu();
    void revealCurrentImage(path);
  };

  return (
    <div
      ref={menuRef}
      className="image-context-menu"
      role="menu"
      aria-label="Image actions"
      style={{ left: `${position.left}px`, top: `${position.top}px` }}
    >
      <button
        type="button"
        role="menuitem"
        className="image-context-menu-item"
        onClick={handleFindSimilar}
      >
        Find similar images
      </button>
      <button
        type="button"
        role="menuitem"
        className="image-context-menu-item"
        onClick={handleCopyText}
      >
        Copy text from image
      </button>
      <button
        type="button"
        role="menuitem"
        className="image-context-menu-item"
        onClick={handleRemoveBackground}
      >
        Save subject cutout (PNG)
      </button>
      <div className="image-context-menu-divider" role="separator" />
      <button
        type="button"
        role="menuitem"
        className="image-context-menu-item"
        onClick={handleCopyImage}
      >
        Copy image
      </button>
      <button
        type="button"
        role="menuitem"
        className="image-context-menu-item"
        onClick={handleRevealInExplorer}
      >
        Reveal in Explorer
      </button>
    </div>
  );
}
