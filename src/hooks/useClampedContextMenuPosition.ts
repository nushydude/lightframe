import { useLayoutEffect, useState, type RefObject } from 'react';
import { clampMenuPosition } from '../services/contextMenuPosition';

export function useClampedContextMenuPosition(
  menuRef: RefObject<HTMLDivElement | null>,
  x: number,
  y: number,
  fallbackWidth: number,
  fallbackHeight: number,
  repositionKey?: string
) {
  const [menuPosition, setMenuPosition] = useState(() =>
    clampMenuPosition(x, y, fallbackWidth, fallbackHeight, window.innerWidth, window.innerHeight)
  );

  useLayoutEffect(() => {
    const updatePosition = () => {
      const rect = menuRef.current?.getBoundingClientRect();
      const width = rect && rect.width > 0 ? rect.width : fallbackWidth;
      const height = rect && rect.height > 0 ? rect.height : fallbackHeight;
      const next = clampMenuPosition(x, y, width, height, window.innerWidth, window.innerHeight);
      setMenuPosition((current) =>
        current.left === next.left && current.top === next.top ? current : next
      );
    };

    updatePosition();
    window.addEventListener('resize', updatePosition);
    const resizeObserver =
      typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updatePosition) : null;
    if (resizeObserver && menuRef.current) {
      resizeObserver.observe(menuRef.current);
    }
    return () => {
      window.removeEventListener('resize', updatePosition);
      resizeObserver?.disconnect();
    };
  }, [fallbackHeight, fallbackWidth, menuRef, repositionKey, x, y]);

  return menuPosition;
}
