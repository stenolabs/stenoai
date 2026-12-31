import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { test, expect } from '../fixtures/electron';

// Mock IPC keeps setup model-free and network-free. Check the order of actual
// preload invocations, plus the config that the mock backend persisted.
type Control = {
  blockRead: boolean;
  failWrite: boolean;
  holdWrite: boolean;
  releaseWrite: (() => void) | null;
  failParakeet: boolean;
  failCloudKey: boolean;
  whisperPulls: string[];
};
type Mock = typeof globalThis & { __mockIpcCalls: string[]; __setupSpeech: Control };

async function openSetup(page: Page) {
  await page.evaluate(() => { window.location.hash = '#/setup'; });
  await expect(page.getByRole('heading', { name: 'Welcome to Steno' })).toBeVisible();
}

const calls = (app: ElectronApplication) =>
  app.evaluate(() => (globalThis as Mock).__mockIpcCalls);

const setControl = (app: ElectronApplication, patch: Partial<Omit<Control, 'releaseWrite' | 'whisperPulls'>>) =>
  app.evaluate((_, values) => Object.assign((globalThis as Mock).__setupSpeech, values), patch);

const next = (page: Page) => page.locator('[data-setup-continue]');
const ready = (page: Page) => page.getByRole('button', { name: 'Continue to app' });
const parakeet = (page: Page) => page.getByRole('radio', { name: /Parakeet TDT v3/ });
const whisper = (page: Page) => page.getByRole('radio', { name: /Whisper/ });
const cloud = (page: Page) => page.getByRole('radio', { name: /Cloud API/ });
const consent = (page: Page) => page.getByRole('dialog', { name: 'Send audio to a cloud service?' });
const confirmCloud = (page: Page) => consent(page).getByRole('button', { name: 'Use cloud ASR' }).click();
const modelPulls = ['setup-parakeet', 'pull-parakeet-model', 'pull-whisper-model', 'setup-speaker-models', 'setup-ollama-and-model'];

async function snapshot(page: Page, name: string) {
  const dir = process.env.STENOAI_SETUP_SCREENSHOTS;
  if (dir) await page.screenshot({ path: path.join(dir, name + '.png'), animations: 'disabled' });
}

test('macOS keeps all four preferences in one column for every transcription choice', async ({ launchApp }) => {
  const { page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_RENDERER_PLATFORM: 'darwin', STENOAI_E2E_SPEAKER_MODELS_MISSING: '1' },
  });
  await openSetup(page);
  await expect(parakeet(page)).toBeChecked();
  await expect(parakeet(page)).toHaveAccessibleName(/~2\.5 GB download/);
  await expect(whisper(page)).toHaveAccessibleName(/~1\.6 GB download/);
  const speakers = page.getByRole('switch', { name: 'Separate individual speakers' });
  await expect(speakers).toBeVisible();
  for (const [label, name] of [
    ['Parakeet TDT v3', '01-welcome-parakeet'],
    ['Whisper Large V3 Turbo', '02-welcome-whisper'],
    ['Cloud API', '03-welcome-cloud'],
  ]) {
    await page.getByText(label, { exact: true }).click();
    if (label === 'Cloud API') await expect(page.getByLabel('API base URL')).toBeVisible();
    await expect(next(page)).toBeEnabled();
    await expect(speakers).not.toBeChecked();
    const rows = page.locator('[data-setup-name], [data-setup-speakers-opt-in], [data-setup-telemetry], [data-setup-launch]');
    await expect(rows).toHaveCount(4);
    const boxes = await rows.evaluateAll((items) => items.map((item) => item.getBoundingClientRect().toJSON()));
    for (let i = 1; i < boxes.length; i++) {
      expect(boxes[i].left).toBe(boxes[0].left);
      expect(boxes[i].top).toBeGreaterThanOrEqual(boxes[i - 1].bottom);
    }
    await expect(next(page)).toBeInViewport();
    await snapshot(page, name);
  }
});

