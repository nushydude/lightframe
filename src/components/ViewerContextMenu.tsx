import { useLayoutEffect, useState, type RefObject } from 'react';
import { clampMenuPosition } from '../services/contextMenuPosition';
import { ContextMenuBackdrop, ContextMenuTouchHeader } from './ContextMenuTouchChrome';
import { MenuLabel } from './ViewerChromeMenus';

const POINTER_FALLBACK_SIZE = { width: 240, height: 340 };
const TOUCH_FALLBACK_SIZE = { width: 320, height: 540 };

export interface ViewerContextMenuProps {
  x: number;
  y: number;
  touchFriendly: boolean;
  fileName: string;
  isMarked: boolean;
  externalEditorLabel?: string | null;
  menuRef: RefObject<HTMLDivElement | null>;
  onClose: () => void;
  onToggleMark: () => void;
  onCopyImage: () => void | Promise<void>;
  onCopyText: () => void;
  onCopyFileName: () => void | Promise<void>;
  onCopyPath: () => void | Promise<void>;
  onFindSimilar: () => void;
  onRemoveBackground: () => void;
  onReveal: () => void | Promise<void>;
  onOpenInEditor: () => void | Promise<void>;
  onDelete: () => void | Promise<void>;
}

export function ViewerContextMenu({
  x,
  y,
  touchFriendly,
  fileName,
  isMarked,
  externalEditorLabel,
  menuRef,
  onClose,
  onToggleMark,
  onCopyImage,
  onCopyText,
  onCopyFileName,
  onCopyPath,
  onFindSimilar,
  onRemoveBackground,
  onReveal,
  onOpenInEditor,
  onDelete,
}: ViewerContextMenuProps) {
  const fallbackSize = touchFriendly ? TOUCH_FALLBACK_SIZE : POINTER_FALLBACK_SIZE;
  const [menuSize, setMenuSize] = useState(fallbackSize);

  useLayoutEffect(() => {
    const rect = menuRef.current?.getBoundingClientRect();
    const nextSize =
      rect && rect.width > 0 && rect.height > 0
        ? { width: rect.width, height: rect.height }
        : fallbackSize;

    setMenuSize((current) =>
      current.width === nextSize.width && current.height === nextSize.height ? current : nextSize
    );
  }, [fallbackSize, menuRef, x, y, touchFriendly, fileName]);

  const menuPosition = clampMenuPosition(
    x,
    y,
    menuSize.width,
    menuSize.height,
    window.innerWidth,
    window.innerHeight
  );

  return (
    <>
      {touchFriendly && <ContextMenuBackdrop onClose={onClose} />}
      <div
        className={`context-menu${touchFriendly ? ' context-menu--touch' : ''}`}
        role="menu"
        aria-label="Image actions"
        data-presentation={touchFriendly ? 'touch' : 'pointer'}
        ref={menuRef}
        style={{ left: menuPosition.left, top: menuPosition.top }}
      >
        {touchFriendly && (
          <ContextMenuTouchHeader
            title={fileName || 'Image actions'}
            closeLabel="Close image actions"
            onClose={onClose}
          />
        )}
        <div className="context-menu-section" role="presentation" aria-label="Selection actions">
          <div className="context-menu-section-label">Selection</div>
          <button
            className="top-bar-menu-item context-menu-item"
            onClick={onToggleMark}
            role="menuitem"
            type="button"
          >
            <MenuLabel
              label={isMarked ? 'Unmark Current Image' : 'Mark Current Image'}
              icon="pin"
              shortcut="M"
            />
          </button>
        </div>
        <div className="context-menu-divider" role="separator" />
        <div className="context-menu-section" role="presentation" aria-label="Copy actions">
          <div className="context-menu-section-label">Copy</div>
          <button
            className="top-bar-menu-item context-menu-item"
            onClick={() => void onCopyImage()}
            role="menuitem"
            type="button"
          >
            <MenuLabel label="Copy Image" icon="copy" />
          </button>
          <button
            className="top-bar-menu-item context-menu-item"
            onClick={onCopyText}
            role="menuitem"
            type="button"
          >
            <MenuLabel label="Copy Text from Image" icon="caption" />
          </button>
          <button
            className="top-bar-menu-item context-menu-item"
            onClick={() => void onCopyFileName()}
            role="menuitem"
            type="button"
          >
            <MenuLabel label="Copy Filename" icon="file" />
          </button>
          <button
            className="top-bar-menu-item context-menu-item"
            onClick={() => void onCopyPath()}
            role="menuitem"
            type="button"
          >
            <MenuLabel label="Copy Path" icon="copy" shortcut="Ctrl+Shift+C" />
          </button>
        </div>
        <div className="context-menu-divider" role="separator" />
        <div className="context-menu-section" role="presentation" aria-label="AI actions">
          <div className="context-menu-section-label">AI</div>
          <button
            className="top-bar-menu-item context-menu-item"
            onClick={onFindSimilar}
            role="menuitem"
            type="button"
          >
            <MenuLabel label="Find Similar Images" icon="favorites" />
          </button>
          <button
            className="top-bar-menu-item context-menu-item"
            onClick={onRemoveBackground}
            role="menuitem"
            type="button"
          >
            <MenuLabel label="Save Subject Cutout (PNG)" icon="edit" />
          </button>
        </div>
        <div className="context-menu-divider" role="separator" />
        <div className="context-menu-section" role="presentation" aria-label="Open actions">
          <div className="context-menu-section-label">Open</div>
          <button
            className="top-bar-menu-item context-menu-item"
            onClick={() => void onReveal()}
            role="menuitem"
            type="button"
          >
            <MenuLabel label="Reveal" icon="reveal" shortcut="Ctrl+Shift+O" />
          </button>
          <button
            className="top-bar-menu-item context-menu-item"
            onClick={() => void onOpenInEditor()}
            role="menuitem"
            type="button"
          >
            <MenuLabel
              label={externalEditorLabel ? `Edit in ${externalEditorLabel}` : 'Edit'}
              icon="edit"
              shortcut="Ctrl+E"
            />
          </button>
        </div>
        <div className="context-menu-divider" role="separator" />
        <div className="context-menu-section" role="presentation" aria-label="Danger actions">
          <div className="context-menu-section-label">Danger</div>
          <button
            className="top-bar-menu-item context-menu-item context-menu-item-danger"
            onClick={() => void onDelete()}
            role="menuitem"
            type="button"
          >
            <MenuLabel label="Delete" icon="delete" shortcut="Delete" />
          </button>
        </div>
      </div>
    </>
  );
}
