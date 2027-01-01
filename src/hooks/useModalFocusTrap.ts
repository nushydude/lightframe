import { useEffect, useRef, type RefObject } from 'react';

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'area[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  'summary',
  '[tabindex]:not([tabindex="-1"])',
].join(', ');

const activeModalStack: symbol[] = [];

function getFocusableElements(container: HTMLElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
    (element) =>
      !element.hasAttribute('disabled') &&
      element.getAttribute('aria-hidden') !== 'true' &&
      element.tabIndex >= 0
  );
}

function handleTabNavigation(event: KeyboardEvent, container: HTMLElement) {
  const focusables = getFocusableElements(container);
  if (focusables.length === 0) {
    event.preventDefault();
    container.focus();
    return;
  }

  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const activeElement = document.activeElement as HTMLElement | null;
  const isInside = Boolean(activeElement && container.contains(activeElement));

  if (event.shiftKey) {
    if (!isInside || activeElement === first || activeElement === container) {
      event.preventDefault();
      last.focus();
    }
    return;
  }

  if (!isInside || activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

export interface UseModalFocusTrapOptions {
  isOpen: boolean;
  containerRef: RefObject<HTMLElement | null>;
  onClose: () => void;
  initialFocusRef?: RefObject<HTMLElement | null>;
  restoreFocus?: boolean;
  closeOnEscape?: boolean;
}

/**
 * Traps keyboard focus inside the topmost open modal dialog, optionally closes
 * it on Escape, and restores focus when the last active modal closes.
 */
export function useModalFocusTrap({
  isOpen,
  containerRef,
  onClose,
  initialFocusRef,
  restoreFocus = true,
  closeOnEscape = true,
}: UseModalFocusTrapOptions) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const closeOnEscapeRef = useRef(closeOnEscape);
  closeOnEscapeRef.current = closeOnEscape;
  const previousFocusRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!isOpen) {
      return;
    }

    const container = containerRef.current;
    if (!container) {
      return;
    }

    const modalToken = Symbol('modal-focus-trap');
    activeModalStack.push(modalToken);
    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;

    const initialTarget =
      initialFocusRef?.current ?? getFocusableElements(container)[0] ?? container;
    if (initialTarget && typeof initialTarget.focus === 'function') {
      initialTarget.focus();
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (activeModalStack[activeModalStack.length - 1] !== modalToken) {
        return;
      }

      if (event.key === 'Escape') {
        if (!closeOnEscapeRef.current) {
          return;
        }
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
        onCloseRef.current();
        return;
      }

      if (event.key === 'Tab' && containerRef.current) {
        handleTabNavigation(event, containerRef.current);
      }
    };

    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('keydown', handleKeyDown, true);
      const stackIndex = activeModalStack.lastIndexOf(modalToken);
      if (stackIndex >= 0) {
        activeModalStack.splice(stackIndex, 1);
      }
      const previous = previousFocusRef.current;
      previousFocusRef.current = null;
      if (
        restoreFocus &&
        activeModalStack.length === 0 &&
        previous &&
        previous.isConnected &&
        typeof previous.focus === 'function'
      ) {
        previous.focus();
      }
    };
  }, [containerRef, initialFocusRef, isOpen, restoreFocus]);
}
