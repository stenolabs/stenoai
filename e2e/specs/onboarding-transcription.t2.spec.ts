import { randomUUID } from 'node:crypto';
import { test, expect } from '../fixtures/electron';
import { readUserConfig } from '../fixtures/user-config';

// Exercise the real setup -> preload -> config path with a synthetic key.
// Stop before summary setup. No recording, provider call or model is needed.
test('onboarding persists Cloud API transcription without putting its key in config.json', async ({
  launchApp, userDataDir,
}) => {
  test.setTimeout(90_000);
  const { app, page } = await launchApp();
  const available = await app.evaluate(({ safeStorage }) => safeStorage.isEncryptionAvailable());
  if (!available) {
    test.info().annotations.push({ type: 'skip-reason', description: 'safeStorage unavailable' });
  }
  test.skip(!available, 'safeStorage unavailable on this runner');

  await page.evaluate(() => { window.location.hash = '#/setup'; });
  const cloud = page.getByRole('radio', { name: /Cloud API/ });
  await expect(cloud).toBeEnabled();
  await page.getByText('Cloud API', { exact: true }).click();
  const endpoint = 'https://speech.example/v1';
  const key = randomUUID();
  await page.getByLabel('API base URL').fill(endpoint);
  await page.getByLabel('Model', { exact: true }).fill('speech-test');
  await page.getByLabel('API key', { exact: true }).fill(key);
  await page.locator('[data-setup-continue]').click();
  await page.getByRole('button', { name: 'Use cloud ASR' }).click();
  await expect(page.getByRole('heading', { name: 'How should Steno think?' })).toBeVisible();

  const config = readUserConfig(userDataDir);
  expect(config).toMatchObject({
    transcription_engine: 'openai-asr',
    openai_asr_api_url: endpoint,
    openai_asr_model: 'speech-test',
  });
  expect(JSON.stringify(config).includes(key)).toBe(false);
  await expect.poll(() => page.evaluate(() => window.stenoai.openaiAsr.getConfig()))
    .toMatchObject({ success: true, api_key_set: true, api_url: endpoint, model: 'speech-test' });
});

test('cloud rollback respects newer settings and can restore a disabled endpoint', async ({ launchApp, userDataDir }) => {
  const { page } = await launchApp();
  const first = { api_url: 'https://speech.example/v1', model: 'first' };
  const newer = { ...first, model: 'second' };
  const disabled = { api_url: '', model: 'whisper-1' };
  const save = (fields: typeof first, expected?: typeof first) =>
    page.evaluate(([config, guard]) => window.stenoai.openaiAsr.setConfig(config, guard), [fields, expected] as const);

  expect((await save(first)).success).toBe(true);
  expect((await save(newer)).success).toBe(true);
  await save(disabled, first);
  expect(readUserConfig(userDataDir)).toMatchObject({
    openai_asr_api_url: newer.api_url, openai_asr_model: newer.model,
  });
  expect((await save(disabled, newer)).success).toBe(true);
  expect(readUserConfig(userDataDir)).toMatchObject({
    openai_asr_api_url: '', openai_asr_model: disabled.model,
  });
  expect(await page.evaluate(() => window.stenoai.openaiAsr.getConfig())).toMatchObject({
    success: true, api_url: '', api_key_set: false,
  });
});

test('guarded transcription selection preserves an intervening engine choice', async ({ launchApp, userDataDir }) => {
  const { page } = await launchApp();
  expect(await page.evaluate(() => window.stenoai.transcriptionEngine.set('parakeet')))
    .toMatchObject({ success: true });

  expect(await page.evaluate(() => window.stenoai.transcriptionEngine.set('whisper', 'large-v3-turbo')))
    .toMatchObject({ success: true });
  expect(await page.evaluate(() => window.stenoai.transcriptionEngine.set('openai-asr', undefined, 'parakeet')))
    .toMatchObject({ success: false, error_code: 'transcription_engine_changed' });
  expect(readUserConfig(userDataDir)).toMatchObject({
    transcription_engine: 'whisper', whisper_model: 'large-v3-turbo',
  });

  expect(await page.evaluate(() => window.stenoai.transcriptionEngine.set('openai-asr', undefined, 'whisper')))
    .toMatchObject({ success: true });
  expect(readUserConfig(userDataDir)).toMatchObject({
    transcription_engine: 'openai-asr', whisper_model: 'large-v3-turbo',
  });
});
