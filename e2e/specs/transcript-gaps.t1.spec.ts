import { test, expect } from '../fixtures/electron';

/**
 * T1 - a note whose transcript may miss part of the audio (`transcript_gaps`)
 * says so and offers Re-transcribe, as long as the kept recording is there.
 * Mock IPC: STENOAI_E2E_SEED_GAPS_NOTE seeds the note,
 * STENOAI_E2E_RECORDING_AVAILABLE says whether its recording is there, and
 * STENOAI_E2E_RECORDINGS_KEPT=some that a continued note lost one of them.
 */

const open = (page: import('@playwright/test').Page) =>
  page.evaluate(() => { window.location.hash = '#/meetings/quiet-start_summary.md'; });

test('a note with a gap in its transcript offers Re-transcribe', async ({ launchApp }) => {
  const { app, page } = await launchApp({
    mockIpc: true,
    env: {
      STENOAI_E2E_SEED_GAPS_NOTE: '1',
      STENOAI_E2E_RECORDING_AVAILABLE: '1',
      STENOAI_E2E_REPROCESS_PENDING: '1',
      STENOAI_E2E_TIPS: '1',
    },
  });
  await open(page);
  const hint = page.getByTestId('transcript-gaps');
  await expect(hint).toContainText('Parts of this recording may be missing from the transcript.');
  await expect(page.getByText('A short synthetic summary.')).toBeVisible();
  // It would cover the button: the note body offers no anchor for it. Checked
  // on the anchor, since the tip itself only shows after the anchor poll.
  await expect(page.getByTestId('inline-note')).toBeVisible();
  await expect(page.getByTestId('inline-note')).not.toHaveAttribute('data-tip-anchor', 'note-body');
  await hint.getByRole('button', { name: 'Re-transcribe recording' }).click();
  const dialog = page.getByRole('dialog', { name: 'Re-transcribe this recording?' });
  await dialog.getByRole('button', { name: 'Re-transcribe', exact: true }).click();
  await expect.poll(() => app.evaluate(() =>
    (globalThis as any).__stenoaiE2eReprocessCalls.map((call: any) => call.retranscribe))).toEqual([true]);
  await expect(hint).toHaveCount(0);
});

test('with only a part of its audio left it offers no Re-transcribe', async ({ launchApp }) => {
  const { page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_SEED_GAPS_NOTE: '1', STENOAI_E2E_RECORDINGS_KEPT: 'some' },
  });
  await open(page);
  const hint = page.getByTestId('transcript-gaps');
  await expect(hint).toContainText('Some of its audio is no longer there');
  await expect(hint.getByRole('button')).toHaveCount(0);
  await page.getByRole('button', { name: 'More options' }).click();
  await expect(page.getByRole('button', { name: 'View containing folder' })).toBeVisible();
  await expect(page.getByTestId('retranscribe-action')).toHaveCount(0);
});

test('a refused attempt takes the place of the hint', async ({ launchApp }) => {
  const { app, page } = await launchApp({
    mockIpc: true,
    env: {
      STENOAI_E2E_SEED_GAPS_NOTE: '1',
      STENOAI_E2E_RECORDING_AVAILABLE: '1',
      STENOAI_E2E_REPROCESS_PENDING: '1',
    },
  });
  await open(page);
  const hint = page.getByTestId('transcript-gaps');
  await hint.getByRole('button', { name: 'Re-transcribe recording' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Re-transcribe', exact: true }).click();
  await expect.poll(() => app.evaluate(() => (globalThis as any).__reprocessTest.calls)).toBe(1);
  await app.evaluate(() =>
    (globalThis as any).__reprocessTest.finish({ success: false, error: 'x', error_code: 'retranscribe_worse' }));
  await expect(page.getByTestId('reprocess-retry')).toBeVisible();
  await expect(hint).toHaveCount(0);
});

test('without its recording the note offers nothing', async ({ launchApp }) => {
  const { app, page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_SEED_GAPS_NOTE: '1', STENOAI_E2E_TIPS: '1' },
  });
  await open(page);
  await expect(page.getByText('A short synthetic summary.')).toBeVisible();
  await expect.poll(() => app.evaluate(() => (globalThis as any).__stenoaiE2eRecordingAvailableCalls ?? 0)).toBeGreaterThan(0);
  await expect(page.getByTestId('transcript-gaps')).toHaveCount(0);
  // Nothing for the tip to cover.
  await expect(page.getByText('Edit right in the note')).toBeVisible();
});
