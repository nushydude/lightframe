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

  it('skips mounting UpdateNotification and AiJobBar in the secondary projector window', () => {
    render(<AppOverlays {...baseProps} isSecondary={true} />);
    expect(screen.queryByTestId('update-notification')).not.toBeInTheDocument();
    expect(screen.queryByTestId('ai-job-bar')).not.toBeInTheDocument();
  });
});