test('default Parakeet waits for a successful engine write and locks the choice during the pull', async ({ launchApp }) => {
  const { app, page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_SETUP_PROGRESS: '1', STENOAI_E2E_RENDERER_PLATFORM: 'win32' },
  });
  await openSetup(page);
  await expect(parakeet(page)).toBeChecked();
  await expect(parakeet(page)).toHaveAccessibleName(/~670 MB download/);
  expect((await calls(app)).filter((c) => modelPulls.includes(c))).toEqual([]);

  await setControl(app, { holdWrite: true });
  // Exercise the stepper and a double activation of the same control.
  const summary = page.getByRole('button', { name: /How Steno thinks/ });
  await summary.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await expect(next(page)).toBeDisabled();
  await expect(parakeet(page)).toBeDisabled();
  expect((await calls(app)).filter((c) => modelPulls.includes(c))).toEqual([]);
  await expect.poll(() => app.evaluate(() => Boolean((globalThis as Mock).__setupSpeech.releaseWrite))).toBe(true);
  await app.evaluate(() => (globalThis as Mock).__setupSpeech.releaseWrite?.());
  await expect(page.getByRole('heading', { name: 'How should Steno think?' })).toBeVisible();
  await expect.poll(async () => (await calls(app)).filter((c) =>
    c === 'set-transcription-engine' || modelPulls.includes(c),
  )).toEqual(['set-transcription-engine', 'setup-parakeet']);

  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(whisper(page)).toBeDisabled();
  await expect(cloud(page)).toBeDisabled();
  await next(page).click();
  await expect(page.getByRole('heading', { name: 'How should Steno think?' })).toBeVisible();
  expect((await calls(app)).filter((c) => c === 'setup-parakeet' || c === 'set-transcription-engine'))
    .toEqual(['set-transcription-engine', 'setup-parakeet']);

  // Changing routes cannot release an in-flight, non-cancellable install.
  await page.evaluate(() => { window.location.hash = '#/settings?tab=ai'; });
  await expect(page.getByTestId('transcription-model-select')).toBeDisabled();
  await openSetup(page);
  await expect(whisper(page)).toBeDisabled();
  await expect(next(page)).toBeDisabled();
});

test('keyboard selection activates Whisper before pulling its model and leaves local summarization independent', async ({ launchApp }) => {
  const { app, page } = await launchApp({ mockIpc: true });
  await openSetup(page);
  await expect(parakeet(page)).toBeChecked();
  await parakeet(page).focus();
  await page.keyboard.press('ArrowRight');
  await expect(whisper(page)).toBeFocused();
  await expect(whisper(page)).toBeChecked();
  await expect(whisper(page)).toHaveAccessibleName(/~1\.6 GB download/);
  await next(page).click();
  await page.getByRole('button', { name: 'Begin setup' }).click();
  await expect(ready(page)).toBeVisible();

  const record = await calls(app);
  expect(record.filter((c) => ['set-whisper-model', 'set-transcription-engine', 'setup-parakeet', 'pull-whisper-model'].includes(c)))
    .toEqual(['set-transcription-engine', 'pull-whisper-model']);
  expect(record).toContain('setup-ollama-and-model');
  expect(record).not.toContain('setup-test');
  expect(await app.evaluate(() => (globalThis as Mock).__setupSpeech.whisperPulls))
    .toEqual(['large-v3-turbo']);
});

for (const engine of ['whisper', 'parakeet']) {
  test(`Setup keeps the installed Whisper model when starting from ${engine}`, async ({ launchApp }) => {
    const { app, page } = await launchApp({
      mockIpc: true,
      env: {
        STENOAI_E2E_MOCK_ENGINE: engine,
        STENOAI_E2E_MOCK_WHISPER_CURRENT: 'saved-whisper',
        STENOAI_E2E_MOCK_WHISPER_INSTALLED: '1',
      },
    });
    await openSetup(page);
    const saved = page.getByRole('radio', { name: /saved-whisper/ });
    await expect(saved).toHaveAccessibleName(/Already installed/);
    if (engine === 'parakeet') {
      await expect(parakeet(page)).toBeChecked();
      await page.getByText('saved-whisper', { exact: true }).click();
    }
    await expect(saved).toBeChecked();
    await next(page).click();
    await page.getByRole('button', { name: 'Begin setup' }).click();
    await expect(ready(page)).toBeVisible();
    expect((await calls(app)).filter((c) => ['set-whisper-model', 'setup-parakeet', 'pull-whisper-model'].includes(c))).toEqual([]);
  });
}

test('unreadable choice and failed writes offer retry without starting a download', async ({ launchApp }) => {
  const { app, page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_SETUP_ENGINE_READ_FAIL: '1' },
  });
  await openSetup(page);
  await expect(page.getByRole('alert')).toContainText('Could not read your transcription choice');
  await expect(parakeet(page)).not.toBeChecked();
  await expect(next(page)).toBeDisabled();
  await setControl(app, { blockRead: false, failWrite: true });
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(parakeet(page)).toBeChecked();
  await next(page).click();
  await expect(page.getByRole('alert')).toContainText('Could not save your transcription choice');
  expect((await calls(app)).filter((c) => modelPulls.includes(c))).toEqual([]);
  await setControl(app, { failWrite: false });
  await next(page).click();
  await expect.poll(async () => (await calls(app)).filter((c) => modelPulls.includes(c))).toEqual(['setup-parakeet']);
});

