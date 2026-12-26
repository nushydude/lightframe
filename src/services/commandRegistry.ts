import type { ToolbarIconName } from '../components/ToolbarIcon';
import { useViewerStore } from '../state/viewerStore';
import { useSettingsStore } from '../state/settingsStore';
import { canSaveRotationForPath } from './viewerActions';
import { CURATION_FILTER_OPTIONS } from './curationFilter';

type ViewerState = ReturnType<typeof useViewerStore.getState>;

export type CommandCategory =
  'File' | 'Navigation' | 'View' | 'Edit' | 'Curation' | 'Inspect' | 'Slideshow' | 'App';

export const COMMAND_CATEGORY_ORDER: readonly CommandCategory[] = [
  'File',
  'Navigation',
  'View',
  'Edit',
  'Curation',
  'Inspect',
  'Slideshow',
  'App',
] as const;

export interface ViewerCommand {
  id: string;
  label: string;
  category?: CommandCategory;
  icon?: ToolbarIconName;
  keywords?: string[];
  shortcut?: string;
  isEnabled: (state: ViewerState) => boolean;
  run: () => void | Promise<void>;
}

interface CreateViewerCommandsOptions {
  openFilePicker: () => void;
  openFolderPicker: () => void;
  goNext: () => void;
  goPrev: () => void;
  goFirst: () => void;
  goLast: () => void;
  toggleFullscreen: () => Promise<void>;
  saveRotation: () => Promise<void>;
  revealCurrentImage: () => Promise<void>;
  revealCurrentFolder?: () => Promise<void>;
  openCurrentImageInEditor: () => Promise<void>;
  copyCurrentImage: () => Promise<void>;
  copyCurrentImagePath: () => Promise<void>;
  deleteCurrentImage: () => Promise<void>;
  undoLastDelete?: () => Promise<unknown>;
  toggleProjector: () => Promise<void>;
  enterCropMode: () => void;
  startSlideshow: () => void;
  toggleCompareMode: () => void;
  toggleMarkedCurrent: () => void;
  toggleBurstAnalysis?: () => void;
  jumpToSharpestInBurst?: () => void;
  markNonSharpestInBurst?: () => void;
  toggleHistogram?: () => void;
  toggleFocusPeaking?: () => void;
  toggleClippingOverlay?: () => void;
  toggleLoupe?: () => void;
  toggleLookPreview?: () => void;
  smartFocusZoom?: () => void;
  togglePerformanceTelemetry: () => void;
  resetPerformanceTelemetry: () => void;
}

