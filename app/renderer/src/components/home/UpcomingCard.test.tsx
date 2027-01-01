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

function show(color?: string) {
  return render(
    <UpcomingCard
      event={{
        id: '1',
        title: 'Team sync',
        start: new Date(Date.now() + 3 * 3600e3).toISOString(),
        end: '',
        meeting_url: 'https://meet.example.test/abc',
        color,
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

  it('the bar takes the calendar colour, and a neutral one without it', () => {
    const bar = (root: HTMLElement) =>
      root.querySelector<HTMLElement>('[aria-hidden="true"].absolute')!.style.backgroundColor;
    const plain = show();
    expect(bar(plain.container)).toBe('var(--border-strong)');
    plain.unmount();
    expect(bar(show('#0B8043').container)).toBe('rgb(11, 128, 67)');
  });

  it('the time of a later meeting is readable: secondary colour, not dimmed', () => {
    const { container } = show();
    const title = screen.getByRole('button', { name: 'Start recording: Team sync' });
    const time = document.getElementById(title.getAttribute('aria-describedby')!)!;
    expect(time.style.color).toBe('var(--fg-2)');
    expect(container.firstElementChild!.className).not.toMatch(/\bopacity-/);
  });
});
