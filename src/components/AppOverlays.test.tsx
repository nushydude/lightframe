import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { AppOverlays } from './AppOverlays';

vi.mock('./AiJobBar', () => ({
  AiJobBar: () => <div data-testid="ai-job-bar" />,
}));

vi.mock('./UpdateNotification', () => ({
  UpdateNotification: () => <div data-testid="update-notification" />,
}));

vi.mock('./ToastViewport', () => ({
  ToastViewport: () => null,
}));

vi.mock('./SettingsPanel', () => ({
  SettingsPanel: () => <div data-testid="settings-panel" />,
}));

vi.mock('./CommandPalette', () => ({
  CommandPalette: () => <div data-testid="command-palette" />,
}));

vi.mock('./PerformanceTelemetryOverlay', () => ({
  PerformanceTelemetryOverlay: () => <div data-testid="telemetry-overlay" />,
}));

vi.mock('./CurationPersistenceAlert', () => ({
  CurationPersistenceAlert: () => <div data-testid="curation-alert" />,
}));

const baseProps = {
  showSettings: false,
  showCommandPalette: false,
  commandPaletteCommands: [],
  onCloseCommandPalette: vi.fn(),
  showPerformanceTelemetry: false,
  onResetPerformanceTelemetry: vi.fn(),
  curationError: null,
  curationErrorDismissed: false,
  onRetryCuration: vi.fn(),
  onDismissCurationError: vi.fn(),
  errorMessage: null,
  onTryNext: vi.fn(),
  onOpenFile: vi.fn(),
  onClearError: vi.fn(),
  isDragOver: false,
};

describe('AppOverlays', () => {
  it('mounts UpdateNotification and AiJobBar in the primary window', () => {
    render(<AppOverlays {...baseProps} isSecondary={false} />);
    expect(screen.getByTestId('update-notification')).toBeInTheDocument();
    expect(screen.getByTestId('ai-job-bar')).toBeInTheDocument();
  });

  it('skips mounting UpdateNotification, AiJobBar, AppPanels, CurationPersistenceAlert, and drop-overlay in the secondary projector window', () => {
    render(
      <AppOverlays
        {...baseProps}
        showSettings={true}
        showCommandPalette={true}
        showPerformanceTelemetry={true}
        curationError="Failed to save curation"
        isDragOver={true}
        isSecondary={true}
      />
    );
    expect(screen.queryByTestId('update-notification')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ai-job-bar')).not.toBeInTheDocument();
    expect(screen.queryByTestId('settings-panel')).not.toBeInTheDocument();
    expect(screen.queryByTestId('command-palette')).not.toBeInTheDocument();
    expect(screen.queryByTestId('telemetry-overlay')).not.toBeInTheDocument();
    expect(screen.queryByTestId('curation-alert')).not.toBeInTheDocument();
    expect(document.querySelector('.drop-overlay')).not.toBeInTheDocument();
  });
});
