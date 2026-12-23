import { describe, test, expect, beforeEach, vi } from 'vitest';
import { render, act } from '@testing-library/react';
import { QuitDialog } from '@/components/QuitDialog';

/**
 * The quit dialog's copy per payload from main's before-quit
 * (quit-confirmation.js): the title and body each type shows, and the extra
 * sentence for note rewrites that a quit would stop as well.
 */

type Payload = { type: 'recording' | 'processing' | 'noteJobs'; jobCount?: number; noteJobCount?: number };
let show: ((payload: Payload) => void) | null = null;

vi.mock('@/lib/ipc', () => ({
  ipc: () => ({
    on: {
      showQuitDialog: (cb: (payload: Payload) => void) => {
        show = cb;
        return () => { show = null; };
      },
    },
    dialog: { respondQuit: () => {} },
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
    const text = open({ type: 'noteJobs', jobCount: 2 });
    expect(text).toContain('Note update in progress');
    expect(text).toContain('2 notes are still being updated. Quitting will cancel the updates.');
    expect(text).toContain('Quit anyway');
  });

  test('processing names a note rewrite running beside the queue', () => {
    const text = open({ type: 'processing', jobCount: 1, noteJobCount: 1 });
    expect(text).toContain('Processing in progress');
    expect(text).toContain(
      '1 recording is still being processed. Quitting will cancel processing. ' +
        '1 note is still being updated. Quitting will cancel the update.',
    );
  });

  test('processing without a note rewrite has no extra sentence', () => {
    const text = open({ type: 'processing', jobCount: 3 });
    expect(text).toContain('3 recordings are still being processed. Quitting will cancel processing.');
    expect(text).not.toContain('being updated');
  });

  test('the backdrop is marked so a click on it does not drag the window', () => {
    open({ type: 'recording' });
    expect(document.querySelector('#dialog-host > [data-modal-backdrop]')).not.toBeNull();
  });

  test('a recording on its own', () => {
    const text = open({ type: 'recording' });
    expect(text).toContain('Recording in progress');
    expect(text).toContain('Quitting will stop and save the current recording.');
    expect(text).not.toContain('being processed');
    expect(text).toContain('Stop & quit');
  });

  test('a recording names the processing and note rewrites the quit would stop', () => {
    const text = open({ type: 'recording', jobCount: 2, noteJobCount: 1 });
    expect(text).toContain('Recording in progress');
    expect(text).toContain(
      'Quitting will stop and save the current recording. ' +
        '2 recordings are still being processed. Quitting will cancel processing. ' +
        '1 note is still being updated. Quitting will cancel the update.',
    );
  });
});
