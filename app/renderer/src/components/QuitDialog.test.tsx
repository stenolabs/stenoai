import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, act, fireEvent, screen } from '@testing-library/react';
import { QuitDialog } from '@/components/QuitDialog';

/**
 * The quit dialog's copy per payload from main's before-quit
 * (quit-confirmation.js): the title and body each type shows, and the extra
 * sentence for note rewrites that a quit would stop as well.
 */

type Payload = { id: number; type: 'recording' | 'processing' | 'noteJobs'; jobCount?: number; noteJobCount?: number; restart?: boolean };
let show: ((payload: Payload) => void) | null = null;
let hide: (() => void) | null = null;
const respondQuit = vi.fn();
const quitShown = vi.fn();

vi.mock('@/lib/ipc', () => ({
  ipc: () => ({
    on: {
      showQuitDialog: (cb: (payload: Payload) => void) => {
        show = cb;
        return () => { show = null; };
      },
      hideQuitDialog: (cb: () => void) => {
        hide = cb;
        return () => { hide = null; };
      },
    },
    dialog: {
      quitShown: (id: number) => quitShown(id, document.body.textContent),
      respondQuit: (id: number, confirmed: boolean) => respondQuit(id, confirmed),
    },
  }),
}));

function open(payload: Payload) {
  render(<QuitDialog />);
  act(() => show!(payload));
  return document.getElementById('dialog-host')!.textContent ?? '';
}

describe('QuitDialog copy', () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="dialog-host"></div>';
    (window as unknown as { stenoai: object }).stenoai = {};
  });

  test('a note rewrite on its own', () => {
    const text = open({ id: 1, type: 'noteJobs', jobCount: 2 });
    expect(text).toContain('Note update in progress');
    expect(text).toContain('2 notes are still being updated. Quitting will cancel the updates.');
    expect(text).toContain('Quit anyway');
  });

  test('processing names a note rewrite running beside the queue', () => {
    const text = open({ id: 1, type: 'processing', jobCount: 1, noteJobCount: 1 });
    expect(text).toContain('Processing in progress');
    expect(text).toContain(
      '1 recording is still being processed. Quitting will cancel processing. ' +
        '1 note is still being updated. Quitting will cancel the update.',
    );
  });

  test('processing without a note rewrite has no extra sentence', () => {
    const text = open({ id: 1, type: 'processing', jobCount: 3 });
    expect(text).toContain('3 recordings are still being processed. Quitting will cancel processing.');
    expect(text).not.toContain('being updated');
  });

  test('the backdrop is marked so a click on it does not drag the window', () => {
    open({ id: 1, type: 'recording' });
    expect(document.querySelector('#dialog-host > [data-modal-backdrop]')).not.toBeNull();
  });

  test('a recording on its own', () => {
    const text = open({ id: 1, type: 'recording' });
    expect(text).toContain('Recording in progress');
    expect(text).toContain('Quitting will stop and save the current recording.');
    expect(text).not.toContain('being processed');
    expect(text).toContain('Stop & quit');
  });

  test('a recording names the processing and note rewrites the quit would stop', () => {
    const text = open({ id: 1, type: 'recording', jobCount: 2, noteJobCount: 1 });
    expect(text).toContain('Recording in progress');
    expect(text).toContain(
      'Quitting will stop and save the current recording. ' +
        '2 recordings are still being processed. Quitting will cancel processing. ' +
        '1 note is still being updated. Quitting will cancel the update.',
    );
  });

  test('restarting into an update speaks of restarting throughout', () => {
    const recording = open({ id: 1, type: 'recording', jobCount: 2, noteJobCount: 1, restart: true });
    expect(recording).toContain(
      'Restarting will stop and save the current recording. ' +
        '2 recordings are still being processed. Restarting will cancel processing. ' +
        '1 note is still being updated. Restarting will cancel the update.',
    );
    expect(recording).toContain('Stop & restart');
    expect(recording).not.toMatch(/quit/i);
    act(() => show!({ id: 1, type: 'processing', jobCount: 1, restart: true }));
    expect(document.getElementById('dialog-host')!.textContent).toContain('Restart anyway');
    act(() => show!({ id: 1, type: 'processing', jobCount: 1 }));
    expect(document.getElementById('dialog-host')!.textContent).toContain('Quit anyway');
  });
});

