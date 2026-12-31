import { getCurrentWindow } from '@tauri-apps/api/window';
import type { ErrorInfo, ReactNode } from 'react';
import { Component } from 'react';
import { getClientLogEntries, logClientError, sanitizeLogText } from '../services/clientLogger';
import {
  buildCrashReportText,
  collectDiagnosticsStoresState,
  copyDiagnosticsText,
} from '../services/diagnosticsSnapshot';
import { getPerformanceTelemetrySnapshot } from '../services/performanceTelemetry';
import { getDiagnosticsLogs } from '../services/tauriCommands';

interface Props {
  children?: ReactNode;
}

interface State {
  hasError: boolean;
  error?: Error;
  componentStack?: string;
  copyStatus: string | null;
  isCopying: boolean;
}

function getWindowLabelSafely(): string {
  try {
    return getCurrentWindow().label || 'main';
  } catch {
    return 'unknown';
  }
}

export class ErrorBoundary extends Component<Props, State> {
  public state: State = {
    hasError: false,
    copyStatus: null,
    isCopying: false,
  };

  public static getDerivedStateFromError(error: Error): Partial<State> {
    return { hasError: true, error };
  }

  public componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    console.error('Uncaught error:', error, errorInfo);
    logClientError('ErrorBoundary', error, errorInfo.componentStack);
    this.setState({ componentStack: errorInfo.componentStack ?? undefined });
  }

  private handleCopyCrashReport = async () => {
    this.setState({ isCopying: true, copyStatus: null });
    try {
      const backendLogs = await getDiagnosticsLogs(50).catch(() => null);
      const report = buildCrashReportText({
        error: this.state.error,
        componentStack: this.state.componentStack,
        clientLogs: getClientLogEntries(),
        backendLogs,
        telemetry: getPerformanceTelemetrySnapshot(),
        stores: collectDiagnosticsStoresState(),
        windowLabel: getWindowLabelSafely(),
      });
      await copyDiagnosticsText(report);
      this.setState({ copyStatus: 'Crash report copied' });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.setState({ copyStatus: `Could not copy crash report: ${sanitizeLogText(message)}` });
    } finally {
      this.setState({ isCopying: false });
    }
  };

  public render() {
    if (this.state.hasError) {
      const displayMessage = this.state.error?.message
        ? sanitizeLogText(this.state.error.message)
        : 'Unknown error';

      return (
        <div
          style={{
            height: '100vh',
            display: 'flex',
            flexDirection: 'column',
            alignItems: 'center',
            justifyContent: 'center',
            color: 'white',
            background: '#121212',
            padding: '2rem',
            fontFamily: 'sans-serif',
          }}
        >
          <h1 style={{ color: '#ff5555' }}>Something went wrong.</h1>
          <p>We&apos;re sorry, but the application crashed.</p>
          <pre
            style={{
              background: 'rgba(255,255,255,0.1)',
              padding: '1rem',
              borderRadius: '4px',
              maxWidth: '80%',
              overflow: 'auto',
              marginTop: '1rem',
            }}
          >
            {displayMessage}
          </pre>
          <div style={{ display: 'flex', gap: '0.75rem', marginTop: '2rem' }}>
            <button
              type="button"
              onClick={() => void this.handleCopyCrashReport()}
              disabled={this.state.isCopying}
              style={{
                padding: '0.8rem 1.5rem',
                background: '#2a2a2a',
                color: 'white',
                border: '1px solid #555',
                borderRadius: '4px',
                cursor: 'pointer',
              }}
            >
              Copy Crash Report
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              style={{
                padding: '0.8rem 1.5rem',
                background: '#333',
                color: 'white',
                border: '1px solid #555',
                borderRadius: '4px',
                cursor: 'pointer',
              }}
            >
              Reload Application
            </button>
          </div>
          {this.state.copyStatus && (
            <p role="status" style={{ marginTop: '1rem', color: '#cccccc', fontSize: '0.9rem' }}>
              {this.state.copyStatus}
            </p>
          )}
        </div>
      );
    }

    return this.props.children;
  }
}
