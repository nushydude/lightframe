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
    const onCopyImage = vi.fn();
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
        onCopyImage={onCopyImage}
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

    fireEvent.click(screen.getByRole('menuitem', { name: /Copy Full Path/ }));
    expect(onCopyFullPath).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('menuitem', { name: /Copy Filename/ }));
    expect(onCopyFilename).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('menuitem', { name: /^Mark\b/ }));
    expect(onToggleMark).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('menuitem', { name: /^Favorite\b/ }));
    expect(onToggleFavorite).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('menuitem', { name: /Reveal in Explorer/ }));
    expect(onRevealInExplorer).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('menuitem', { name: /Edit in Paint\.NET/ }));
    expect(onOpenInEditor).toHaveBeenCalledTimes(1);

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
});
