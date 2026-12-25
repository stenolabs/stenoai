import * as React from 'react';
import { isWindows } from '@/lib/utils';

export type Theme = 'light' | 'dark' | 'system';
type Resolved = 'light' | 'dark';

const STORAGE_KEY = 'steno-theme';

function systemPrefersDark(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.matchMedia('(prefers-color-scheme: dark)').matches
  );
}

function readStoredTheme(): Theme {
  if (typeof window === 'undefined') return 'system';
  const value = window.localStorage.getItem(STORAGE_KEY);
  return value === 'light' || value === 'dark' || value === 'system'
    ? value
    : 'system';
}

function resolve(theme: Theme): Resolved {
  return theme === 'system' ? (systemPrefersDark() ? 'dark' : 'light') : theme;
}

function applyResolved(resolved: Resolved) {
  if (typeof document === 'undefined') return;
  document.documentElement.classList.toggle('dark', resolved === 'dark');
  // The design-v2 token layer keys off [data-theme="dark"] in addition to
  // .dark, so mirror the class onto the attribute for both designs.
  document.documentElement.setAttribute('data-theme', resolved);
  // Windows caption buttons are native and outside the DOM: recolour them.
  if (isWindows) window.stenoai?.window?.setTitleBarTheme?.(resolved);
}

// One theme state per window, shared by every useTheme() caller, with a
// single system-theme listener. Per-component state used to let a component
// that still believed in "system" repaint the app (and the Windows caption
// buttons) after another one had switched to a fixed theme.
let state: { theme: Theme; resolved: Resolved } | null = null;
const listeners = new Set<() => void>();
let systemListener: (() => void) | null = null;

function current() {
  if (!state) {
    const theme = readStoredTheme();
    state = { theme, resolved: resolve(theme) };
  }
  return state;
}

function publish(theme: Theme) {
  state = { theme, resolved: resolve(theme) };
  applyResolved(state.resolved);
  for (const listener of listeners) listener();
}

function ensureSystemListener() {
  if (systemListener || typeof window === 'undefined') return;
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  systemListener = () => {
    if (current().theme === 'system') publish('system');
  };
  mq.addEventListener('change', systemListener);
}

/**
 * Apply the stored theme before the first render, so the page and the
 * Windows caption buttons have their colours before the window is shown.
 */
export function applyInitialTheme() {
  applyResolved(current().resolved);
  ensureSystemListener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  ensureSystemListener();
  return () => {
    listeners.delete(listener);
  };
}

export function useTheme() {
  const snapshot = React.useSyncExternalStore(subscribe, current, current);

  const setTheme = React.useCallback((next: Theme) => {
    publish(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // Not saved (e.g. storage full): the theme still applies until restart.
    }
  }, []);

  return { theme: snapshot.theme, setTheme, resolved: snapshot.resolved };
}
