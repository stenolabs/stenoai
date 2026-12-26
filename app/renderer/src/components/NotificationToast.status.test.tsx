import { describe, it, expect, vi } from 'vitest';
import { render, screen, act } from '@testing-library/react';

/**
 * Each toast is a fresh window. A live region that mounts with its text is
 * often not announced, so the status region has to exist, empty, before the
 * notification arrives and then receive its text.
 */

const h = vi.hoisted(() => ({
  listener: null as ((data: Record<string, unknown>) => void) | null,
}));

vi.mock('@/lib/ipc', () => ({
  ipc: () => ({
    on: {
      showNotification: (cb: (data: Record<string, unknown>) => void) => {
        h.listener = cb;
        return () => {
          h.listener = null;
        };
      },
    },
    analytics: { track: vi.fn() },
    notification: { close: vi.fn(), bodyClicked: vi.fn(), actionClicked: vi.fn() },
    window: { focus: vi.fn() },
  }),
}));
vi.mock('@/hooks/useTheme', () => ({ useTheme: () => undefined }));

import { NotificationToast } from './NotificationToast';

describe('NotificationToast status region', () => {
  it('is mounted empty before the notification and then announces it', () => {
    render(<NotificationToast />);
    const region = screen.getByRole('status');
    expect(region.textContent).toBe('');
    act(() => h.listener?.({ id: 'n_1', title: 'Note ready', detail: 'Team sync', body: 'Open it' }));
    expect(screen.getByRole('status')).toBe(region);
    expect(region.textContent).toContain('Note ready · Team sync');
    expect(region.textContent).toContain('Open it');
    // Shown once: a second copy for screen readers would duplicate the text.
    expect(screen.getAllByText(/Note ready/)).toHaveLength(1);
  });

  it('names Steno once: the fallback status icon is decorative', () => {
    render(<NotificationToast />);
    act(() => h.listener?.({ id: 'n_2', title: 'Note ready' }));
    expect(document.querySelectorAll('[role="img"]:not([aria-hidden="true"] *)')).toHaveLength(1);
  });

  it('keeps the buttons out of the status region', () => {
    render(<NotificationToast />);
    const region = screen.getByRole('status');
    act(() =>
      h.listener?.({
        id: 'n_3',
        title: 'Recording paused',
        actions: [{ id: 'resume', text: 'Resume' }],
      })
    );
    expect(screen.getByRole('status')).toBe(region);
    expect(region.textContent).toBe('Recording paused');
    expect(region.querySelector('button')).toBeNull();
    expect(region.querySelector('[aria-label="Close"], [title="Close"]')).toBeNull();
    // Both are still there, beside the region.
    expect(screen.getByRole('button', { name: 'Close' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Resume' })).toBeTruthy();
  });
});
