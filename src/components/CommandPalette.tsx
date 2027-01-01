import { Fragment, useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react';
import { useModalFocusTrap } from '../hooks/useModalFocusTrap';
import {
  COMMAND_CATEGORY_ORDER,
  type CommandCategory,
  type ViewerCommand,
} from '../services/commandRegistry';
import { useViewerStore } from '../state/viewerStore';
import { ToolbarIcon } from './ToolbarIcon';

interface CommandPaletteProps {
  commands: ViewerCommand[];
  isOpen: boolean;
  onClose: () => void;
}

type CategoryFilter = 'All' | CommandCategory;

interface CommandSection {
  id: string;
  label: string;
  commands: ViewerCommand[];
}

function getCommandCategory(command: ViewerCommand): CommandCategory {
  return command.category ?? 'App';
}

function formatShortcutKeys(shortcut: string): string[] {
  if (shortcut === '+') {
    return ['+'];
  }
  return shortcut.split('+').filter(Boolean);
}

function scoreCommandMatch(
  command: ViewerCommand,
  normalizedQuery: string,
  tokens: string[]
): number | null {
  const label = command.label.toLowerCase();
  const category = getCommandCategory(command).toLowerCase();
  const haystack = [label, category, ...(command.keywords ?? [])].join(' ').toLowerCase();

  if (!tokens.every((token) => haystack.includes(token))) {
    return null;
  }

  if (label === normalizedQuery) {
    return 0;
  }
  if (label.startsWith(normalizedQuery)) {
    return 1;
  }
  const allTokensInLabel = tokens.every((token) => label.includes(token));
  if (allTokensInLabel && label.startsWith(tokens[0])) {
    return 2;
  }
  if (allTokensInLabel) {
    return 3;
  }
  if (tokens.some((token) => label.includes(token))) {
    return 4;
  }
  return 5;
}

function buildCommandSections(
  enabledCommands: ViewerCommand[],
  effectiveCategory: CategoryFilter,
  query: string,
  recentCommandIds: string[]
): CommandSection[] {
  const normalizedQuery = query.trim().toLowerCase();
  const tokens = normalizedQuery ? normalizedQuery.split(/\s+/).filter(Boolean) : [];
  const scopedCommands =
    effectiveCategory === 'All'
      ? enabledCommands
      : enabledCommands.filter((command) => getCommandCategory(command) === effectiveCategory);

  if (tokens.length > 0) {
    const ranked = scopedCommands
      .map((command, index) => ({
        command,
        index,
        score: scoreCommandMatch(command, normalizedQuery, tokens),
      }))
      .filter(
        (entry): entry is { command: ViewerCommand; index: number; score: number } =>
          entry.score !== null
      )
      .sort((left, right) => left.score - right.score || left.index - right.index)
      .map((entry) => entry.command);

    return ranked.length > 0 ? [{ id: 'results', label: 'Results', commands: ranked }] : [];
  }

  if (effectiveCategory !== 'All') {
    return scopedCommands.length > 0
      ? [{ id: effectiveCategory, label: effectiveCategory, commands: scopedCommands }]
      : [];
  }

  const resultSections: CommandSection[] = [];
  const enabledById = new Map(scopedCommands.map((command) => [command.id, command]));
  const recentCommands = recentCommandIds
    .map((id) => enabledById.get(id))
    .filter((command): command is ViewerCommand => Boolean(command));
  const recentIdSet = new Set(recentCommands.map((command) => command.id));

  if (recentCommands.length > 0) {
    resultSections.push({ id: 'recent', label: 'Recent', commands: recentCommands });
  }

  for (const category of COMMAND_CATEGORY_ORDER) {
    const categoryCommands = scopedCommands.filter(
      (command) => !recentIdSet.has(command.id) && getCommandCategory(command) === category
    );
    if (categoryCommands.length > 0) {
      resultSections.push({ id: category, label: category, commands: categoryCommands });
    }
  }

  return resultSections;
}

interface CommandPaletteListProps {
  sections: CommandSection[];
  activeIndex: number;
  itemRefs: MutableRefObject<Map<string, HTMLButtonElement>>;
  onRunCommand: (command: ViewerCommand) => void;
  onHoverIndex: (index: number) => void;
}

function CommandPaletteList({
  sections,
  activeIndex,
  itemRefs,
  onRunCommand,
  onHoverIndex,
}: CommandPaletteListProps) {
  if (sections.length === 0) {
    return (
      <ul className="command-palette-list" role="listbox" aria-label="Available commands">
        <li className="command-palette-empty">No matching commands</li>
      </ul>
    );
  }

  let runningIndex = 0;

  return (
    <ul className="command-palette-list" role="listbox" aria-label="Available commands">
      {sections.map((section) => {
        const showCategoryBadge = section.id === 'results' || section.id === 'recent';
        return (
          <Fragment key={section.id}>
            <li className="command-palette-section-label" role="presentation">
              <span>{section.label}</span>
              <span className="command-palette-section-count">{section.commands.length}</span>
            </li>
            {section.commands.map((command) => {
              const itemIndex = runningIndex++;
              const isActive = itemIndex === activeIndex;
              return (
                <li key={command.id} role="option" aria-selected={isActive}>
                  <button
                    ref={(element) => {
                      if (element) {
                        itemRefs.current.set(command.id, element);
                      } else {
                        itemRefs.current.delete(command.id);
                      }
                    }}
                    type="button"
                    className={`command-palette-item ${isActive ? 'active' : ''}`}
                    onClick={() => onRunCommand(command)}
                    onMouseEnter={() => onHoverIndex(itemIndex)}
                  >
                    <span className="command-palette-item-main">
                      {command.icon && (
                        <span className="command-palette-item-icon" aria-hidden="true">
                          <ToolbarIcon name={command.icon} />
                        </span>
                      )}
                      <span className="command-palette-item-label">{command.label}</span>
                      {showCategoryBadge && (
                        <span className="command-palette-item-category">
                          {getCommandCategory(command)}
                        </span>
                      )}
                    </span>
                    {command.shortcut && (
                      <span className="command-palette-shortcut">
                        {formatShortcutKeys(command.shortcut).map((key, keyIndex) => (
                          <kbd key={`${command.id}-${key}-${keyIndex}`}>{key}</kbd>
                        ))}
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
          </Fragment>
        );
      })}
    </ul>
  );
}

interface CommandPaletteHeaderProps {
  query: string;
  inputRef: MutableRefObject<HTMLInputElement | null>;
  availableCategories: CommandCategory[];
  effectiveCategory: CategoryFilter;
  onQueryChange: (value: string) => void;
  onClearQuery: () => void;
  onKeyDown: (event: React.KeyboardEvent<HTMLInputElement>) => void;
  onSelectCategory: (category: CategoryFilter) => void;
}

function CommandPaletteHeader({
  query,
  inputRef,
  availableCategories,
  effectiveCategory,
  onQueryChange,
  onClearQuery,
  onKeyDown,
  onSelectCategory,
}: CommandPaletteHeaderProps) {
  return (
    <div className="command-palette-header">
      <h2 id="command-palette-title" className="sr-only">
        Command Palette
      </h2>
      <div className="command-palette-search">
        <svg
          className="command-palette-search-icon"
          viewBox="0 0 24 24"
          aria-hidden="true"
          focusable="false"
        >
          <circle cx="11" cy="11" r="7" />
          <path d="m20 20-3.5-3.5" />
        </svg>
        <input
          ref={inputRef}
          className="command-palette-input"
          aria-label="Search commands"
          placeholder="Search commands..."
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={onKeyDown}
        />
        {query.length > 0 && (
          <button
            type="button"
            className="command-palette-clear"
            aria-label="Clear search"
            onClick={onClearQuery}
          >
            ×
          </button>
        )}
        <kbd className="command-palette-esc">Esc</kbd>
      </div>
      {availableCategories.length > 1 && (
        <div className="command-palette-categories" role="tablist" aria-label="Command categories">
          {(['All', ...availableCategories] as CategoryFilter[]).map((category) => (
            <button
              key={category}
              type="button"
              role="tab"
              aria-selected={effectiveCategory === category}
              className={`command-palette-category-pill ${effectiveCategory === category ? 'active' : ''}`}
              onClick={() => onSelectCategory(category)}
            >
              {category}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function stepActiveIndex(current: number, delta: number, count: number): number {
  if (count === 0) {
    return 0;
  }
  return (current + delta + count) % count;
}

function useCommandEnablementState() {
  const currentImagePath = useViewerStore((state) => state.currentImagePath);
  const images = useViewerStore((state) => state.images);
  const allImages = useViewerStore((state) => state.allImages);
  const rotation = useViewerStore((state) => state.rotation);
  const viewMode = useViewerStore((state) => state.viewMode);
  const isSlideshowActive = useViewerStore((state) => state.isSlideshowActive);

  return useMemo(
    () =>
      ({
        ...useViewerStore.getState(),
        currentImagePath,
        images,
        allImages,
        rotation,
        viewMode,
        isSlideshowActive,
      }) as ReturnType<typeof useViewerStore.getState>,
    [allImages, currentImagePath, images, isSlideshowActive, rotation, viewMode]
  );
}

function createPaletteKeyDownHandler(options: {
  visibleCommands: ViewerCommand[];
  activeIndex: number;
  setActiveIndex: React.Dispatch<React.SetStateAction<number>>;
  onRunCommand: (command: ViewerCommand) => void;
  onClose: () => void;
}) {
  return (event: React.KeyboardEvent<HTMLInputElement>) => {
    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        options.setActiveIndex((current) =>
          stepActiveIndex(current, 1, options.visibleCommands.length)
        );
        return;
      case 'ArrowUp':
        event.preventDefault();
        options.setActiveIndex((current) =>
          stepActiveIndex(current, -1, options.visibleCommands.length)
        );
        return;
      case 'Enter': {
        event.preventDefault();
        const command = options.visibleCommands[options.activeIndex];
        if (command) {
          options.onRunCommand(command);
        }
        return;
      }
      case 'Escape':
        event.preventDefault();
        options.onClose();
        return;
    }
  };
}

function useActiveCommandSync(options: {
  isOpen: boolean;
  visibleCommands: ViewerCommand[];
  activeIndex: number;
  setActiveIndex: React.Dispatch<React.SetStateAction<number>>;
  itemRefs: MutableRefObject<Map<string, HTMLButtonElement>>;
}) {
  const { isOpen, visibleCommands, activeIndex, setActiveIndex, itemRefs } = options;

  useEffect(() => {
    if (visibleCommands.length === 0) {
      setActiveIndex(0);
      return;
    }

    if (activeIndex >= visibleCommands.length) {
      setActiveIndex(visibleCommands.length - 1);
    }
  }, [activeIndex, setActiveIndex, visibleCommands]);

  useEffect(() => {
    if (!isOpen) {
      return;
    }

    const activeCommand = visibleCommands[activeIndex];
    if (activeCommand) {
      itemRefs.current.get(activeCommand.id)?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [activeIndex, isOpen, itemRefs, visibleCommands]);
}

function CommandPaletteFooter({ count }: { count: number }) {
  return (
    <div className="command-palette-footer">
      <span className="command-palette-hints">
        <span>
          <kbd>↑↓</kbd> Navigate
        </span>
        <span>
          <kbd>↵</kbd> Run
        </span>
        <span>
          <kbd>Esc</kbd> Close
        </span>
      </span>
      <span className="command-palette-count">
        {count} {count === 1 ? 'command' : 'commands'}
      </span>
    </div>
  );
}

function usePaletteModel(
  commands: ViewerCommand[],
  selectedCategory: CategoryFilter,
  query: string
) {
  const recentCommandIds = useViewerStore((state) => state.recentCommandIds);
  const commandEnablementState = useCommandEnablementState();

  const enabledCommands = useMemo(
    () => commands.filter((command) => command.isEnabled(commandEnablementState)),
    [commandEnablementState, commands]
  );

  const availableCategories = useMemo(() => {
    const present = new Set(enabledCommands.map(getCommandCategory));
    return COMMAND_CATEGORY_ORDER.filter((category) => present.has(category));
  }, [enabledCommands]);

  const effectiveCategory: CategoryFilter =
    selectedCategory === 'All' || availableCategories.includes(selectedCategory)
      ? selectedCategory
      : 'All';

  const sections = useMemo(
    () => buildCommandSections(enabledCommands, effectiveCategory, query, recentCommandIds),
    [effectiveCategory, enabledCommands, query, recentCommandIds]
  );

  const visibleCommands = useMemo(
    () => sections.flatMap((section) => section.commands),
    [sections]
  );

  return { availableCategories, effectiveCategory, sections, visibleCommands };
}

export function CommandPalette({ commands, isOpen, onClose }: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<CategoryFilter>('All');
  const [activeIndex, setActiveIndex] = useState(0);
  const paletteRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const itemRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const recordRecentCommand = useViewerStore((state) => state.recordRecentCommand);
  const { availableCategories, effectiveCategory, sections, visibleCommands } = usePaletteModel(
    commands,
    selectedCategory,
    query
  );

  useModalFocusTrap({
    isOpen,
    containerRef: paletteRef,
    onClose,
    initialFocusRef: inputRef,
  });

  useEffect(() => {
    if (!isOpen) {
      return;
    }

    setQuery('');
    setSelectedCategory('All');
    setActiveIndex(0);
  }, [isOpen]);

  useActiveCommandSync({
    isOpen,
    visibleCommands,
    activeIndex,
    setActiveIndex,
    itemRefs,
  });

  const runCommand = async (command: ViewerCommand) => {
    recordRecentCommand(command.id);
    try {
      await command.run();
    } catch (error) {
      console.error(`Command "${command.id}" failed:`, error);
    } finally {
      onClose();
    }
  };

  const handleKeyDown = createPaletteKeyDownHandler({
    visibleCommands,
    activeIndex,
    setActiveIndex,
    onRunCommand: (command) => void runCommand(command),
    onClose,
  });

  if (!isOpen) {
    return null;
  }

  return (
    <div className="command-palette-overlay" onClick={onClose}>
      <div
        ref={paletteRef}
        className="command-palette"
        role="dialog"
        aria-modal="true"
        aria-labelledby="command-palette-title"
        tabIndex={-1}
        onClick={(event) => event.stopPropagation()}
      >
        <CommandPaletteHeader
          query={query}
          inputRef={inputRef}
          availableCategories={availableCategories}
          effectiveCategory={effectiveCategory}
          onQueryChange={(value) => {
            setQuery(value);
            setActiveIndex(0);
          }}
          onClearQuery={() => {
            setQuery('');
            setActiveIndex(0);
            inputRef.current?.focus();
          }}
          onKeyDown={handleKeyDown}
          onSelectCategory={(category) => {
            setSelectedCategory(category);
            setActiveIndex(0);
            inputRef.current?.focus();
          }}
        />

        <CommandPaletteList
          sections={sections}
          activeIndex={activeIndex}
          itemRefs={itemRefs}
          onRunCommand={(command) => void runCommand(command)}
          onHoverIndex={setActiveIndex}
        />

        <CommandPaletteFooter count={visibleCommands.length} />
      </div>
    </div>
  );
}
