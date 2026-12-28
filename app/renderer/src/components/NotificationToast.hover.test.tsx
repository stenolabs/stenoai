import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, act } from '@testing-library/react';

/**
 * The toast's buttons sit on --surface-raised. In dark mode --surface-hover is
 * almost the same colour, so a hover on it shows nothing; they use
 * --surface-active, a step that shows in both themes.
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

function show(data: Record<string, unknown>) {
  render(<NotificationToast />);
  act(() => h.listener?.({ id: 'n_1', body: '', ...data }));
}

describe('NotificationToast button hover', () => {
  beforeEach(() => {
    h.listener = null;
  });

  it('action buttons and the close button use --surface-active on hover', () => {
    show({ title: 'Recording paused', actions: [{ id: 'resume', text: 'Resume' }] });
    const buttons = screen.getAllByRole('button');
    // The close button and the Resume action.
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      expect(button.classList.contains('hover:bg-[color:var(--surface-active)]')).toBe(true);
    }
    expect(
      screen.getByText('Resume').classList.contains('hover:bg-[color:var(--surface-active)]')
    ).toBe(true);
  });

  it('the join button uses --surface-active on hover', () => {
    show({
      title: 'Team sync',
      premeeting: true,
      meeting_url: 'https://meet.google.com/abc-defg-hij',
    });
    const join = screen.getByText('Join & take notes').closest('button');
    expect(join?.classList.contains('hover:bg-[color:var(--surface-active)]')).toBe(true);
  });
});
