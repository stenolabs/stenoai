import { describe, test, expect, beforeEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';

/**
 * One theme state per window: a change made through one useTheme() caller
 * reaches every other caller, and a system theme change only repaints while
 * the chosen theme is "system".
 */

let systemDark = false;
const mqListeners = new Set<() => void>();

beforeEach(() => {
  vi.resetModules();
  systemDark = false;
  mqListeners.clear();
  window.localStorage.clear();
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({
      get matches() {
        return systemDark;
      },
      addEventListener: (_: string, fn: () => void) => mqListeners.add(fn),
      removeEventListener: (_: string, fn: () => void) => mqListeners.delete(fn),
    }),
  });
});

function flipSystem(dark: boolean) {
  systemDark = dark;
  for (const fn of mqListeners) fn();
}

describe('useTheme', () => {
  test('a theme chosen through one caller reaches the others', async () => {
    const { useTheme } = await import('./useTheme');
    const a = renderHook(() => useTheme());
    const b = renderHook(() => useTheme());

    act(() => a.result.current.setTheme('dark'));

    expect(b.result.current.theme).toBe('dark');
    expect(b.result.current.resolved).toBe('dark');
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
  });

  test('a system change repaints only while the theme is "system"', async () => {
    const { useTheme } = await import('./useTheme');
    const a = renderHook(() => useTheme());
    renderHook(() => useTheme());

    act(() => flipSystem(true));
    expect(a.result.current.resolved).toBe('dark');

    act(() => a.result.current.setTheme('light'));
    act(() => flipSystem(false));
    act(() => flipSystem(true));
    expect(a.result.current.resolved).toBe('light');
    expect(document.documentElement.getAttribute('data-theme')).toBe('light');
    expect(mqListeners.size).toBe(1);
  });

  test('a theme that cannot be saved still applies', async () => {
    const { useTheme } = await import('./useTheme');
    const a = renderHook(() => useTheme());
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new DOMException('full', 'QuotaExceededError');
    });
    try {
      act(() => a.result.current.setTheme('dark'));
      expect(setItem).toHaveBeenCalled();
    } finally {
      setItem.mockRestore();
    }
    expect(a.result.current.theme).toBe('dark');
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
  });
});
