import { Fragment, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { ToolbarIcon } from './ToolbarIcon';

const VIEWPORT_PADDING_PX = 8;
const FALLBACK_MENU_WIDTH_PX = 250;
const FALLBACK_MENU_HEIGHT_PX = 420;

export interface ContactSheetContextMenuProps {
  x: number;
  y: number;
  fileName: string;
  isMarked: boolean;
  isFavorite: boolean;
  bulkTargetCount: number;
  externalEditorLabel?: string | null;
  onClose: () => void;
  onQuickPreview: () => void;
  onOpenInViewer: () => void;
  onFindSimilar?: () => void | Promise<void>;
  onCopyImage: () => void | Promise<void>;
  onCopyFullPath: () => void | Promise<void>;
  onCopyFilename: () => void | Promise<void>;
  onToggleMark: () => void;
  onToggleFavorite: () => void | Promise<void>;
  onRevealInExplorer: () => void | Promise<void>;
  onOpenInEditor: () => void | Promise<void>;
  onDelete: () => void | Promise<void>;
}

interface ContextMenuItemSpec {
  id: string;
  label: string;
  icon: Parameters<typeof ToolbarIcon>[0]['name'];
  shortcut?: string;
  danger?: boolean;
  action: () => void | Promise<void>;
}

interface ContextMenuSectionSpec {
  id: string;
  title: string;
  ariaLabel: string;
  items: ContextMenuItemSpec[];
}

function clampCoordinate(value: number, size: number, viewportSize: number): number {
  const max = Math.max(VIEWPORT_PADDING_PX, viewportSize - size - VIEWPORT_PADDING_PX);
  return Math.max(VIEWPORT_PADDING_PX, Math.min(value, max));
}

function useClampedMenuPosition(menuRef: RefObject<HTMLDivElement | null>, x: number, y: number) {
  const [position, setPosition] = useState(() => ({
    left: clampCoordinate(x, FALLBACK_MENU_WIDTH_PX, window.innerWidth),
    top: clampCoordinate(y, FALLBACK_MENU_HEIGHT_PX, window.innerHeight),
  }));

  useLayoutEffect(() => {
    const rect = menuRef.current?.getBoundingClientRect();
    const width = rect && rect.width > 0 ? rect.width : FALLBACK_MENU_WIDTH_PX;
    const height = rect && rect.height > 0 ? rect.height : FALLBACK_MENU_HEIGHT_PX;
    setPosition({
      left: clampCoordinate(x, width, window.innerWidth),
      top: clampCoordinate(y, height, window.innerHeight),
    });
  }, [menuRef, x, y]);

  return position;
}

function useContextMenuDismiss(menuRef: RefObject<HTMLDivElement | null>, onClose: () => void) {
  useEffect(() => {
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target && menuRef.current?.contains(target)) {
        return;
      }
      onClose();
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        onClose();
      }
    };

    document.addEventListener('pointerdown', handlePointerDown);
    window.addEventListener('keydown', handleKeyDown, { capture: true });
    window.addEventListener('blur', onClose);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      window.removeEventListener('keydown', handleKeyDown, { capture: true });
      window.removeEventListener('blur', onClose);
    };
  }, [menuRef, onClose]);
}

