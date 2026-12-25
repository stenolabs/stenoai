import { test, expect } from '../fixtures/electron';

/**
 * T1 -- renderer-only, mock IPC. The recording status stays in a live region
 * while the open transcript panel hides the dock pill.
 */

test('the recording status stays announced while the live transcript is open', async ({
  launchApp,
}) => {
  const { page } = await launchApp({
    mockIpc: true,
    fakeAudio: true,
    env: { STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1' },
  });
  await page.evaluate(() => window.stenoai.recording.start('Test note'));
  const pill = page.getByTestId('transcription-pill');
  await expect(pill).toBeVisible();
  await pill.getByRole('button', { name: 'Show transcript' }).click();
  // The open transcript hides the dock row with the pill in it.
  await expect(pill).toBeHidden();
  await expect(page.getByRole('status').filter({ hasText: /^Recording$/ })).toHaveCount(1);
  await page.evaluate(() => window.stenoai.recording.pause());
  await expect(page.getByRole('status').filter({ hasText: /^Paused$/ })).toHaveCount(1);
});

test('the notes field on the recording page is named for screen readers', async ({
  launchApp,
}) => {
  const { page } = await launchApp({
    mockIpc: true,
    fakeAudio: true,
    env: { STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1' },
  });
  await page.evaluate(() => window.stenoai.recording.start('Test note'));
  await expect(page.getByTestId('transcription-pill')).toBeVisible();
  await page.evaluate(() => {
    window.location.hash = '#/recording';
  });
  const notes = page.getByRole('textbox', { name: 'My notes' });
  await expect(notes).toBeVisible();
  await notes.focus();
  await page.keyboard.type('Typed from the keyboard');
  await expect(notes).toHaveValue('Typed from the keyboard');
});
