import { useRef } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { useModalFocusTrap } from './useModalFocusTrap';

function ModalHarness({
  isOpen,
  onClose,
  closeOnEscape = true,
  label = 'Modal',
  prefix = '',
}: {
  isOpen: boolean;
  onClose: () => void;
  closeOnEscape?: boolean;
  label?: string;
  prefix?: string;
}) {
  const modalRef = useRef<HTMLDivElement | null>(null);
  const firstRef = useRef<HTMLButtonElement | null>(null);

  useModalFocusTrap({
    isOpen,
    containerRef: modalRef,
    onClose,
    initialFocusRef: firstRef,
    closeOnEscape,
  });

  if (!isOpen) {
    return null;
  }

  return (
    <div ref={modalRef} role="dialog" aria-modal="true" aria-label={label} tabIndex={-1}>
      <button ref={firstRef} type="button">
        {prefix}First
      </button>
      <button type="button">{prefix}Second</button>
      <button type="button">{prefix}Last</button>
    </div>
  );
}

describe('useModalFocusTrap', () => {
  it('traps Tab/Shift+Tab inside the dialog, closes on Escape, and restores focus on close', () => {
    const onClose = vi.fn();
    const { rerender } = render(
      <div>
        <button type="button">Outside Trigger</button>
        <ModalHarness isOpen={false} onClose={onClose} />
      </div>
    );

    const trigger = screen.getByRole('button', { name: 'Outside Trigger' });
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    rerender(
      <div>
        <button type="button">Outside Trigger</button>
        <ModalHarness isOpen onClose={onClose} />
      </div>
    );
    const first = screen.getByRole('button', { name: 'First' });
    const last = screen.getByRole('button', { name: 'Last' });
    expect(document.activeElement).toBe(first);

    // Shift+Tab from first wraps to last
    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);

    // Tab from last wraps to first
    fireEvent.keyDown(last, { key: 'Tab' });
    expect(document.activeElement).toBe(first);

    // Escape closes the modal
    fireEvent.keyDown(last, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Closing restores focus to the trigger button
    rerender(
      <div>
        <button type="button">Outside Trigger</button>
        <ModalHarness isOpen={false} onClose={onClose} />
      </div>
    );
    expect(document.activeElement).toBe(trigger);
  });

  it('scopes Tab and Escape strictly to the topmost modal in a nested stack and avoids stealing focus when an underlying modal unmounts', () => {
    const onCloseBottom = vi.fn();
    const onCloseTop = vi.fn();

    const { rerender } = render(
      <div>
        <button type="button">Launcher</button>
        <ModalHarness isOpen onClose={onCloseBottom} label="Bottom Modal" prefix="Bottom " />
        <ModalHarness isOpen={false} onClose={onCloseTop} label="Top Modal" prefix="Top " />
      </div>
    );

    const bottomFirst = screen.getByRole('button', { name: 'Bottom First' });
    expect(document.activeElement).toBe(bottomFirst);

    // Open top modal over bottom modal
    rerender(
      <div>
        <button type="button">Launcher</button>
        <ModalHarness isOpen onClose={onCloseBottom} label="Bottom Modal" prefix="Bottom " />
        <ModalHarness isOpen onClose={onCloseTop} label="Top Modal" prefix="Top " />
      </div>
    );

    const topFirst = screen.getByRole('button', { name: 'Top First' });
    const topLast = screen.getByRole('button', { name: 'Top Last' });
    expect(document.activeElement).toBe(topFirst);

    // Tab stays trapped inside the top modal
    fireEvent.keyDown(topFirst, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(topLast);

    // Escape closes ONLY the top modal
    fireEvent.keyDown(topLast, { key: 'Escape' });
    expect(onCloseTop).toHaveBeenCalledTimes(1);
    expect(onCloseBottom).not.toHaveBeenCalled();

    // Unmounting the underlying modal while the top modal is still open must NOT steal focus from top modal
    rerender(
      <div>
        <button type="button">Launcher</button>
        <ModalHarness
          isOpen={false}
          onClose={onCloseBottom}
          label="Bottom Modal"
          prefix="Bottom "
        />
        <ModalHarness isOpen onClose={onCloseTop} label="Top Modal" prefix="Top " />
      </div>
    );
    expect(document.activeElement).toBe(topLast);
  });

  it('keeps Tab trapped while skipping Escape dismissal when closeOnEscape is false', () => {
    const onClose = vi.fn();
    render(<ModalHarness isOpen onClose={onClose} closeOnEscape={false} />);

    const first = screen.getByRole('button', { name: 'First' });
    const last = screen.getByRole('button', { name: 'Last' });
    expect(document.activeElement).toBe(first);

    fireEvent.keyDown(first, { key: 'Tab', shiftKey: true });
    expect(document.activeElement).toBe(last);

    const escapeEvent = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    document.dispatchEvent(escapeEvent);
    expect(onClose).not.toHaveBeenCalled();
    expect(escapeEvent.defaultPrevented).toBe(false);
  });
});
