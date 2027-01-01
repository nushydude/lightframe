import { createRef } from 'react';
import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ViewerContextMenu } from './ViewerContextMenu';

describe('ViewerContextMenu', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1000 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
  });

  it('clamps to all four viewport edges and prevents native right-click context menu leaks', () => {
    const parentContextMenu = vi.fn();
    const menuRef = createRef<HTMLDivElement>();

    const { rerender } = render(
      <div onContextMenu={parentContextMenu}>
        <ViewerContextMenu
          x={990}
          y={790}
          touchFriendly={false}
          fileName="photo.jpg"
          isMarked={false}
          menuRef={menuRef}
          onClose={vi.fn()}
          onToggleMark={vi.fn()}
          onCopyImage={vi.fn()}
          onCopyText={vi.fn()}
          onCopyFileName={vi.fn()}
          onCopyPath={vi.fn()}
          onFindSimilar={vi.fn()}
          onRemoveBackground={vi.fn()}
          onReveal={vi.fn()}
          onOpenInEditor={vi.fn()}
          onDelete={vi.fn()}
        />
      </div>
    );

    const menu = screen.getByRole('menu', { name: 'Image actions' });
    expect(parseFloat(menu.style.left)).toBeLessThan(990);
    expect(parseFloat(menu.style.top)).toBeLessThan(790);
    expect(menu.style.maxWidth).toContain('100vw');
    expect(menu.style.maxHeight).toContain('100vh');

    const contextEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    menu.dispatchEvent(contextEvent);
    expect(contextEvent.defaultPrevented).toBe(true);
    expect(parentContextMenu).not.toHaveBeenCalled();

    rerender(
      <div onContextMenu={parentContextMenu}>
        <ViewerContextMenu
          x={-30}
          y={-15}
          touchFriendly={false}
          fileName="photo.jpg"
          isMarked={false}
          menuRef={menuRef}
          onClose={vi.fn()}
          onToggleMark={vi.fn()}
          onCopyImage={vi.fn()}
          onCopyText={vi.fn()}
          onCopyFileName={vi.fn()}
          onCopyPath={vi.fn()}
          onFindSimilar={vi.fn()}
          onRemoveBackground={vi.fn()}
          onReveal={vi.fn()}
          onOpenInEditor={vi.fn()}
          onDelete={vi.fn()}
        />
      </div>
    );

    expect(parseFloat(menu.style.left)).toBeGreaterThanOrEqual(8);
    expect(parseFloat(menu.style.top)).toBeGreaterThanOrEqual(8);
  });
});
