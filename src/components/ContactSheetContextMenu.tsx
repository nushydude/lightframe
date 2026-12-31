import { Fragment, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { clampMenuPosition } from '../services/contextMenuPosition';
import type { QuickDestination } from '../types/settings';
import { ContextMenuBackdrop, ContextMenuTouchHeader } from './ContextMenuTouchChrome';
import { ToolbarIcon } from './ToolbarIcon';

const FALLBACK_MENU_WIDTH_PX = 250;
const FALLBACK_MENU_HEIGHT_PX = 420;
const TOUCH_FALLBACK_MENU_WIDTH_PX = 320;
const TOUCH_FALLBACK_MENU_HEIGHT_PX = 560;

export interface ContactSheetContextMenuProps {
  x: number;
  y: number;
  touchFriendly?: boolean;
  fileName: string;
  isMarked: boolean;
  isFavorite: boolean;
  bulkTargetCount: number;
  externalEditorLabel?: string | null;
  quickDestinations?: QuickDestination[];
  onClose: () => void;
  onQuickPreview: () => void;
  onOpenInViewer: () => void;
  onFindSimilar?: () => void | Promise<void>;
  onRemoveBackground?: () => void | Promise<void>;
  onCopyImage: () => void | Promise<void>;
  onCopyText?: () => void | Promise<void>;
  onCopyFullPath: () => void | Promise<void>;
  onCopySelectedPaths?: () => void | Promise<void>;
  onCopyFilename: () => void | Promise<void>;
  onToggleMark: () => void;
  onToggleFavorite: () => void | Promise<void>;
  onRevealInExplorer: () => void | Promise<void>;
  onOpenInEditor: () => void | Promise<void>;
  onTransferToDestination?: (
    destination: QuickDestination,
    mode: 'copy' | 'move'
  ) => void | Promise<void>;
  onChooseTransferFolder?: (mode: 'copy' | 'move') => void | Promise<void>;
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

function useClampedMenuPosition(
  menuRef: RefObject<HTMLDivElement | null>,
  x: number,
  y: number,
  touchFriendly: boolean
) {
  const fallbackWidth = touchFriendly ? TOUCH_FALLBACK_MENU_WIDTH_PX : FALLBACK_MENU_WIDTH_PX;
  const fallbackHeight = touchFriendly ? TOUCH_FALLBACK_MENU_HEIGHT_PX : FALLBACK_MENU_HEIGHT_PX;
  const [position, setPosition] = useState(() =>
    clampMenuPosition(x, y, fallbackWidth, fallbackHeight, window.innerWidth, window.innerHeight)
  );

  useLayoutEffect(() => {
    const rect = menuRef.current?.getBoundingClientRect();
    const width = rect && rect.width > 0 ? rect.width : fallbackWidth;
    const height = rect && rect.height > 0 ? rect.height : fallbackHeight;
    setPosition(clampMenuPosition(x, y, width, height, window.innerWidth, window.innerHeight));
  }, [fallbackHeight, fallbackWidth, menuRef, touchFriendly, x, y]);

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

function buildCopySectionItems(props: ContactSheetContextMenuProps): ContextMenuItemSpec[] {
  const isMultiSelectionTarget = props.bulkTargetCount > 1;
  const items: ContextMenuItemSpec[] = [
    { id: 'copy-image', label: 'Copy Image', icon: 'copy', action: props.onCopyImage },
  ];

  if (props.onCopyText) {
    items.push({
      id: 'copy-text',
      label: 'Copy Text from Image',
      icon: 'file',
      action: props.onCopyText,
    });
  }

  items.push({
    id: 'copy-path',
    label: 'Copy Full Path',
    icon: 'copy',
    shortcut: isMultiSelectionTarget ? undefined : 'Ctrl+Shift+C',
    action: props.onCopyFullPath,
  });

  if (isMultiSelectionTarget && props.onCopySelectedPaths) {
    items.push({
      id: 'copy-selected-paths',
      label: `Copy ${props.bulkTargetCount} Paths`,
      icon: 'copy',
      shortcut: 'Ctrl+Shift+C',
      action: props.onCopySelectedPaths,
    });
  }

  items.push({
    id: 'copy-filename',
    label: 'Copy Filename',
    icon: 'file',
    action: props.onCopyFilename,
  });

  return items;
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
      items: buildCopySectionItems(props),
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
          label: 'Reveal in Folder',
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
        ...(props.onRemoveBackground
          ? [
              {
                id: 'remove-background',
                label: 'Save subject cutout (PNG)',
                icon: 'file' as const,
                action: props.onRemoveBackground,
              },
            ]
          : []),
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

function ContextMenuTransferSubmenu({
  mode,
  bulkTargetCount,
  quickDestinations,
  onTransferToDestination,
  onChooseTransferFolder,
  onClose,
}: {
  mode: 'copy' | 'move';
  bulkTargetCount: number;
  quickDestinations: QuickDestination[];
  onTransferToDestination?: (
    destination: QuickDestination,
    mode: 'copy' | 'move'
  ) => void | Promise<void>;
  onChooseTransferFolder?: (mode: 'copy' | 'move') => void | Promise<void>;
  onClose: () => void;
}) {
  const isCopy = mode === 'copy';
  const label =
    bulkTargetCount > 1
      ? `${isCopy ? 'Copy' : 'Move'} ${bulkTargetCount} Selected To`
      : isCopy
        ? 'Copy To'
        : 'Move To';

  return (
    <details className="top-bar-submenu">
      <summary className="top-bar-menu-item context-menu-item">
        <span className="menu-shortcut-row">
          <span className="menu-shortcut-label">
            <span className="menu-shortcut-icon" aria-hidden="true">
              <ToolbarIcon name={isCopy ? 'copy' : 'move'} />
            </span>
            <span>{label}</span>
          </span>
        </span>
      </summary>
      <div className="top-bar-submenu-panel">
        {quickDestinations.map((destination) => (
          <button
            key={`${mode}:${destination.id}`}
            className="top-bar-menu-item context-menu-item"
            role="menuitem"
            type="button"
            onClick={() => {
              void onTransferToDestination?.(destination, mode);
              onClose();
            }}
          >
            {destination.label}
          </button>
        ))}
        <button
          className="top-bar-menu-item context-menu-item"
          role="menuitem"
          type="button"
          onClick={() => {
            void onChooseTransferFolder?.(mode);
            onClose();
          }}
        >
          Choose Folder...
        </button>
      </div>
    </details>
  );
}

export function ContactSheetContextMenu(props: ContactSheetContextMenuProps) {
  const touchFriendly = Boolean(props.touchFriendly);
  const menuRef = useRef<HTMLDivElement>(null);
  const position = useClampedMenuPosition(menuRef, props.x, props.y, touchFriendly);
  useContextMenuDismiss(menuRef, props.onClose);

  const sections = buildContextMenuSections(props);
  const showTransferSubmenus = Boolean(
    props.onTransferToDestination || props.onChooseTransferFolder
  );
  const quickDestinations = props.quickDestinations ?? [];
  const headerTitle =
    props.bulkTargetCount > 1
      ? `${props.fileName} · ${props.bulkTargetCount} selected`
      : props.fileName;

  return (
    <>
      {touchFriendly && (
        <ContextMenuBackdrop
          className="contact-sheet-context-menu-backdrop"
          onClose={props.onClose}
        />
      )}
      <div
        ref={menuRef}
        className={`context-menu contact-sheet-context-menu${touchFriendly ? ' context-menu--touch' : ''}`}
        role="menu"
        aria-label={`Actions for ${props.fileName}`}
        data-presentation={touchFriendly ? 'touch' : 'pointer'}
        style={{ left: position.left, top: position.top }}
        onClick={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
        onContextMenu={(event) => event.preventDefault()}
      >
        {touchFriendly && (
          <ContextMenuTouchHeader
            title={headerTitle}
            closeLabel="Close actions menu"
            onClose={props.onClose}
          />
        )}
        {sections.map((section, index) => (
          <Fragment key={section.id}>
            {index > 0 && <div className="context-menu-divider" role="separator" />}
            <div
              className="context-menu-section"
              role="presentation"
              aria-label={section.ariaLabel}
            >
              <div className="context-menu-section-label">{section.title}</div>
              {section.items.map((item) => (
                <ContextMenuItem key={item.id} item={item} onClose={props.onClose} />
              ))}
              {section.id === 'file' && showTransferSubmenus && (
                <>
                  <ContextMenuTransferSubmenu
                    mode="copy"
                    bulkTargetCount={props.bulkTargetCount}
                    quickDestinations={quickDestinations}
                    onTransferToDestination={props.onTransferToDestination}
                    onChooseTransferFolder={props.onChooseTransferFolder}
                    onClose={props.onClose}
                  />
                  <ContextMenuTransferSubmenu
                    mode="move"
                    bulkTargetCount={props.bulkTargetCount}
                    quickDestinations={quickDestinations}
                    onTransferToDestination={props.onTransferToDestination}
                    onChooseTransferFolder={props.onChooseTransferFolder}
                    onClose={props.onClose}
                  />
                </>
              )}
            </div>
          </Fragment>
        ))}
      </div>
    </>
  );
}
