import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';

/**
 * The card starts a recording and, beside that, offers Join. The two are
 * sibling buttons, and a click on the card's own padding still starts.
 */

const h = vi.hoisted(() => ({ start: vi.fn(), open: vi.fn() }));
vi.mock('@/hooks/useRecording', () => ({
  useRecording: () => ({ status: 'idle', startRecording: h.start }),
}));
vi.mock('@/lib/ipc', () => ({ ipc: () => ({ shell: { openExternal: h.open } }) }));

import { UpcomingCard } from './UpcomingCard';

function show() {
  return render(
    <UpcomingCard
      event={{
        id: '1',
        title: 'Team sync',
        start: new Date(Date.now() + 3 * 3600e3).toISOString(),
        end: '',
        meeting_url: 'https://meet.example.test/abc',
      }}
    />
  );
}

describe('UpcomingCard', () => {
  beforeEach(() => {
    h.start.mockClear();
    h.open.mockClear();
  });

  it('nests no buttons and says that the title starts a recording', () => {
    const { container } = show();
    expect(container.querySelector('button button, [role="button"] button')).toBeNull();
    expect(screen.getByRole('button', { name: 'Start recording: Team sync' })).toBeTruthy();
  });

  it('Join opens the link without starting a recording', () => {
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Join' }));
    expect(h.open).toHaveBeenCalledTimes(1);
    expect(h.open).toHaveBeenCalledWith('https://meet.example.test/abc', '1');
    expect(h.start).not.toHaveBeenCalled();
  });

  it('the title button and the padding each start one recording', () => {
    const { container } = show();
    fireEvent.click(screen.getByRole('button', { name: 'Start recording: Team sync' }));
    expect(h.start).toHaveBeenCalledTimes(1);
    fireEvent.click(container.firstElementChild!);
    expect(h.start).toHaveBeenCalledTimes(2);
  });
});
