interface ContextMenuBackdropProps {
  className?: string;
  onClose: () => void;
}

export function ContextMenuBackdrop({ className, onClose }: ContextMenuBackdropProps) {
  const fullClassName = className ? `context-menu-backdrop ${className}` : 'context-menu-backdrop';

  return (
    <div
      className={fullClassName}
      aria-hidden="true"
      onPointerDown={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }}
    />
  );
}

interface ContextMenuTouchHeaderProps {
  title: string;
  closeLabel: string;
  onClose: () => void;
}

export function ContextMenuTouchHeader({
  title,
  closeLabel,
  onClose,
}: ContextMenuTouchHeaderProps) {
  return (
    <div className="context-menu-touch-header">
      <div className="context-menu-touch-title">{title}</div>
      <button
        className="context-menu-touch-close"
        type="button"
        aria-label={closeLabel}
        onClick={onClose}
      >
        <span aria-hidden="true">&times;</span>
      </button>
    </div>
  );
}
