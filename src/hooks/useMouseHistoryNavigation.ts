import { useEffect } from 'react';

export function useMouseHistoryNavigation(
  enabled: boolean,
  onNavigate: (direction: 'back' | 'forward') => void | Promise<boolean | void>
): void {
  useEffect(() => {
    if (!enabled) {
      return undefined;
    }

    const handleMouseDown = (event: MouseEvent) => {
      if (event.button === 3 || event.button === 4) {
        event.preventDefault();
      }
    };

    const handleMouseUp = (event: MouseEvent) => {
      if (event.button === 3) {
        event.preventDefault();
        void onNavigate('back');
      } else if (event.button === 4) {
        event.preventDefault();
        void onNavigate('forward');
      }
    };

    const handleAuxClick = (event: MouseEvent) => {
      if (event.button === 3 || event.button === 4) {
        event.preventDefault();
      }
    };

    window.addEventListener('mousedown', handleMouseDown);
    window.addEventListener('mouseup', handleMouseUp);
    window.addEventListener('auxclick', handleAuxClick);
    return () => {
      window.removeEventListener('mousedown', handleMouseDown);
      window.removeEventListener('mouseup', handleMouseUp);
      window.removeEventListener('auxclick', handleAuxClick);
    };
  }, [enabled, onNavigate]);
}
