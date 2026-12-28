import { test, expect } from '../fixtures/electron';
import type { Page } from '@playwright/test';

/**
 * T1 - #600: a Whisper download started from Settings outlives the page. The
 * main process owns the download and the switch to Whisper that follows it,
 * so leaving Settings mid-download neither loses the selection nor offers the
 * download again: on return the row rejoins the running download, shows its
 * progress and stays locked until the model is downloaded and in use.
 *
 * The mock starts with the large-v3-turbo download already running
 * (STENOAI_E2E_MOCK_WHISPER_PULL_RUNNING) and ends it when the test calls
 * __releaseWhisperPull in the main process.
 */

async function openAiSettings(page: Page) {
  await page.evaluate(() => {
    window.location.hash = '#/settings?tab=ai';
  });
  await expect(page.getByTestId('transcription-model-select')).toBeVisible();
}

test('a running Whisper download is rejoined after leaving Settings, then used', async ({ launchApp }) => {
  const { app, page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_MOCK_WHISPER_PULL_RUNNING: '1' },
  });

  await openAiSettings(page);
  const select = page.getByTestId('transcription-model-select');
  await expect(select).toBeDisabled();
  await expect(select).toContainText('42%');

  // Leave and come back: still the same download, not a fresh choice.
  await page.evaluate(() => {
    window.location.hash = '#/';
  });
  await expect(select).toHaveCount(0);
  await openAiSettings(page);
  await expect(select).toBeDisabled();
  await expect(select).toContainText('42%');

  await app.evaluate(() => {
    (globalThis as typeof globalThis & { __releaseWhisperPull: () => void }).__releaseWhisperPull();
  });

  await expect(select).toBeEnabled();
  await expect(select).toContainText('Whisper Large V3 Turbo');
  await expect(select).not.toContainText('%');
  const engine = await page.evaluate(() => window.stenoai.transcriptionEngine.get());
  expect(engine).toMatchObject({ success: true, engine: 'whisper' });
});

test('choosing Whisper downloads it and switches the engine in one step', async ({ launchApp }) => {
  const { page } = await launchApp({ mockIpc: true });
  await openAiSettings(page);

  const select = page.getByTestId('transcription-model-select');
  await select.click();
  await page.getByRole('option', { name: /Whisper Large V3 Turbo/ }).click();

  await expect(select).toBeEnabled();
  await expect(select).toContainText('Whisper Large V3 Turbo');
  const engine = await page.evaluate(() => window.stenoai.transcriptionEngine.get());
  expect(engine).toMatchObject({ success: true, engine: 'whisper' });
});
