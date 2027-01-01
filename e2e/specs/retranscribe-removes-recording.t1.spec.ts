import { test, expect } from '../fixtures/electron';

/**
 * T1 - with Save recordings off, a re-transcription that is saved deletes the
 * recording (simple_recorder._remove_retranscribed_recordings, covered by
 * tests/test_retranscribe_removes_audio.py). The confirmation says so before
 * the person agrees, also while the setting is still loading (off is the
 * default), and not once it reads as on: the sentence is there until the
 * setting arrives, so the "on" case waits for it to go. Mock IPC: STENOAI_E2E_SEED_STALE_NOTE seeds
 * a note, STENOAI_E2E_RECORDING_AVAILABLE offers its Re-transcribe,
 * STENOAI_E2E_KEEP_RECORDINGS turns Save recordings on.
 */

const REMOVES = 'Save recordings is off, so the recording will be deleted from this computer once the new transcript is saved, unless the transcript looks incomplete.';

for (const keep of [false, true]) {
  test(`the re-transcribe confirmation ${keep ? 'does not mention' : 'says'} that the recording is deleted`, async ({ launchApp }) => {
    const { page } = await launchApp({
      mockIpc: true,
      env: {
        STENOAI_E2E_SEED_STALE_NOTE: '1',
        STENOAI_E2E_RECORDING_AVAILABLE: '1',
        ...(keep ? { STENOAI_E2E_KEEP_RECORDINGS: '1' } : {}),
      },
    });
    await page.evaluate(() => { window.location.hash = '#/meetings/stale_summary.md'; });
    await expect(page.getByText('Covers only the first segment.', { exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'More options' }).click();
    await page.getByTestId('retranscribe-action').click();
    const dialog = page.getByRole('dialog', { name: 'Re-transcribe this recording?' });
    await expect(dialog).toContainText('This re-runs transcription');
    if (keep) {
      await expect(dialog).not.toContainText(REMOVES);
    } else {
      await expect(dialog).toContainText(REMOVES);
    }
  });
}