function buildContextMenuSections(props: ContactSheetContextMenuProps): ContextMenuSectionSpec[] {
  const suffix = props.bulkTargetCount > 1 ? ` ${props.bulkTargetCount} selected` : '';
  const markLabel = `${props.isMarked ? 'Unmark' : 'Mark'}${suffix}`;
  const favoriteLabel = `${props.isFavorite ? 'Unfavorite' : 'Favorite'}${suffix}`;
  const deleteLabel = `Delete${suffix}`;
  const editLabel = props.externalEditorLabel ? `Edit in ${props.externalEditorLabel}` : 'Edit';

  return [
    {
      id: 'view',
      title: 'View',
      ariaLabel: 'View actions',
      items: [
        { id: 'preview', label: 'Quick Preview', icon: 'reveal', action: props.onQuickPreview },
        {
          id: 'viewer',
          label: 'Open in Viewer',
          icon: 'fit',
          shortcut: 'Enter',
          action: props.onOpenInViewer,
        },
        ...(props.onFindSimilar
          ? [
              {
                id: 'find-similar',
                label: 'Find similar images',
                icon: 'filter' as const,
                action: props.onFindSimilar,
              },
            ]
          : []),
      ],
    },
    {
      id: 'copy',
      title: 'Copy',
      ariaLabel: 'Copy actions',
      items: [
        { id: 'copy-image', label: 'Copy Image', icon: 'copy', action: props.onCopyImage },
        {
          id: 'copy-path',
          label: 'Copy Full Path',
          icon: 'copy',
          shortcut: 'Ctrl+Shift+C',
          action: props.onCopyFullPath,
        },
        {
          id: 'copy-filename',
          label: 'Copy Filename',
          icon: 'file',
          action: props.onCopyFilename,
        },
      ],
    },
    {
      id: 'curation',
      title: 'Curation',
      ariaLabel: 'Curation actions',
      items: [
        {
          id: 'mark',
          label: markLabel,
          icon: 'pin',
          shortcut: 'M',
          action: props.onToggleMark,
        },
        {
          id: 'favorite',
          label: favoriteLabel,
          icon: 'favorite',
          shortcut: 'F',
          action: props.onToggleFavorite,
        },
      ],
    },
    {
      id: 'file',
      title: 'File',
      ariaLabel: 'File actions',
      items: [
        {
          id: 'reveal',
          label: 'Reveal in Explorer',
          icon: 'folder',
          shortcut: 'Ctrl+Shift+O',
          action: props.onRevealInExplorer,
        },
        {
          id: 'edit',
          label: editLabel,
          icon: 'edit',
          shortcut: 'Ctrl+E',
          action: props.onOpenInEditor,
        },
      ],
    },
    {
      id: 'danger',
      title: 'Danger',
      ariaLabel: 'Danger actions',
      items: [
        {
          id: 'delete',
          label: deleteLabel,
          icon: 'delete',
          shortcut: 'Delete',
          danger: true,
          action: props.onDelete,
        },
      ],
    },
  ];
}

function ContextMenuItem({ item, onClose }: { item: ContextMenuItemSpec; onClose: () => void }) {
  const className = item.danger
    ? 'top-bar-menu-item context-menu-item context-menu-item-danger'
    : 'top-bar-menu-item context-menu-item';
  return (
    <button
      className={className}
      role="menuitem"
      type="button"
      onClick={() => {
        void item.action();
        onClose();
      }}
    >
      <span className="menu-shortcut-row">
        <span className="menu-shortcut-label">
          <span className="menu-shortcut-icon" aria-hidden="true">
            <ToolbarIcon name={item.icon} />
          </span>
          <span>{item.label}</span>
        </span>
        {item.shortcut ? (
          <span className="shortcut-key menu-shortcut-key" aria-hidden="true">
            {item.shortcut}
          </span>
        ) : null}
      </span>
    </button>
  );
}

export function ContactSheetContextMenu(props: ContactSheetContextMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const position = useClampedMenuPosition(menuRef, props.x, props.y);
  useContextMenuDismiss(menuRef, props.onClose);

  const sections = buildContextMenuSections(props);

  return (
    <div
      ref={menuRef}
      className="context-menu contact-sheet-context-menu"
      role="menu"
      aria-label={`Actions for ${props.fileName}`}
      style={{ left: position.left, top: position.top }}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.preventDefault()}
    >
      {sections.map((section, index) => (
        <Fragment key={section.id}>
          {index > 0 && <div className="context-menu-divider" role="separator" />}
          <div className="context-menu-section" role="presentation" aria-label={section.ariaLabel}>
            <div className="context-menu-section-label">{section.title}</div>
            {section.items.map((item) => (
              <ContextMenuItem key={item.id} item={item} onClose={props.onClose} />
            ))}
          </div>
        </Fragment>
      ))}
    </div>
  );
}