test('a failed Parakeet download can retry the committed choice', async ({ launchApp }) => {
  const { app, page } = await launchApp({ mockIpc: true });
  await openSetup(page);
  await setControl(app, { failParakeet: true });
  await next(page).click();
  // Let the background attempt settle before the final screen can retry.
  await expect.poll(async () => (await calls(app)).filter((c) => c === 'setup-parakeet').length).toBe(1);
  await page.getByRole('button', { name: 'Begin setup' }).click();
  const step = page.locator('[data-setup-step="transcription"]');
  await expect(step).toContainText('mock download rejected');
  await setControl(app, { failParakeet: false });
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(ready(page)).toBeVisible();
  expect((await calls(app)).filter((c) => c === 'setup-parakeet').length).toBeGreaterThanOrEqual(2);
});

test('Cloud API requires consent and its own key, and two cloud services need no downloads', async ({ launchApp }) => {
  const { app, page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_SPEAKER_MODELS_MISSING: '1' },
  });
  await openSetup(page);
  await expect(cloud(page)).toBeEnabled();
  await page.getByText('Cloud API', { exact: true }).click();
  await expect(cloud(page)).toHaveAccessibleName(/No local speech model/);
  const fields = page.getByTestId('openai-asr-config');
  await fields.getByLabel('API base URL').fill('https://speech.example/v1');
  await fields.getByLabel('Model', { exact: true }).fill('speech-test');
  await next(page).click();
  await expect(consent(page)).toContainText('audio leaves your computer');
  await consent(page).getByRole('button', { name: 'Cancel' }).click();
  const speechWrites = ['set-openai-asr-config', 'set-transcription-engine', 'set-openai-asr-key'];
  expect((await calls(app)).filter((c) => speechWrites.includes(c))).toEqual([]);

  await next(page).click();
  await confirmCloud(page);
  await expect(page.getByRole('alert')).toContainText('Enter an API key for this transcription endpoint');
  expect((await calls(app)).filter((c) => speechWrites.includes(c))).toEqual([]);

  await fields.getByLabel('API key').fill(randomUUID());
  await next(page).click();
  await confirmCloud(page);
  await expect(page.getByRole('heading', { name: 'How should Steno think?' })).toBeVisible();
  await page.getByRole('radio', { name: /Cloud.*Faster/ }).click();
  await page.getByLabel('Paste your API key').fill('sk-or-v1-good');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await page.getByRole('button', { name: 'Begin setup' }).click();
  await expect(ready(page)).toBeVisible();

  const record = await calls(app);
  expect(record.filter((c) => speechWrites.includes(c))).toEqual(speechWrites);
  expect(record.filter((c) => modelPulls.includes(c) || c === 'setup-test')).toEqual([]);
  expect(await page.evaluate(() => window.stenoai.openaiAsr.getConfig())).toMatchObject({
    api_url: 'https://speech.example/v1',
    model: 'speech-test',
    api_key_set: true,
  });
});

test('failed cloud saves retain key input and preserve the previous endpoint and model', async ({ launchApp }) => {
  const { app, page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_MOCK_ENGINE: 'openai-asr', STENOAI_E2E_OAI_ASR_KEY_SET: '1' },
  });
  await openSetup(page);
  await expect(cloud(page)).toBeChecked();
  const fields = page.getByTestId('openai-asr-config');
  const endpoint = fields.getByLabel('API base URL');
  const keyInput = fields.getByLabel('API key', { exact: true });
  await expect(keyInput).toHaveAccessibleDescription(/A key is saved/);
  await endpoint.fill('not a URL');
  await fields.getByLabel('Model', { exact: true }).fill('speech-test');
  const key = randomUUID();
  await keyInput.fill(key);
  await expect(keyInput).toHaveAccessibleDescription(/Stored encrypted on your device/);

  const assertPreviousCloudConfig = async () => {
    expect(await page.evaluate(() => window.stenoai.openaiAsr.getConfig())).toMatchObject({
      success: true,
      api_url: 'https://api.openai.com/v1',
      model: 'whisper-1',
      api_key_set: true,
    });
    await expect(keyInput).toHaveValue(key);
  };
  await next(page).click();
  await confirmCloud(page);
  await expect(page.getByRole('alert')).toContainText('Could not save the cloud transcription settings');
  await assertPreviousCloudConfig();

  await endpoint.fill('https://speech.example/v1');
  await setControl(app, { failCloudKey: true });
  await next(page).click();
  await confirmCloud(page);
  await expect(page.getByRole('alert')).toContainText('Could not securely save the API key');
  await assertPreviousCloudConfig();
  expect((await calls(app)).filter((c) => c === 'set-transcription-engine')).toEqual([]);

  await setControl(app, { failCloudKey: false });
  await next(page).click();
  await confirmCloud(page);
  await expect(page.getByRole('heading', { name: 'How should Steno think?' })).toBeVisible();
  expect(await page.evaluate(() => window.stenoai.openaiAsr.getConfig())).toMatchObject({
    success: true,
    api_url: 'https://speech.example/v1',
    model: 'speech-test',
    api_key_set: true,
  });
});

