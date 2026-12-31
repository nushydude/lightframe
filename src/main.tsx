import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import { installGlobalErrorHandlers } from './services/clientLogger';
import { markPerformanceTelemetryAppStart } from './services/performanceTelemetry';
import './index.css';

installGlobalErrorHandlers();
markPerformanceTelemetryAppStart();

ReactDOM.createRoot(document.getElementById('root') as HTMLElement).render(
  <React.StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </React.StrictMode>
);
