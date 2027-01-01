import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ContactSheetContextMenu } from './ContactSheetContextMenu';

describe('ContactSheetContextMenu', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: 1000 });
    Object.defineProperty(window, 'innerHeight', { configurable: true, value: 800 });
  });

  it('renders all sections, clamps to viewport bounds, and invokes actions', () => {
    const onClose = vi.fn();
    const onQuickPreview = vi.fn();
    const onOpenInViewer = vi.fn();
    const onFindSimilar = vi.fn();
    const onRemoveBackground = vi.fn();
    const onCopyImage = vi.fn();
    const onCopyText = vi.fn();
    const onCopyFullPath = vi.fn();
    const onCopyFilename = vi.fn();
    const onToggleMark = vi.fn();
    const onToggleFavorite = vi.fn();
    const onRevealInExplorer = vi.fn();
    const onOpenInEditor = vi.fn();
    const onDelete = vi.fn();

    render(
      <ContactSheetContextMenu
        x={980}
        y={790}
        fileName="sample.jpg"
        isMarked={false}
        isFavorite={false}
        bulkTargetCount={1}
        externalEditorLabel="Paint.NET"
        onClose={onClose}
        onQuickPreview={onQuickPreview}
        onOpenInViewer={onOpenInViewer}
        onFindSimilar={onFindSimilar}
        onRemoveBackground={onRemoveBackground}
        onCopyImage={onCopyImage}
        onCopyText={onCopyText}
        onCopyFullPath={onCopyFullPath}
        onCopyFilename={onCopyFilename}
        onToggleMark={onToggleMark}
        onToggleFavorite={onToggleFavorite}
        onRevealInExplorer={onRevealInExplorer}
        onOpenInEditor={onOpenInEditor}
        onDelete={onDelete}
      />
    );

    const menu = screen.getByRole('menu', { name: 'Actions for sample.jpg' });
    expect(parseFloat(menu.style.left)).toBeLessThan(980);
    expect(parseFloat(menu.style.top)).toBeLessThan(790);

    fireEvent.click(screen.getByRole('menuitem', { name: /Quick Preview/ }));
    expect(onQuickPreview).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('menuitem', { name: /Open in Viewer/ }));
    expect(onOpenInViewer).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('menuitem', { name: /Find similar images/ }));
    expect(onFindSimilar).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('menuitem', { name: /Copy Image/ }));
    expect(onCopyImage).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('menuitem', { name: /Copy Text from Image/ }));
    expect(onCopyText).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('menuitem', { name: /Copy Full Path/ }));
    expect(onCopyFullPath).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('menuitem', { name: /Copy Filename/ }));
    expect(onCopyFilename).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('menuitem', { name: /^Mark\b/ }));
    expect(onToggleMark).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('menuitem', { name: /^Favorite\b/ }));
    expect(onToggleFavorite).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('menuitem', { name: /Reveal in Folder/ }));
    expect(onRevealInExplorer).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('menuitem', { name: /Edit in Paint\.NET/ }));
    expect(onOpenInEditor).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('menuitem', { name: /Save subject cutout \(PNG\)/ }));
    expect(onRemoveBackground).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('menuitem', { name: /Delete/ }));
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it('displays bulk labels when targeting a multi-selection and dismisses on Escape or outside click', () => {
    const onClose = vi.fn();

    render(
      <ContactSheetContextMenu
        x={100}
        y={100}
        fileName="sample.jpg"
        isMarked={true}
        isFavorite={true}
        bulkTargetCount={4}
        onClose={onClose}
        onQuickPreview={vi.fn()}
        onOpenInViewer={vi.fn()}
        onCopyImage={vi.fn()}
        onCopyFullPath={vi.fn()}
        onCopyFilename={vi.fn()}
        onToggleMark={vi.fn()}
        onToggleFavorite={vi.fn()}
        onRevealInExplorer={vi.fn()}
        onOpenInEditor={vi.fn()}
        onDelete={vi.fn()}
      />
    );

    expect(screen.getByRole('menuitem', { name: /Unmark 4 selected/ })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /Unfavorite 4 selected/ })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /Delete 4 selected/ })).toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /^Edit\b/ })).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.pointerDown(document.body);
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('renders Copy N Paths and transfer submenus for single and multi-selection targets', () => {
    const onClose = vi.fn();
    const onCopySelectedPaths = vi.fn();
    const onTransferToDestination = vi.fn();
    const onChooseTransferFolder = vi.fn();
    const destinations = [{ id: 'fav', label: 'Favorites', path: 'D:/Favorites' }];

    const { rerender } = render(
      <ContactSheetContextMenu
        x={100}
        y={100}
        fileName="sample.jpg"
        isMarked={false}
        isFavorite={false}
        bulkTargetCount={1}
        quickDestinations={destinations}
        onClose={onClose}
        onQuickPreview={vi.fn()}
        onOpenInViewer={vi.fn()}
        onCopyImage={vi.fn()}
        onCopyFullPath={vi.fn()}
        onCopySelectedPaths={onCopySelectedPaths}
        onCopyFilename={vi.fn()}
        onToggleMark={vi.fn()}
        onToggleFavorite={vi.fn()}
        onRevealInExplorer={vi.fn()}
        onOpenInEditor={vi.fn()}
        onTransferToDestination={onTransferToDestination}
        onChooseTransferFolder={onChooseTransferFolder}
        onDelete={vi.fn()}
      />
    );

    expect(screen.queryByRole('menuitem', { name: /Copy 1 Paths/ })).not.toBeInTheDocument();
    expect(screen.getByText('Copy To')).toBeInTheDocument();
    expect(screen.getByText('Move To')).toBeInTheDocument();

    fireEvent.click(screen.getByText('Copy To'));
    fireEvent.click(screen.getAllByRole('menuitem', { name: 'Favorites' })[0]);
    expect(onTransferToDestination).toHaveBeenCalledWith(destinations[0], 'copy');
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(
      <ContactSheetContextMenu
        x={100}
        y={100}
        fileName="sample.jpg"
        isMarked={false}
        isFavorite={false}
        bulkTargetCount={3}
        quickDestinations={destinations}
        onClose={onClose}
        onQuickPreview={vi.fn()}
        onOpenInViewer={vi.fn()}
        onCopyImage={vi.fn()}
        onCopyFullPath={vi.fn()}
        onCopySelectedPaths={onCopySelectedPaths}
        onCopyFilename={vi.fn()}
        onToggleMark={vi.fn()}
        onToggleFavorite={vi.fn()}
        onRevealInExplorer={vi.fn()}
        onOpenInEditor={vi.fn()}
        onTransferToDestination={onTransferToDestination}
        onChooseTransferFolder={onChooseTransferFolder}
        onDelete={vi.fn()}
      />
    );

    fireEvent.click(screen.getByRole('menuitem', { name: /Copy 3 Paths/ }));
    expect(onCopySelectedPaths).toHaveBeenCalledTimes(1);

    expect(screen.getByText('Copy 3 Selected To')).toBeInTheDocument();
    expect(screen.getByText('Move 3 Selected To')).toBeInTheDocument();

    fireEvent.click(screen.getByText('Move 3 Selected To'));
    fireEvent.click(screen.getAllByRole('menuitem', { name: 'Choose Folder...' })[1]);
    expect(onChooseTransferFolder).toHaveBeenCalledWith('move');
  });

  it('renders touch-friendly presentation with header, count, close button, and backdrop', () => {
    const onClose = vi.fn();

    const { rerender } = render(
      <ContactSheetContextMenu
        x={100}
        y={100}
        fileName="portrait.jpg"
        isMarked={false}
        isFavorite={false}
        bulkTargetCount={1}
        onClose={onClose}
        onQuickPreview={vi.fn()}
        onOpenInViewer={vi.fn()}
        onCopyImage={vi.fn()}
        onCopyFullPath={vi.fn()}
        onCopyFilename={vi.fn()}
        onToggleMark={vi.fn()}
        onToggleFavorite={vi.fn()}
        onRevealInExplorer={vi.fn()}
        onOpenInEditor={vi.fn()}
        onDelete={vi.fn()}
      />
    );

    const compactMenu = screen.getByRole('menu', { name: 'Actions for portrait.jpg' });
    expect(compactMenu).toHaveAttribute('data-presentation', 'pointer');
    expect(compactMenu).not.toHaveClass('context-menu--touch');
    expect(document.querySelector('.context-menu-backdrop')).toBeNull();

    rerender(
      <ContactSheetContextMenu
        x={100}
        y={100}
        touchFriendly
        fileName="portrait.jpg"
        isMarked={false}
        isFavorite={false}
        bulkTargetCount={3}
        onClose={onClose}
        onQuickPreview={vi.fn()}
        onOpenInViewer={vi.fn()}
        onCopyImage={vi.fn()}
        onCopyFullPath={vi.fn()}
        onCopyFilename={vi.fn()}
        onToggleMark={vi.fn()}
        onToggleFavorite={vi.fn()}
        onRevealInExplorer={vi.fn()}
        onOpenInEditor={vi.fn()}
        onDelete={vi.fn()}
      />
    );

    const touchMenu = screen.getByRole('menu', { name: 'Actions for portrait.jpg' });
    expect(touchMenu).toHaveAttribute('data-presentation', 'touch');
    expect(touchMenu).toHaveClass('context-menu--touch');
    expect(screen.getByText('portrait.jpg · 3 selected')).toBeInTheDocument();

    const backdrop = document.querySelector('.contact-sheet-context-menu-backdrop');
    expect(backdrop).not.toBeNull();
    fireEvent.pointerDown(backdrop!);
    expect(onClose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'Close actions menu' }));
    expect(onClose).toHaveBeenCalledTimes(2);
  });

  it('clamps to all four viewport edges and blocks native right-click context menus', () => {
    const parentContextMenu = vi.fn();
    render(
      <div onContextMenu={parentContextMenu}>
        <ContactSheetContextMenu
          x={-40}
          y={-20}
          fileName="edge.jpg"
          isMarked={false}
          isFavorite={false}
          bulkTargetCount={1}
          onClose={vi.fn()}
          onQuickPreview={vi.fn()}
          onOpenInViewer={vi.fn()}
          onCopyImage={vi.fn()}
          onCopyFullPath={vi.fn()}
          onCopyFilename={vi.fn()}
          onToggleMark={vi.fn()}
          onToggleFavorite={vi.fn()}
          onRevealInExplorer={vi.fn()}
          onOpenInEditor={vi.fn()}
          onDelete={vi.fn()}
        />
      </div>
    );

    const menu = screen.getByRole('menu', { name: 'Actions for edge.jpg' });
    expect(parseFloat(menu.style.left)).toBeGreaterThanOrEqual(8);
    expect(parseFloat(menu.style.top)).toBeGreaterThanOrEqual(8);
    expect(menu.style.maxWidth).toContain('100vw');
    expect(menu.style.maxHeight).toContain('100vh');

    const contextEvent = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    menu.dispatchEvent(contextEvent);
    expect(contextEvent.defaultPrevented).toBe(true);
    expect(parentContextMenu).not.toHaveBeenCalled();
  });
});
