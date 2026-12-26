import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createViewerCommands } from './commandRegistry';
import { useViewerStore } from '../state/viewerStore';
import { useSettingsStore } from '../state/settingsStore';
import { DEFAULT_SETTINGS } from '../types/settings';

describe('createViewerCommands', () => {
  beforeEach(() => {
    useViewerStore.getState().reset();
    useSettingsStore.setState((state) => ({ ...state, settings: { ...DEFAULT_SETTINGS } }));
  });

  it('provides live slideshow setting toggle commands for multi-image viewers', async () => {
    useViewerStore.setState({
      images: [
        {
          path: 'one.jpg',
          file_name: 'one.jpg',
          extension: 'jpg',
          size_bytes: 1,
          modified_at: null,
        },
        {
          path: 'two.jpg',
          file_name: 'two.jpg',
          extension: 'jpg',
          size_bytes: 1,
          modified_at: null,
        },
      ],
    });
    const commands = createViewerCommands({
      openFilePicker: vi.fn(),
      openFolderPicker: vi.fn(),
      goNext: vi.fn(),
      goPrev: vi.fn(),
      goFirst: vi.fn(),
      goLast: vi.fn(),
      toggleFullscreen: vi.fn().mockResolvedValue(undefined),
      saveRotation: vi.fn().mockResolvedValue(undefined),
      revealCurrentImage: vi.fn().mockResolvedValue(undefined),
      openCurrentImageInEditor: vi.fn().mockResolvedValue(undefined),
      copyCurrentImage: vi.fn().mockResolvedValue(undefined),
      copyCurrentImagePath: vi.fn().mockResolvedValue(undefined),
      deleteCurrentImage: vi.fn().mockResolvedValue(undefined),
      toggleProjector: vi.fn().mockResolvedValue(undefined),
      enterCropMode: vi.fn(),
      startSlideshow: vi.fn(),
      toggleCompareMode: vi.fn(),
      toggleMarkedCurrent: vi.fn(),
      togglePerformanceTelemetry: vi.fn(),
      resetPerformanceTelemetry: vi.fn(),
    });

    for (const id of [
      'toggle-slideshow-shuffle',
      'toggle-slideshow-repeat',
      'toggle-slideshow-direction',
    ]) {
      const command = commands.find((item) => item.id === id);
      expect(command?.isEnabled(useViewerStore.getState())).toBe(true);
      await command?.run();
    }
    expect(useSettingsStore.getState().settings).toMatchObject({
      shuffleSlideshow: true,
      loopSlideshow: true,
      slideshowDirection: 'reverse',
    });

    useViewerStore.setState({ images: [useViewerStore.getState().images[0]] });
    expect(
      commands
        .find((item) => item.id === 'toggle-slideshow-shuffle')
        ?.isEnabled(useViewerStore.getState())
    ).toBe(false);
  });

  it('executes file actions directly in grid mode', async () => {
    const saveRotation = vi.fn().mockResolvedValue(undefined);
    const revealCurrentImage = vi.fn().mockResolvedValue(undefined);
    const openCurrentImageInEditor = vi.fn().mockResolvedValue(undefined);
    const copyCurrentImage = vi.fn().mockResolvedValue(undefined);
    const deleteCurrentImage = vi.fn().mockResolvedValue(undefined);
    const toggleProjector = vi.fn().mockResolvedValue(undefined);

    useViewerStore.setState({
      currentImagePath: 'c:/images/test.jpg',
      currentIndex: 0,
      rotation: 90,
      viewMode: 'grid',
    });

    const commands = createViewerCommands({
      openFilePicker: vi.fn(),
      openFolderPicker: vi.fn(),
      goNext: vi.fn(),
      goPrev: vi.fn(),
      goFirst: vi.fn(),
      goLast: vi.fn(),
      toggleFullscreen: vi.fn().mockResolvedValue(undefined),
      saveRotation,
      revealCurrentImage,
      openCurrentImageInEditor,
      copyCurrentImage,
      copyCurrentImagePath: vi.fn().mockResolvedValue(undefined),
      deleteCurrentImage,
      toggleProjector,
      enterCropMode: vi.fn(),
      startSlideshow: vi.fn(),
      toggleCompareMode: vi.fn(),
      toggleMarkedCurrent: vi.fn(),
      togglePerformanceTelemetry: vi.fn(),
      resetPerformanceTelemetry: vi.fn(),
    });

    const state = useViewerStore.getState();
    const saveRotationCommand = commands.find((command) => command.id === 'save-rotation');
    const revealCommand = commands.find((command) => command.id === 'reveal-in-folder');
    const editCommand = commands.find((command) => command.id === 'open-in-editor');
    const copyCommand = commands.find((command) => command.id === 'copy-to-clipboard');
    const deleteCommand = commands.find((command) => command.id === 'delete-image');

    expect(saveRotationCommand?.isEnabled(state)).toBe(true);
    expect(revealCommand?.isEnabled(state)).toBe(true);
    expect(editCommand?.isEnabled(state)).toBe(true);
    expect(copyCommand?.isEnabled(state)).toBe(true);
    expect(deleteCommand?.isEnabled(state)).toBe(true);

    await saveRotationCommand?.run();
    await revealCommand?.run();
    await editCommand?.run();
    await copyCommand?.run();
    await deleteCommand?.run();

    expect(saveRotation).toHaveBeenCalledTimes(1);
    expect(revealCurrentImage).toHaveBeenCalledTimes(1);
    expect(openCurrentImageInEditor).toHaveBeenCalledTimes(1);
    expect(copyCurrentImage).toHaveBeenCalledTimes(1);
    expect(deleteCurrentImage).toHaveBeenCalledTimes(1);
  });

  it('includes a crop command when rotation preview is clear', () => {
    const enterCropMode = vi.fn();

    useViewerStore.setState({
      currentImagePath: 'c:/images/test.jpg',
      rotation: 0,
    });

    const commands = createViewerCommands({
      openFilePicker: vi.fn(),
      openFolderPicker: vi.fn(),
      goNext: vi.fn(),
      goPrev: vi.fn(),
      goFirst: vi.fn(),
      goLast: vi.fn(),
      toggleFullscreen: vi.fn().mockResolvedValue(undefined),
      saveRotation: vi.fn().mockResolvedValue(undefined),
      revealCurrentImage: vi.fn().mockResolvedValue(undefined),
      openCurrentImageInEditor: vi.fn().mockResolvedValue(undefined),
      copyCurrentImage: vi.fn().mockResolvedValue(undefined),
      copyCurrentImagePath: vi.fn().mockResolvedValue(undefined),
      deleteCurrentImage: vi.fn().mockResolvedValue(undefined),
      toggleProjector: vi.fn().mockResolvedValue(undefined),
      enterCropMode,
      startSlideshow: vi.fn(),
      toggleCompareMode: vi.fn(),
      toggleMarkedCurrent: vi.fn(),
      togglePerformanceTelemetry: vi.fn(),
      resetPerformanceTelemetry: vi.fn(),
    });

    const cropCommand = commands.find((command) => command.id === 'crop-image');
    expect(cropCommand?.isEnabled(useViewerStore.getState())).toBe(true);
    void cropCommand?.run();
    expect(enterCropMode).toHaveBeenCalledTimes(1);
  });

  it('disables the crop command while compare mode is active', () => {
    useViewerStore.setState({
      currentImagePath: 'c:/images/test.jpg',
      rotation: 0,
      viewMode: 'compare',
    });

    const commands = createViewerCommands({
      openFilePicker: vi.fn(),
      openFolderPicker: vi.fn(),
      goNext: vi.fn(),
      goPrev: vi.fn(),
      goFirst: vi.fn(),
      goLast: vi.fn(),
      toggleFullscreen: vi.fn().mockResolvedValue(undefined),
      saveRotation: vi.fn().mockResolvedValue(undefined),
      revealCurrentImage: vi.fn().mockResolvedValue(undefined),
      openCurrentImageInEditor: vi.fn().mockResolvedValue(undefined),
      copyCurrentImage: vi.fn().mockResolvedValue(undefined),
      copyCurrentImagePath: vi.fn().mockResolvedValue(undefined),
      deleteCurrentImage: vi.fn().mockResolvedValue(undefined),
      toggleProjector: vi.fn().mockResolvedValue(undefined),
      enterCropMode: vi.fn(),
      startSlideshow: vi.fn(),
      toggleCompareMode: vi.fn(),
      toggleMarkedCurrent: vi.fn(),
      togglePerformanceTelemetry: vi.fn(),
      resetPerformanceTelemetry: vi.fn(),
    });

    const cropCommand = commands.find((command) => command.id === 'crop-image');
    expect(cropCommand?.isEnabled(useViewerStore.getState())).toBe(false);
  });

  it('enables compare command only when at least two images are available', () => {
    const toggleCompareMode = vi.fn();

    const commands = createViewerCommands({
      openFilePicker: vi.fn(),
      openFolderPicker: vi.fn(),
      goNext: vi.fn(),
      goPrev: vi.fn(),
      goFirst: vi.fn(),
      goLast: vi.fn(),
      toggleFullscreen: vi.fn().mockResolvedValue(undefined),
      saveRotation: vi.fn().mockResolvedValue(undefined),
      revealCurrentImage: vi.fn().mockResolvedValue(undefined),
      openCurrentImageInEditor: vi.fn().mockResolvedValue(undefined),
      copyCurrentImage: vi.fn().mockResolvedValue(undefined),
      copyCurrentImagePath: vi.fn().mockResolvedValue(undefined),
      deleteCurrentImage: vi.fn().mockResolvedValue(undefined),
      toggleProjector: vi.fn().mockResolvedValue(undefined),
      enterCropMode: vi.fn(),
      startSlideshow: vi.fn(),
      toggleCompareMode,
      toggleMarkedCurrent: vi.fn(),
      togglePerformanceTelemetry: vi.fn(),
      resetPerformanceTelemetry: vi.fn(),
    });

    const compareCommand = commands.find((command) => command.id === 'toggle-compare');
    expect(compareCommand).toBeDefined();

    useViewerStore.setState({
      currentImagePath: 'c:/images/only.jpg',
      images: [
        {
          path: 'c:/images/only.jpg',
          file_name: 'only.jpg',
          extension: 'jpg',
          size_bytes: 1,
          modified_at: null,
        },
      ],
    });
    expect(compareCommand?.isEnabled(useViewerStore.getState())).toBe(false);

    useViewerStore.setState({
      images: [
        {
          path: 'c:/images/only.jpg',
          file_name: 'only.jpg',
          extension: 'jpg',
          size_bytes: 1,
          modified_at: null,
        },
        {
          path: 'c:/images/second.jpg',
          file_name: 'second.jpg',
          extension: 'jpg',
          size_bytes: 1,
          modified_at: null,
        },
      ],
    });
    expect(compareCommand?.isEnabled(useViewerStore.getState())).toBe(true);

    void compareCommand?.run();
    expect(toggleCompareMode).toHaveBeenCalledTimes(1);
  });

  it('exposes an external editor command with the expected shortcut', async () => {
    const openCurrentImageInEditor = vi.fn().mockResolvedValue(undefined);
    useViewerStore.setState({
      currentImagePath: 'c:/images/test.jpg',
    });

    const commands = createViewerCommands({
      openFilePicker: vi.fn(),
      openFolderPicker: vi.fn(),
      goNext: vi.fn(),
      goPrev: vi.fn(),
      goFirst: vi.fn(),
      goLast: vi.fn(),
      toggleFullscreen: vi.fn().mockResolvedValue(undefined),
      saveRotation: vi.fn().mockResolvedValue(undefined),
      revealCurrentImage: vi.fn().mockResolvedValue(undefined),
      openCurrentImageInEditor,
      copyCurrentImage: vi.fn().mockResolvedValue(undefined),
      copyCurrentImagePath: vi.fn().mockResolvedValue(undefined),
      deleteCurrentImage: vi.fn().mockResolvedValue(undefined),
      toggleProjector: vi.fn().mockResolvedValue(undefined),
      enterCropMode: vi.fn(),
      startSlideshow: vi.fn(),
      toggleCompareMode: vi.fn(),
      toggleMarkedCurrent: vi.fn(),
      togglePerformanceTelemetry: vi.fn(),
      resetPerformanceTelemetry: vi.fn(),
    });

    const editCommand = commands.find((command) => command.id === 'open-in-editor');
    expect(editCommand?.shortcut).toBe('Ctrl+E');
    expect(editCommand?.isEnabled(useViewerStore.getState())).toBe(true);

    await editCommand?.run();
    expect(openCurrentImageInEditor).toHaveBeenCalledTimes(1);
  });

  it('exposes a mark-current command with the expected shortcut', () => {
    const toggleMarkedCurrent = vi.fn();
    useViewerStore.setState({
      currentImagePath: 'c:/images/test.jpg',
    });

    const commands = createViewerCommands({
      openFilePicker: vi.fn(),
      openFolderPicker: vi.fn(),
      goNext: vi.fn(),
      goPrev: vi.fn(),
      goFirst: vi.fn(),
      goLast: vi.fn(),
      toggleFullscreen: vi.fn().mockResolvedValue(undefined),
      saveRotation: vi.fn().mockResolvedValue(undefined),
      revealCurrentImage: vi.fn().mockResolvedValue(undefined),
      openCurrentImageInEditor: vi.fn().mockResolvedValue(undefined),
      copyCurrentImage: vi.fn().mockResolvedValue(undefined),
      copyCurrentImagePath: vi.fn().mockResolvedValue(undefined),
      deleteCurrentImage: vi.fn().mockResolvedValue(undefined),
      toggleProjector: vi.fn().mockResolvedValue(undefined),
      enterCropMode: vi.fn(),
      startSlideshow: vi.fn(),
      toggleCompareMode: vi.fn(),
      toggleMarkedCurrent,
      togglePerformanceTelemetry: vi.fn(),
      resetPerformanceTelemetry: vi.fn(),
    });

    const markCommand = commands.find((command) => command.id === 'toggle-mark-current');
    expect(markCommand?.shortcut).toBe('M');
    expect(markCommand?.isEnabled(useViewerStore.getState())).toBe(true);

    void markCommand?.run();
    expect(toggleMarkedCurrent).toHaveBeenCalledTimes(1);
  });

  it('exposes performance telemetry commands', () => {
    const togglePerformanceTelemetry = vi.fn();
    const resetPerformanceTelemetry = vi.fn();

    const commands = createViewerCommands({
      openFilePicker: vi.fn(),
      openFolderPicker: vi.fn(),
      goNext: vi.fn(),
      goPrev: vi.fn(),
      goFirst: vi.fn(),
      goLast: vi.fn(),
      toggleFullscreen: vi.fn().mockResolvedValue(undefined),
      saveRotation: vi.fn().mockResolvedValue(undefined),
      revealCurrentImage: vi.fn().mockResolvedValue(undefined),
      openCurrentImageInEditor: vi.fn().mockResolvedValue(undefined),
      copyCurrentImage: vi.fn().mockResolvedValue(undefined),
      copyCurrentImagePath: vi.fn().mockResolvedValue(undefined),
      deleteCurrentImage: vi.fn().mockResolvedValue(undefined),
      toggleProjector: vi.fn().mockResolvedValue(undefined),
      enterCropMode: vi.fn(),
      startSlideshow: vi.fn(),
      toggleCompareMode: vi.fn(),
      toggleMarkedCurrent: vi.fn(),
      togglePerformanceTelemetry,
      resetPerformanceTelemetry,
    });

    const toggleCommand = commands.find((command) => command.id === 'toggle-performance-telemetry');
    const resetCommand = commands.find((command) => command.id === 'reset-performance-telemetry');

    expect(toggleCommand?.shortcut).toBe('Ctrl+Shift+F12');

    void toggleCommand?.run();
    void resetCommand?.run();

    expect(togglePerformanceTelemetry).toHaveBeenCalledTimes(1);
    expect(resetPerformanceTelemetry).toHaveBeenCalledTimes(1);
  });

  it('exposes a projector command when an image is open', async () => {
    const toggleProjector = vi.fn().mockResolvedValue(undefined);
    useViewerStore.setState({
      currentImagePath: 'c:/images/test.jpg',
    });

    const commands = createViewerCommands({
      openFilePicker: vi.fn(),
      openFolderPicker: vi.fn(),
      goNext: vi.fn(),
      goPrev: vi.fn(),
      goFirst: vi.fn(),
      goLast: vi.fn(),
      toggleFullscreen: vi.fn().mockResolvedValue(undefined),
      saveRotation: vi.fn().mockResolvedValue(undefined),
      revealCurrentImage: vi.fn().mockResolvedValue(undefined),
      openCurrentImageInEditor: vi.fn().mockResolvedValue(undefined),
      copyCurrentImage: vi.fn().mockResolvedValue(undefined),
      copyCurrentImagePath: vi.fn().mockResolvedValue(undefined),
      deleteCurrentImage: vi.fn().mockResolvedValue(undefined),
      toggleProjector,
      enterCropMode: vi.fn(),
      startSlideshow: vi.fn(),
      toggleCompareMode: vi.fn(),
      toggleMarkedCurrent: vi.fn(),
      togglePerformanceTelemetry: vi.fn(),
      resetPerformanceTelemetry: vi.fn(),
    });

    const projectorCommand = commands.find((command) => command.id === 'toggle-projector');

    expect(projectorCommand?.isEnabled(useViewerStore.getState())).toBe(true);
    await projectorCommand?.run();
    expect(toggleProjector).toHaveBeenCalledTimes(1);
  });

  it('assigns a category and icon to every viewer command', () => {
    const commands = createViewerCommands({
      openFilePicker: vi.fn(),
      openFolderPicker: vi.fn(),
      goNext: vi.fn(),
      goPrev: vi.fn(),
      goFirst: vi.fn(),
      goLast: vi.fn(),
      toggleFullscreen: vi.fn().mockResolvedValue(undefined),
      saveRotation: vi.fn().mockResolvedValue(undefined),
      revealCurrentImage: vi.fn().mockResolvedValue(undefined),
      openCurrentImageInEditor: vi.fn().mockResolvedValue(undefined),
      copyCurrentImage: vi.fn().mockResolvedValue(undefined),
      copyCurrentImagePath: vi.fn().mockResolvedValue(undefined),
      deleteCurrentImage: vi.fn().mockResolvedValue(undefined),
      undoLastDelete: vi.fn().mockResolvedValue(undefined),
      toggleProjector: vi.fn().mockResolvedValue(undefined),
      enterCropMode: vi.fn(),
      startSlideshow: vi.fn(),
      toggleCompareMode: vi.fn(),
      toggleMarkedCurrent: vi.fn(),
      toggleBurstAnalysis: vi.fn(),
      jumpToSharpestInBurst: vi.fn(),
      markNonSharpestInBurst: vi.fn(),
      toggleHistogram: vi.fn(),
      toggleFocusPeaking: vi.fn(),
      toggleClippingOverlay: vi.fn(),
      toggleLoupe: vi.fn(),
      toggleLookPreview: vi.fn(),
      smartFocusZoom: vi.fn(),
      togglePerformanceTelemetry: vi.fn(),
      resetPerformanceTelemetry: vi.fn(),
    });

    expect(commands.length).toBeGreaterThan(20);
    for (const command of commands) {
      expect(command.category, `command ${command.id} should have a category`).toBeTruthy();
      expect(command.icon, `command ${command.id} should have an icon`).toBeTruthy();
    }
  });

  it('registers open-folder-in-file-manager and includes lightcommander keywords on reveal commands', async () => {
    const revealCurrentFolder = vi.fn().mockResolvedValue(undefined);
    const commands = createViewerCommands({
      openFilePicker: vi.fn(),
      openFolderPicker: vi.fn(),
      goNext: vi.fn(),
      goPrev: vi.fn(),
      goFirst: vi.fn(),
      goLast: vi.fn(),
      toggleFullscreen: vi.fn().mockResolvedValue(undefined),
      saveRotation: vi.fn().mockResolvedValue(undefined),
      revealCurrentImage: vi.fn().mockResolvedValue(undefined),
      revealCurrentFolder,
      openCurrentImageInEditor: vi.fn().mockResolvedValue(undefined),
      copyCurrentImage: vi.fn().mockResolvedValue(undefined),
      copyCurrentImagePath: vi.fn().mockResolvedValue(undefined),
      deleteCurrentImage: vi.fn().mockResolvedValue(undefined),
      toggleProjector: vi.fn().mockResolvedValue(undefined),
      enterCropMode: vi.fn(),
      startSlideshow: vi.fn(),
      toggleCompareMode: vi.fn(),
      toggleMarkedCurrent: vi.fn(),
      togglePerformanceTelemetry: vi.fn(),
      resetPerformanceTelemetry: vi.fn(),
    });

    const revealImageCommand = commands.find((command) => command.id === 'reveal-in-folder');
    const openFolderCommand = commands.find(
      (command) => command.id === 'open-folder-in-file-manager'
    );

    expect(revealImageCommand?.keywords).toContain('lightcommander');
    expect(openFolderCommand?.label).toBe('Open Current Folder in File Manager');
    expect(openFolderCommand?.keywords).toContain('lightcommander');
    expect(openFolderCommand?.isEnabled(useViewerStore.getState())).toBe(false);

    useViewerStore.setState({ folderPath: 'C:/Images' });
    expect(openFolderCommand?.isEnabled(useViewerStore.getState())).toBe(true);

    await openFolderCommand?.run();
    expect(revealCurrentFolder).toHaveBeenCalledTimes(1);
  });
});