describe('QuitDialog closing', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    respondQuit.mockClear();
    quitShown.mockClear();
    document.body.innerHTML = '';
    (window as unknown as { stenoai: object }).stenoai = {};
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  test('draws into the page when there is no dialog host', () => {
    render(<QuitDialog />);
    act(() => show!({ id: 1, type: 'recording' }));
    expect(document.body.textContent).toContain('Recording in progress');
  });

  test('reports each question once it is drawn, and nothing else', () => {
    render(<QuitDialog />);
    expect(quitShown).not.toHaveBeenCalled();
    act(() => show!({ id: 1, type: 'recording' }));
    expect(quitShown).toHaveBeenCalledTimes(1);
    expect(quitShown).toHaveBeenLastCalledWith(1, expect.stringContaining('Recording in progress'));
    act(() => show!({ id: 1, type: 'recording' }));
    expect(quitShown).toHaveBeenCalledTimes(2);
    act(() => hide!());
    act(() => { vi.advanceTimersByTime(300); });
    expect(quitShown).toHaveBeenCalledTimes(2);
  });

  test('closes when main stops waiting, without answering it', () => {
    render(<QuitDialog />);
    act(() => show!({ id: 1, type: 'recording' }));
    act(() => hide!());
    act(() => { vi.advanceTimersByTime(200); });
    expect(document.body.textContent).not.toContain('Recording in progress');
    expect(respondQuit).not.toHaveBeenCalled();
  });

  test('a dialog shown just after one closed stays open', () => {
    render(<QuitDialog />);
    act(() => show!({ id: 1, type: 'recording' }));
    act(() => hide!());
    act(() => { vi.advanceTimersByTime(100); });
    act(() => show!({ id: 1, type: 'processing', jobCount: 1 }));
    act(() => { vi.advanceTimersByTime(300); });
    expect(document.body.textContent).toContain('Processing in progress');
  });

  test('answers the question on screen, whichever way it is answered', () => {
    render(<QuitDialog />);
    act(() => show!({ id: 1, type: 'processing', jobCount: 1 }));
    act(() => show!({ id: 2, type: 'recording' }));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(respondQuit).toHaveBeenLastCalledWith(2, false);
    act(() => show!({ id: 3, type: 'recording' }));
    fireEvent.click(screen.getByText('Stop & quit'));
    expect(respondQuit).toHaveBeenLastCalledWith(3, true);
  });

  test('a double click or a held key on one question does not answer the next', () => {
    render(<QuitDialog />);
    act(() => show!({ id: 1, type: 'processing', jobCount: 1 }));
    const button = screen.getByText('Quit anyway');
    button.focus();
    fireEvent.click(button, { detail: 1 });
    act(() => show!({ id: 2, type: 'recording' }));
    expect(document.activeElement).toBe(document.body);
    fireEvent.click(screen.getByText('Stop & quit'), { detail: 2 });
    expect(respondQuit.mock.calls).toEqual([[1, true]]);
    act(() => { vi.advanceTimersByTime(300); });
    expect(document.body.textContent).toContain('Recording in progress');
  });

  test('the double click that brought the question up does not cancel it', () => {
    render(<QuitDialog />);
    act(() => show!({ id: 1, type: 'recording', restart: true }));
    const backdrop = document.body.lastElementChild!;
    fireEvent.click(backdrop, { detail: 2 });
    expect(respondQuit).not.toHaveBeenCalled();
    fireEvent.click(backdrop, { detail: 1 });
    expect(respondQuit.mock.calls).toEqual([[1, false]]);
  });

  test('an answer given twice does not close the next question', () => {
    render(<QuitDialog />);
    act(() => show!({ id: 1, type: 'processing', jobCount: 1 }));
    act(() => {
      const button = screen.getByText('Quit anyway');
      button.click();
      show!({ id: 2, type: 'recording' });
      button.click(); // before the next question is drawn
    });
    act(() => { vi.advanceTimersByTime(300); });
    expect(respondQuit.mock.calls).toEqual([[1, true]]);
    expect(document.body.textContent).toContain('Recording in progress');
  });

  test('a question brought back just after its answer stays closed', () => {
    render(<QuitDialog />);
    act(() => show!({ id: 1, type: 'recording' }));
    fireEvent.click(screen.getByText('Cancel'));
    act(() => show!({ id: 1, type: 'recording' }));
    act(() => { vi.advanceTimersByTime(200); });
    expect(document.body.textContent).not.toContain('Recording in progress');
    act(() => show!({ id: 2, type: 'recording' }));
    expect(document.body.textContent).toContain('Recording in progress');
  });
});
