import { useCallback, useEffect, useRef, useState } from 'react';
import { isSecondaryWindowOpen } from '../services/tauriCommands';

export function useProjectorState() {
  const [isProjectorOpen, setIsProjectorOpen] = useState(false);
  const mountedRef = useRef(true);
  const requestIdRef = useRef(0);

  const refreshProjectorState = useCallback(async () => {
    const requestId = ++requestIdRef.current;
    try {
      const isOpen = await isSecondaryWindowOpen();
      if (mountedRef.current && requestIdRef.current === requestId) {
        setIsProjectorOpen(isOpen);
      }
    } catch (err) {
      console.error('Failed to read projector state:', err);
      if (mountedRef.current && requestIdRef.current === requestId) {
        setIsProjectorOpen(false);
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void refreshProjectorState();

    const handleFocus = () => {
      void refreshProjectorState();
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void refreshProjectorState();
      }
    };

    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      mountedRef.current = false;
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [refreshProjectorState]);

  return { isProjectorOpen, refreshProjectorState };
}