export function createViewerCommands(options: CreateViewerCommandsOptions): ViewerCommand[] {
  return [
    {
      id: 'open-file',
      label: 'Open File',
      category: 'File',
      icon: 'file',
      keywords: ['file', 'open'],
      shortcut: 'Ctrl+O',
      isEnabled: () => true,
      run: () => options.openFilePicker(),
    },
    {
      id: 'open-folder',
      label: 'Open Folder',
      category: 'File',
      icon: 'folder',
      keywords: ['folder', 'directory', 'open'],
      isEnabled: () => true,
      run: () => options.openFolderPicker(),
    },
    {
      id: 'next-image',
      label: 'Next Image',
      category: 'Navigation',
      icon: 'next',
      keywords: ['next', 'forward'],
      shortcut: 'Right',
      isEnabled: (state) => Boolean(state.currentImagePath),
      run: () => options.goNext(),
    },
    {
      id: 'previous-image',
      label: 'Previous Image',
      category: 'Navigation',
      icon: 'previous',
      keywords: ['previous', 'back'],
      shortcut: 'Left',
      isEnabled: (state) => Boolean(state.currentImagePath),
      run: () => options.goPrev(),
    },
    {
      id: 'first-image',
      label: 'First Image',
      category: 'Navigation',
      icon: 'first',
      keywords: ['first', 'home'],
      shortcut: 'Home',
      isEnabled: (state) => state.images.length > 0,
      run: () => options.goFirst(),
    },
    {
      id: 'last-image',
      label: 'Last Image',
      category: 'Navigation',
      icon: 'last',
      keywords: ['last', 'end'],
      shortcut: 'End',
      isEnabled: (state) => state.images.length > 0,
      run: () => options.goLast(),
    },
    {
      id: 'toggle-fullscreen',
      label: 'Toggle Fullscreen',
      category: 'View',
      icon: 'fit',
      keywords: ['fullscreen', 'window'],
      shortcut: 'F11',
      isEnabled: (state) => Boolean(state.currentImagePath),
      run: () => options.toggleFullscreen(),
    },
    {
      id: 'fit-to-screen',
      label: 'Fit to Screen',
      category: 'View',
      icon: 'fit',
      keywords: ['fit', 'zoom'],
      shortcut: '0',
      isEnabled: (state) => Boolean(state.currentImagePath),
      run: () => useViewerStore.getState().setZoomMode('fit'),
    },
    {
      id: 'actual-size',
      label: 'Actual Size',
      category: 'View',
      icon: 'zoomIn',
      keywords: ['actual', '100%', 'zoom'],
      shortcut: '1',
      isEnabled: (state) => Boolean(state.currentImagePath),
      run: () => useViewerStore.getState().setZoomMode('actual'),
    },
    {
      id: 'zoom-in',
      label: 'Zoom In',
      category: 'View',
      icon: 'zoomIn',
      keywords: ['zoom', 'plus'],
      shortcut: '+',
      isEnabled: (state) => Boolean(state.currentImagePath),
      run: () => useViewerStore.getState().zoomIn(),
    },
    {
      id: 'zoom-out',
      label: 'Zoom Out',
      category: 'View',
      icon: 'zoomOut',
      keywords: ['zoom', 'minus'],
      shortcut: '-',
      isEnabled: (state) => Boolean(state.currentImagePath),
      run: () => useViewerStore.getState().zoomOut(),
    },
    {
      id: 'rotate-left',
      label: 'Rotate Left',
      category: 'Edit',
      icon: 'rotateCcw',
      keywords: ['rotate', 'counterclockwise', 'left'],
      shortcut: 'L',
      isEnabled: (state) => Boolean(state.currentImagePath),
      run: () => useViewerStore.getState().rotateCounterClockwise(),
    },
    {
      id: 'rotate-right',
      label: 'Rotate Right',
      category: 'Edit',
      icon: 'rotateCw',
      keywords: ['rotate', 'clockwise', 'right'],
      shortcut: 'R',
      isEnabled: (state) => Boolean(state.currentImagePath),
      run: () => useViewerStore.getState().rotateClockwise(),
    },
    {
      id: 'save-rotation',
      label: 'Save Rotation',
      category: 'Edit',
      icon: 'edit',
      keywords: ['rotate', 'save'],
      isEnabled: (state) => state.rotation !== 0 && canSaveRotationForPath(state.currentImagePath),
      run: () => options.saveRotation(),
    },
    {
      id: 'toggle-grid',
      label: 'Toggle Grid',
      category: 'View',
      icon: 'folder',
      keywords: ['grid', 'contact sheet'],
      shortcut: 'G',
      isEnabled: (state) => Boolean(state.currentImagePath),
      run: () => {
        const state = useViewerStore.getState();
        state.setViewMode(state.viewMode === 'viewer' ? 'grid' : 'viewer');
      },
    },
    ...CURATION_FILTER_OPTIONS.map((filter) => ({
      id: `curation-filter-${filter.value}`,
      label: filter.value === 'all' ? 'Show All Images' : `Show ${filter.label}`,
      category: 'Curation' as const,
      icon: 'filter' as const,
      keywords: ['filter', 'curation', 'review', filter.label.toLowerCase()],
      isEnabled: (state: ViewerState) => state.allImages.length > 0 || state.images.length > 0,
      run: () => useViewerStore.getState().setCurationFilter(filter.value),
    })),
    {
      id: 'toggle-compare',
      label: 'Toggle Compare View',
      category: 'View',
      icon: 'reveal',
      keywords: ['compare', 'side-by-side', 'review'],
      isEnabled: (state) => state.images.length > 1 && Boolean(state.currentImagePath),
      run: () => options.toggleCompareMode(),
    },
    {
      id: 'toggle-settings',
      label: 'Toggle Settings',
      category: 'App',
      icon: 'settings',
      keywords: ['settings', 'preferences'],
      shortcut: 'Ctrl+,',
      isEnabled: () => true,
      run: () => {
        const state = useViewerStore.getState();
        state.setShowSettings(!state.showSettings);
      },
    },
    {
      id: 'reveal-in-folder',
      label: 'Reveal in Folder',
      category: 'File',
      icon: 'reveal',
      keywords: ['reveal', 'explorer', 'finder', 'lightcommander'],
      shortcut: 'Ctrl+Shift+O',
      isEnabled: (state) => Boolean(state.currentImagePath),
      run: () => options.revealCurrentImage(),
    },
    {
      id: 'open-folder-in-file-manager',
      label: 'Open Current Folder in File Manager',
      category: 'File',
      icon: 'folder',
      keywords: ['folder', 'open', 'reveal', 'explorer', 'finder', 'lightcommander'],
      isEnabled: (state) => Boolean(state.folderPath),
      run: () => options.revealCurrentFolder?.(),
    },
    {
      id: 'open-in-editor',
      label: 'Open in External Editor',
      category: 'File',
      icon: 'edit',
      keywords: ['edit', 'external', 'editor', 'paint', 'retouch'],
      shortcut: 'Ctrl+E',
      isEnabled: (state) => Boolean(state.currentImagePath),
      run: () => options.openCurrentImageInEditor(),
    },
    {
      id: 'copy-to-clipboard',
      label: 'Copy to Clipboard',
      category: 'File',
      icon: 'copy',
      keywords: ['copy', 'clipboard'],
      isEnabled: (state) => Boolean(state.currentImagePath),
      run: () => options.copyCurrentImage(),
    },
    {
      id: 'copy-image-path',
      label: 'Copy Image Path',
      category: 'File',
      icon: 'copy',
      keywords: ['copy', 'path', 'clipboard', 'file'],
      shortcut: 'Ctrl+Shift+C',
      isEnabled: (state) => Boolean(state.currentImagePath),
      run: () => options.copyCurrentImagePath(),
    },
    {
      id: 'delete-image',
      label: 'Delete Image',
      category: 'File',
      icon: 'delete',
      keywords: ['delete', 'trash', 'recycle'],
      shortcut: 'Delete',
      isEnabled: (state) => Boolean(state.currentImagePath),
      run: () => options.deleteCurrentImage(),
    },
    ...(options.undoLastDelete
      ? [
          {
            id: 'undo-last-delete',
            label: 'Undo Last Delete',
            category: 'File' as const,
            icon: 'refresh' as const,
            keywords: ['undo', 'restore', 'trash', 'recycle', 'delete'],
            shortcut: 'Ctrl+Z',
            isEnabled: (state: ViewerState) => Boolean(state.sessionId),
            run: () => void options.undoLastDelete?.(),
          },
        ]
      : []),
    {
      id: 'toggle-projector',
      label: 'Toggle Projector Mode',
      category: 'View',
      icon: 'projector',
      keywords: ['projector', 'secondary', 'display', 'presentation'],
      isEnabled: (state) => Boolean(state.currentImagePath),
      run: () => options.toggleProjector(),
    },
    {
      id: 'crop-image',
      label: 'Crop Image',
      category: 'Edit',
      icon: 'edit',
      keywords: ['crop', 'edit', 'trim'],
      isEnabled: (state) =>
        Boolean(state.currentImagePath) && state.rotation === 0 && state.viewMode !== 'compare',
      run: () => options.enterCropMode(),
    },
    {
      id: 'start-slideshow',
      label: 'Start Slideshow',
      category: 'Slideshow',
      icon: 'slideshow',
      keywords: ['slideshow', 'presentation', 'play'],
      shortcut: 'F5',
      isEnabled: (state) => Boolean(state.currentImagePath) && !state.isSlideshowActive,
      run: () => options.startSlideshow(),
    },
    {
      id: 'toggle-slideshow-shuffle',
      label: 'Toggle Slideshow Shuffle',
      category: 'Slideshow',
      icon: 'shuffle',
      keywords: ['slideshow', 'shuffle', 'random'],
      isEnabled: (state) => state.images.length > 1,
      run: async () => {
        const settings = useSettingsStore.getState();
        await settings.updateSettings({ shuffleSlideshow: !settings.settings.shuffleSlideshow });
      },
    },
    {
      id: 'toggle-slideshow-repeat',
      label: 'Toggle Slideshow Repeat',
      category: 'Slideshow',
      icon: 'refresh',
      keywords: ['slideshow', 'repeat', 'loop'],
      isEnabled: (state) => state.images.length > 1,
      run: async () => {
        const settings = useSettingsStore.getState();
        await settings.updateSettings({ loopSlideshow: !settings.settings.loopSlideshow });
      },
    },
    {
      id: 'toggle-slideshow-direction',
      label: 'Toggle Slideshow Direction',
      category: 'Slideshow',
      icon: 'slideshowForward',
      keywords: ['slideshow', 'direction', 'forward', 'reverse'],
      isEnabled: (state) => state.images.length > 1,
      run: async () => {
        const settings = useSettingsStore.getState();
        await settings.updateSettings({
          slideshowDirection:
            settings.settings.slideshowDirection === 'forward' ? 'reverse' : 'forward',
        });
      },
    },
    {
      id: 'toggle-mark-current',
      label: 'Mark Current Image',
      category: 'Curation',
      icon: 'pin',
      keywords: ['mark', 'select', 'bulk', 'batch'],
      shortcut: 'M',
      isEnabled: (state) => Boolean(state.currentImagePath),
      run: () => options.toggleMarkedCurrent(),
    },
    ...(options.toggleBurstAnalysis
      ? [
          {
            id: 'toggle-burst-analysis',
            label: 'Toggle Burst & Sharpness Analysis',
            category: 'Curation' as const,
            icon: 'favorites' as const,
            keywords: ['burst', 'sharpness', 'cull', 'dhash', 'focus', 'group'],
            isEnabled: (state: ViewerState) => state.images.length > 1,
            run: () => options.toggleBurstAnalysis?.(),
          },
        ]
      : []),
    ...(options.jumpToSharpestInBurst
      ? [
          {
            id: 'jump-to-sharpest-in-burst',
            label: 'Jump to Sharpest in Burst',
            category: 'Curation' as const,
            icon: 'favorite' as const,
            keywords: ['burst', 'sharpest', 'focus', 'jump', 'best'],
            isEnabled: (state: ViewerState) =>
              Boolean(state.currentImagePath) && state.images.length > 1,
            run: () => options.jumpToSharpestInBurst?.(),
          },
        ]
      : []),
    ...(options.markNonSharpestInBurst
      ? [
          {
            id: 'mark-non-sharpest-in-burst',
            label: 'Mark Non-Sharpest in Current Burst',
            category: 'Curation' as const,
            icon: 'pin' as const,
            keywords: ['burst', 'cull', 'mark', 'blurry', 'sharpest'],
            isEnabled: (state: ViewerState) =>
              Boolean(state.currentImagePath) && state.images.length > 1,
            run: () => options.markNonSharpestInBurst?.(),
          },
        ]
      : []),
    ...(options.toggleHistogram
      ? [
          {
            id: 'toggle-live-histogram',
            label: 'Toggle Live Histogram',
            category: 'Inspect' as const,
            icon: 'info' as const,
            keywords: ['histogram', 'rgb', 'luminance', 'exposure', 'analysis'],
            isEnabled: (state: ViewerState) => Boolean(state.currentImagePath),
            run: () => options.toggleHistogram?.(),
          },
        ]
      : []),
    ...(options.toggleFocusPeaking
      ? [
          {
            id: 'toggle-focus-peaking',
            label: 'Toggle Focus Peaking Overlay',
            category: 'Inspect' as const,
            icon: 'reveal' as const,
            keywords: ['focus', 'peaking', 'sharpness', 'edges', 'analysis'],
            isEnabled: (state: ViewerState) => Boolean(state.currentImagePath),
            run: () => options.toggleFocusPeaking?.(),
          },
        ]
      : []),
    ...(options.toggleClippingOverlay
      ? [
          {
            id: 'toggle-clipping-overlay',
            label: 'Toggle Highlight/Shadow Clipping',
            category: 'Inspect' as const,
            icon: 'info' as const,
            keywords: ['clipping', 'highlights', 'shadows', 'zebra', 'exposure'],
            isEnabled: (state: ViewerState) => Boolean(state.currentImagePath),
            run: () => options.toggleClippingOverlay?.(),
          },
        ]
      : []),
    ...(options.toggleLoupe
      ? [
          {
            id: 'toggle-precision-loupe',
            label: 'Toggle 1:1 Precision Loupe',
            category: 'Inspect' as const,
            icon: 'zoomIn' as const,
            keywords: ['loupe', 'magnifier', 'zoom', 'inspect', '1:1'],
            isEnabled: (state: ViewerState) => Boolean(state.currentImagePath),
            run: () => options.toggleLoupe?.(),
          },
        ]
      : []),
    ...(options.toggleLookPreview
      ? [
          {
            id: 'toggle-look-preview',
            label: 'Toggle Real-Time Look Preview',
            category: 'Inspect' as const,
            icon: 'reveal' as const,
            keywords: ['look', 'preview', 'exposure', 'contrast', 'saturation', 'temperature'],
            isEnabled: (state: ViewerState) => Boolean(state.currentImagePath),
            run: () => options.toggleLookPreview?.(),
          },
        ]
      : []),
    ...(options.smartFocusZoom
      ? [
          {
            id: 'smart-focus-zoom',
            label: 'Smart Focus Zoom (1:1)',
            category: 'Inspect' as const,
            icon: 'zoomIn' as const,
            keywords: ['smart', 'focus', 'auto', 'zoom', 'sharpest', '1:1'],
            isEnabled: (state: ViewerState) => Boolean(state.currentImagePath),
            run: () => options.smartFocusZoom?.(),
          },
        ]
      : []),
    {
      id: 'toggle-performance-telemetry',
      label: 'Toggle Performance Telemetry',
      category: 'App',
      icon: 'info',
      keywords: ['performance', 'telemetry', 'overlay', 'profiling'],
      shortcut: 'Ctrl+Shift+F12',
      isEnabled: () => true,
      run: () => options.togglePerformanceTelemetry(),
    },
    {
      id: 'reset-performance-telemetry',
      label: 'Reset Performance Telemetry',
      category: 'App',
      icon: 'refresh',
      keywords: ['performance', 'telemetry', 'reset', 'overlay'],
      isEnabled: () => true,
      run: () => options.resetPerformanceTelemetry(),
    },
  ];
}
