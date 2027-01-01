import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { CommandPalette } from './CommandPalette';
import type { ViewerCommand } from '../services/commandRegistry';
import { useViewerStore } from '../state/viewerStore';

describe('CommandPalette', () => {
  beforeEach(() => {
    useViewerStore.getState().reset();
  });

  function renderPalette(commands: ViewerCommand[]) {
    const onClose = vi.fn();
    render(<CommandPalette commands={commands} isOpen onClose={onClose} />);
    return { onClose };
  }

  const baseCommands: ViewerCommand[] = [
    {
      id: 'open-file',
      label: 'Open File',
      keywords: ['file'],
      shortcut: 'Ctrl+O',
      isEnabled: () => true,
      run: vi.fn(),
    },
    {
      id: 'next-image',
      label: 'Next Image',
      keywords: ['next'],
      isEnabled: () => true,
      run: vi.fn(),
    },
  ];

  it('renders and focuses search input', () => {
    renderPalette(baseCommands);

    const input = screen.getByLabelText('Search commands');
    expect(input).toBeInTheDocument();
    expect(document.activeElement).toBe(input);
    expect(screen.getByRole('dialog', { name: 'Command Palette' })).toBeInTheDocument();
  });

  it('filters commands by label and keywords', () => {
    renderPalette(baseCommands);

    const input = screen.getByLabelText('Search commands');
    fireEvent.change(input, { target: { value: 'next' } });
    expect(screen.getByText('Next Image')).toBeInTheDocument();
    expect(screen.queryByText('Open File')).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: 'file' } });
    expect(screen.getByText('Open File')).toBeInTheDocument();
  });

  it('moves active command with arrow keys and executes on Enter', async () => {
    const commands = baseCommands.map((command) => ({ ...command, run: vi.fn() }));
    const { onClose } = renderPalette(commands);
    const input = screen.getByLabelText('Search commands');

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(commands[1].run).toHaveBeenCalledTimes(1);
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it('closes on Escape', () => {
    const { onClose } = renderPalette(baseCommands);
    const input = screen.getByLabelText('Search commands');

    fireEvent.keyDown(input, { key: 'Escape' });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('hides disabled commands', () => {
    const commands: ViewerCommand[] = [
      ...baseCommands,
      {
        id: 'disabled',
        label: 'Disabled Action',
        isEnabled: () => false,
        run: vi.fn(),
      },
    ];

    renderPalette(commands);

    expect(screen.queryByText('Disabled Action')).not.toBeInTheDocument();
  });

  it('groups commands by category and filters by category pills', () => {
    const categorizedCommands: ViewerCommand[] = [
      {
        id: 'open-file',
        label: 'Open File',
        category: 'File',
        icon: 'file',
        shortcut: 'Ctrl+O',
        isEnabled: () => true,
        run: vi.fn(),
      },
      {
        id: 'zoom-in',
        label: 'Zoom In',
        category: 'View',
        icon: 'zoomIn',
        shortcut: '+',
        isEnabled: () => true,
        run: vi.fn(),
      },
      {
        id: 'rotate-right',
        label: 'Rotate Right',
        category: 'Edit',
        icon: 'rotateCw',
        shortcut: 'R',
        isEnabled: () => true,
        run: vi.fn(),
      },
    ];

    renderPalette(categorizedCommands);

    const tabs = screen.getByRole('tablist', { name: 'Command categories' });
    expect(tabs).toHaveTextContent('All');
    expect(tabs).toHaveTextContent('File');
    expect(tabs).toHaveTextContent('View');
    expect(tabs).toHaveTextContent('Edit');

    fireEvent.click(screen.getByRole('tab', { name: 'View' }));
    expect(screen.getByText('Zoom In')).toBeInTheDocument();
    expect(screen.queryByText('Open File')).not.toBeInTheDocument();
    expect(screen.queryByText('Rotate Right')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('tab', { name: 'All' }));
    expect(screen.getByText('Open File')).toBeInTheDocument();
    expect(screen.getByText('Rotate Right')).toBeInTheDocument();
  });

  it('supports multi-token and category search with relevance ranking', () => {
    const searchableCommands: ViewerCommand[] = [
      {
        id: 'toggle-slideshow-shuffle',
        label: 'Toggle Slideshow Shuffle',
        category: 'Slideshow',
        keywords: ['random'],
        isEnabled: () => true,
        run: vi.fn(),
      },
      {
        id: 'start-slideshow',
        label: 'Start Slideshow',
        category: 'Slideshow',
        keywords: ['play'],
        isEnabled: () => true,
        run: vi.fn(),
      },
      {
        id: 'open-folder',
        label: 'Open Folder',
        category: 'File',
        keywords: ['directory'],
        isEnabled: () => true,
        run: vi.fn(),
      },
    ];

    renderPalette(searchableCommands);
    const input = screen.getByLabelText('Search commands');

    fireEvent.change(input, { target: { value: 'slideshow random' } });
    expect(screen.getByText('Toggle Slideshow Shuffle')).toBeInTheDocument();
    expect(screen.queryByText('Start Slideshow')).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: 'file dir' } });
    expect(screen.getByText('Open Folder')).toBeInTheDocument();
    expect(screen.queryByText('Toggle Slideshow Shuffle')).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: 'start' } });
    const items = screen.getAllByRole('option');
    expect(items[0]).toHaveTextContent('Start Slideshow');
  });

  it('shows recently executed commands in a Recent section and navigates across sections', async () => {
    const commands: ViewerCommand[] = [
      {
        id: 'open-file',
        label: 'Open File',
        category: 'File',
        isEnabled: () => true,
        run: vi.fn(),
      },
      {
        id: 'zoom-in',
        label: 'Zoom In',
        category: 'View',
        isEnabled: () => true,
        run: vi.fn(),
      },
      {
        id: 'rotate-right',
        label: 'Rotate Right',
        category: 'Edit',
        isEnabled: () => true,
        run: vi.fn(),
      },
    ];

    const onClose = vi.fn();
    const { rerender } = render(<CommandPalette commands={commands} isOpen onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: /Rotate Right/i }));

    await waitFor(() => {
      expect(commands[2].run).toHaveBeenCalledTimes(1);
    });

    rerender(<CommandPalette commands={commands} isOpen={false} onClose={onClose} />);
    rerender(<CommandPalette commands={commands} isOpen onClose={onClose} />);

    expect(screen.getByText('Recent')).toBeInTheDocument();
    const options = screen.getAllByRole('option');
    expect(options[0]).toHaveTextContent('Rotate Right');
    expect(options[1]).toHaveTextContent('Open File');
    expect(options[2]).toHaveTextContent('Zoom In');

    const input = screen.getByLabelText('Search commands');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => {
      expect(commands[1].run).toHaveBeenCalledTimes(1);
    });
  });

  it('catches rejected command promises without unhandled rejection and still closes', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failingCommand: ViewerCommand = {
      id: 'failing-action',
      label: 'Failing Action',
      isEnabled: () => true,
      run: vi.fn().mockRejectedValue(new Error('command exploded')),
    };

    try {
      const { onClose } = renderPalette([failingCommand]);
      fireEvent.click(screen.getByRole('button', { name: /Failing Action/i }));

      await waitFor(() => {
        expect(failingCommand.run).toHaveBeenCalledTimes(1);
        expect(onClose).toHaveBeenCalledTimes(1);
      });
      expect(consoleErrorSpy).toHaveBeenCalled();
    } finally {
      consoleErrorSpy.mockRestore();
    }
  });

  it('closes on Escape even when focus is outside the search input and restores focus on close', () => {
    const categorizedCommands: ViewerCommand[] = [
      {
        id: 'open-file',
        label: 'Open File',
        category: 'File',
        isEnabled: () => true,
        run: vi.fn(),
      },
      {
        id: 'zoom-in',
        label: 'Zoom In',
        category: 'View',
        isEnabled: () => true,
        run: vi.fn(),
      },
    ];

    const onClose = vi.fn();
    const { rerender } = render(
      <div>
        <button type="button">Launcher</button>
        <CommandPalette commands={categorizedCommands} isOpen={false} onClose={onClose} />
      </div>
    );

    const launcher = screen.getByRole('button', { name: 'Launcher' });
    launcher.focus();

    rerender(
      <div>
        <button type="button">Launcher</button>
        <CommandPalette commands={categorizedCommands} isOpen onClose={onClose} />
      </div>
    );

    const viewTab = screen.getByRole('tab', { name: 'View' });
    viewTab.focus();
    expect(document.activeElement).toBe(viewTab);

    fireEvent.keyDown(viewTab, { key: 'Escape' });
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(
      <div>
        <button type="button">Launcher</button>
        <CommandPalette commands={categorizedCommands} isOpen={false} onClose={onClose} />
      </div>
    );
    expect(document.activeElement).toBe(launcher);
  });
});