test('a saved ASR key works on its original endpoint and cannot authorize a different origin', async ({ launchApp }) => {
  const { app, page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_MOCK_ENGINE: 'openai-asr', STENOAI_E2E_OAI_ASR_KEY_SET: '1' },
  });
  await openSetup(page);
  await expect(cloud(page)).toBeChecked();
  const endpoint = page.getByLabel('API base URL');
  await expect(page.getByTestId('openai-asr-config')).toContainText('A key is saved');
  await endpoint.fill('https://different.example/v1');
  await expect(page.getByTestId('openai-asr-config')).not.toContainText('A key is saved');
  await next(page).click();
  await confirmCloud(page);
  await expect(page.getByRole('alert')).toContainText('Enter an API key for this transcription endpoint');

  await endpoint.fill('https://api.openai.com/v1');
  await next(page).click();
  await confirmCloud(page);
  await page.getByRole('button', { name: 'Begin setup' }).click();
  await expect(ready(page)).toBeVisible();
  expect((await calls(app)).filter((c) => ['set-openai-asr-key', 'set-openai-asr-config', 'setup-parakeet', 'pull-whisper-model'].includes(c)))
    .toEqual([]);
});

for (const failure of ['engine', 'key'] as const) {
  test(`Cloud API restores local settings after a failed ${failure} save`, async ({ launchApp }) => {
    const { app, page } = await launchApp({
      mockIpc: true,
      env: failure === 'key' ? { STENOAI_E2E_OAI_ASR_URL: '' } : { STENOAI_E2E_OAI_ASR_KEY_SET: '1' },
    });
    await openSetup(page);
    await expect(parakeet(page)).toBeChecked();
    const before = await page.evaluate(() => window.stenoai.openaiAsr.getConfig());
    await page.getByText('Cloud API', { exact: true }).click();
    const fields = page.getByTestId('openai-asr-config');
    const key = randomUUID();
    await fields.getByLabel('API base URL').fill('https://speech.example/v1');
    await fields.getByLabel('Model', { exact: true }).fill('speech-test');
    await fields.getByLabel('API key').fill(key);
    await setControl(app, { failWrite: failure === 'engine', failCloudKey: failure === 'key' });
    await next(page).click();
    await confirmCloud(page);
    await expect(page.getByRole('alert')).toContainText(failure === 'engine'
      ? 'Could not save your transcription choice' : 'Could not securely save the API key');
    await expect(fields.getByLabel('API key')).toHaveValue(key);
    expect(await page.evaluate(() => window.stenoai.transcriptionEngine.get())).toMatchObject({ engine: 'parakeet' });
    expect(await page.evaluate(() => window.stenoai.openaiAsr.getConfig())).toEqual(before);
    if (failure === 'engine') expect(await calls(app)).not.toContain('set-openai-asr-key');
    expect((await calls(app)).filter((c) => modelPulls.includes(c))).toEqual([]);
  });
}

test('a concurrent Whisper selection wins while cloud activation is pending', async ({ launchApp }) => {
  const { app, page } = await launchApp({ mockIpc: true });
  await openSetup(page);
  await expect(parakeet(page)).toBeChecked();
  const before = await page.evaluate(() => window.stenoai.openaiAsr.getConfig());
  await page.getByText('Cloud API', { exact: true }).click();
  const fields = page.getByTestId('openai-asr-config');
  await fields.getByLabel('API base URL').fill('https://speech.example/v1');
  await fields.getByLabel('API key').fill(randomUUID());

  await setControl(app, { holdWrite: true });
  await next(page).click();
  await confirmCloud(page);
  await expect.poll(() => app.evaluate(() => Boolean((globalThis as Mock).__setupSpeech.releaseWrite))).toBe(true);
  // A second window commits Whisper before the pending cloud write takes the lock.
  await setControl(app, { holdWrite: false });
  expect(await page.evaluate(() => window.stenoai.transcriptionEngine.set('whisper'))).toMatchObject({ success: true });
  await app.evaluate(() => (globalThis as Mock).__setupSpeech.releaseWrite?.());

  await expect(page.getByRole('alert')).toContainText('Could not save your transcription choice');
  expect(await page.evaluate(() => window.stenoai.transcriptionEngine.get())).toMatchObject({ engine: 'whisper' });
  expect(await page.evaluate(() => window.stenoai.openaiAsr.getConfig())).toEqual(before);
  expect(await calls(app)).not.toContain('set-openai-asr-key');
});
