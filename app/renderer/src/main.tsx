import React from 'react';
import ReactDOM from 'react-dom/client';
import { QueryClientProvider } from '@tanstack/react-query';
import './globals.css';
import { App } from './App';
import { isMac, isWindows } from './lib/utils';
import { applyInitialTheme } from './hooks/useTheme';
import { queryClient } from './lib/queryClient';
import { TooltipProvider } from './components/ui/tooltip';

// Platform hook for CSS. macOS gets the 82px traffic-light inset on the sidebar
// top band; Windows/Linux have no traffic lights, so they align to the edge.
document.documentElement.classList.toggle('is-mac', isMac);
// Windows draws its caption buttons over the top-right corner of the window
// (main.js titleBarOverlay); globals.css keeps toolbar content clear of them.
document.documentElement.classList.toggle('has-title-bar-overlay', isWindows);
// Theme before the first render, so the window is shown in its colours.
applyInitialTheme();

class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  { error: Error | null }
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    if (this.state.error) {
      return (
        <div style={{ padding: 32, fontFamily: 'monospace', whiteSpace: 'pre-wrap', color: 'red' }}>
          <strong>{t('app.rendererCrashed')}</strong>{'\n\n'}
          {this.state.error.stack ?? this.state.error.message}
        </div>
      );
    }
    return this.props.children;
  }
}

import { NotificationToast } from './components/NotificationToast';
import { t } from '@/i18n';

const isNotification = window.location.hash === '#/notification';

if (isNotification) {
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <NotificationToast />
    </React.StrictMode>
  );
} else {
  ReactDOM.createRoot(document.getElementById('root')!).render(
    <React.StrictMode>
      <ErrorBoundary>
        <QueryClientProvider client={queryClient}>
          <TooltipProvider delayDuration={50}>
            <App />
          </TooltipProvider>
        </QueryClientProvider>
      </ErrorBoundary>
    </React.StrictMode>
  );
}
