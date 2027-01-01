import { test, expect } from '../fixtures/electron';

/**
 * T1 - a note whose recording was never processed (the app quit or crashed
 * during processing, pending-recordings.js) has no transcript. While its
 * recording is on disk the note offers Re-transcribe in place, not only in the
 * More options menu; without the recording it offers nothing. Mock IPC:
 * STENOAI_E2E_SEED_UNTRANSCRIBED_NOTE seeds the note,
 * STENOAI_E2E_RECORDING_AVAILABLE says whether its recording is there.
 */

const VIEW_FOLDER = 'View containing folder';

const open = (page: import('@playwright/test').Page) =>
  page.evaluate(() => { window.location.hash = '#/meetings/interrupted_summary.md'; });

test('a note without a transcript offers Re-transcribe while its recording is there', async ({ launchApp }) => {
  const { app, page } = await launchApp({
    mockIpc: true,
    env: {
      STENOAI_E2E_SEED_UNTRANSCRIBED_NOTE: '1',
      STENOAI_E2E_RECORDING_AVAILABLE: '1',
      STENOAI_E2E_REPROCESS_PENDING: '1',
    },
  });
  await open(page);
  const card = page.getByRole('region', { name: 'No notes yet' });
  await expect(card).toBeVisible();
  await expect(card).toContainText(
    'This recording was not transcribed. It is still on this computer, so you can transcribe it now.',
  );
  const button = card.getByRole('button', { name: 'Re-transcribe recording' });
  await button.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: 'Re-transcribe this recording?' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: 'Re-transcribe', exact: true }).click();
  await expect.poll(() => app.evaluate(() => (globalThis as any).__reprocessTest.calls)).toBe(1);
  expect(await app.evaluate(() => (globalThis as any).__stenoaiE2eReprocessCalls.map((c: any) => c.retranscribe)))
    .toEqual([true]);
  // The card gives way to the progress view while it runs.
  await expect(page.getByTestId('untranscribed-recording')).toHaveCount(0);

  // A failed attempt says so, offers no Generate notes (there is no transcript
  // to write notes from) and keeps Re-transcribe on the card.
  await app.evaluate(() =>
    (globalThis as any).__reprocessTest.finish({ success: false, error: 'Synthetic failure' }));
  await expect(page.getByTestId('reprocess-retry')).toBeVisible();
  await expect(page.getByTestId('reprocess-retry').getByRole('button')).toHaveCount(0);
  await expect(card.getByRole('button', { name: 'Re-transcribe recording' })).toBeEnabled();
});

test('a note without a transcript and without its recording offers no Re-transcribe', async ({ launchApp }) => {
  const { app, page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_SEED_UNTRANSCRIBED_NOTE: '1' },
  });
  await open(page);
  // Only once the check for the recording has answered does its absence count.
  await expect.poll(() => app.evaluate(() => (globalThis as any).__stenoaiE2eRecordingAvailableCalls ?? 0)).toBeGreaterThan(0);
  await expect(page.getByRole('button', { name: 'More options' })).toBeVisible();
  await page.getByRole('button', { name: 'More options' }).click();
  await expect(page.getByRole('button', { name: VIEW_FOLDER })).toBeVisible();
  await expect(page.getByTestId('retranscribe-action')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('untranscribed-recording')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Re-transcribe recording' })).toHaveCount(0);
});

test('on a small window the first-run tip leaves the card alone, and Escape returns focus to it', async ({ launchApp }) => {
  // The "Edit right in the note" tip points at the note body; over a note
  // without notes it would sit on this card's button. It waits for the first
  // real note and is not counted as seen.
  const { app, page } = await launchApp({
    mockIpc: true,
    env: {
      STENOAI_E2E_TIPS: '1',
      STENOAI_E2E_SEED_UNTRANSCRIBED_NOTE: '1',
      STENOAI_E2E_RECORDING_AVAILABLE: '1',
      STENOAI_E2E_REPROCESS_PENDING: '1',
    },
  });
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]!.setContentSize(1024, 680);
  });
  await open(page);
  const card = page.getByRole('region', { name: 'No notes yet' });
  const button = card.getByRole('button', { name: 'Re-transcribe recording' });
  await expect(button).toBeVisible();
  // The tip's anchor poll runs every 400 ms.
  await page.waitForTimeout(1200);
  await expect(page.getByTestId('first-run-tip')).toBeHidden();
  expect(await page.evaluate(() => localStorage.getItem('steno-tips-dismissed') ?? '')).not.toContain('note-edit');

  // A real click: nothing lies on top of the button.
  await button.click();
  const dialog = page.getByRole('dialog', { name: 'Re-transcribe this recording?' });
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(button).toBeFocused();
});

