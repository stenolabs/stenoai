import { test, expect } from '../fixtures/electron';
import type { Page } from '@playwright/test';
import { emitLiveTranscriptError } from '../fixtures/live-transcript';

/**
 * T1 - renderer-only, mock IPC. The Settings → Transcribe "Live transcription"
 * picker and the live panel's missing-model state.
 *
 * Live transcription is set independently of the batch engine, and choosing a
 * backend downloads its model before saving (the CLI refuses a backend whose
 * model is missing). The mock mirrors that refusal and starts with the
 * Neural Engine model missing, so selecting it exercises download-then-save.
 * The backend half (config.json persistence, CLI refusal, IPC allowlist) is
 * live-asr-backend.t2.
 */

type Bridge = {
  liveAsrBackend: { get: () => Promise<{ backend: string }> };
  transcriptionEngine: { get: () => Promise<{ engine: string }> };
  recording: { start: (name: string) => Promise<unknown> };
};
type StenoWindow = Window & { stenoai: Bridge };

async function openLivePicker(page: Page) {
  await page.evaluate(() => {
    window.location.hash = '#/settings?tab=transcription';
  });
  const trigger = page.getByTestId('live-asr-backend-select');
  await expect(trigger).toBeVisible();
  await expect(trigger).toBeEnabled();
  return trigger;
}

const liveBackend = (page: Page) =>
  page.evaluate(() => (window as StenoWindow).stenoai.liveAsrBackend.get().then((r) => r.backend));

test('the live picker is independent of the batch engine', async ({ launchApp }) => {
  // A Whisper batch user still gets live transcription on Parakeet.
  const { page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_MOCK_ENGINE: 'whisper', STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1' },
  });
  const trigger = await openLivePicker(page);
  await expect(trigger).toContainText('Parakeet');

  await trigger.click();
  await page.getByRole('option', { name: 'Off', exact: true }).click();
  await expect(trigger).toContainText('Off');
  expect(await liveBackend(page)).toBe('off');
  // Changing the live setting leaves the batch engine alone.
  expect(
    await page.evaluate(() =>
      (window as StenoWindow).stenoai.transcriptionEngine.get().then((r) => r.engine),
    ),
  ).toBe('whisper');
});

test('the Neural Engine option is macOS-only and downloads before saving', async ({ launchApp }) => {
  const { page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1' },
  });
  const trigger = await openLivePicker(page);
  await trigger.click();
  const option = page.getByRole('option', { name: 'Parakeet (Neural Engine)' });
  if (process.platform !== 'darwin') {
    await expect(option).toHaveCount(0);
    return;
  }
  await option.click();
  // The mock refuses to save until its model is prepared, so reaching this
  // value proves the download ran first.
  await expect(trigger).toContainText('Parakeet (Neural Engine)');
  await expect.poll(() => liveBackend(page)).toBe('fluidaudio-parakeet');
});

test('a failed model download keeps the previous choice', async ({ launchApp }) => {
  test.skip(process.platform !== 'darwin', 'the Neural Engine option is macOS-only');
  const { page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1', STENOAI_E2E_LIVE_ASR_PREPARE_FAIL: '1' },
  });
  const trigger = await openLivePicker(page);
  await trigger.click();
  await page.getByRole('option', { name: 'Parakeet (Neural Engine)' }).click();
  await expect(page.getByText(/Could not download the model or save this setting/)).toBeVisible();
  await expect(trigger).toContainText('Parakeet');
  await expect(trigger).not.toContainText('Neural Engine');
  expect(await liveBackend(page)).toBe('parakeet');
});

test('a missing live model shows a download prompt, not a raw error', async ({ launchApp }) => {
  const session = 'Missing model note';
  const { app, page } = await launchApp({
    mockIpc: true,
    fakeAudio: true,
    env: { STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1' },
  });
  await page.evaluate((name) => (window as StenoWindow).stenoai.recording.start(name), session);
  await page.getByTestId('transcription-pill').getByRole('button', { name: 'Show transcript' }).click();
  const panel = page.getByTestId('live-transcript-panel');
  await expect(panel).toBeVisible();

  await emitLiveTranscriptError(app, session, {
    stage: 'live_model_missing',
    backend: 'parakeet',
    message: 'The live transcription model is not downloaded.',
  });
  await expect(panel.getByText('Live transcription model missing')).toBeVisible();
  await expect(panel.getByText(/Your recording is unaffected/)).toBeVisible();
  // Not the generic "stage: message" error body.
  await expect(panel.getByText(/live_model_missing/)).toHaveCount(0);

  await panel.getByRole('button', { name: 'Download model' }).click();
  await expect(panel.getByText(/Live transcription starts with your next recording/)).toBeVisible();
  await expect(panel.getByRole('button', { name: 'Download model' })).toHaveCount(0);
});

const finishLiveModelDownload = (app: import('@playwright/test').ElectronApplication) =>
  app.evaluate(() => (global as { __liveAsrModel?: { finish: () => void } }).__liveAsrModel!.finish());

// The progress bar subscribes when it mounts, which can be after a download's
// first event. A real download keeps reporting, so keep sending until it shows.
const reportLiveModelProgress = async (
  app: import('@playwright/test').ElectronApplication,
  bar: import('@playwright/test').Locator,
  percent: number,
) => {
  await expect.poll(async () => {
    await app.evaluate(({ BrowserWindow }, value) => {
      BrowserWindow.getAllWindows()[0].webContents.send('live-asr-model-progress', {
        percent: value,
        phase: 'downloading',
      });
    }, percent);
    return bar.getByText(`${percent}%`).isVisible();
  }).toBe(true);
};

test('the Neural Engine download shows a real progress bar in Settings', async ({ launchApp }) => {
  test.skip(process.platform !== 'darwin', 'the Neural Engine option is macOS-only');
  const { app, page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1', STENOAI_E2E_LIVE_ASR_PREPARE_HOLD: '1' },
  });
  const trigger = await openLivePicker(page);
  await trigger.click();
  await page.getByRole('option', { name: 'Parakeet (Neural Engine)' }).click();

  const bar = page.getByTestId('live-asr-model-progress');
  await reportLiveModelProgress(app, bar, 42);
  await expect(
    page.getByRole('progressbar', { name: 'Live transcription model download progress' }),
  ).toHaveAttribute('aria-valuenow', '42');
  await expect(trigger).toBeDisabled();

  // Compiling has nothing to measure: an activity bar, no percentage.
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0].webContents.send('live-asr-model-progress', {
      percent: 100,
      phase: 'compiling',
    });
  });
  await expect(bar.getByText(/Optimising the live model for this Mac/)).toBeVisible();
  await expect(bar.getByText('%')).toHaveCount(0);

  await finishLiveModelDownload(app);
  await expect(bar).toHaveCount(0);
  await expect(trigger).toContainText('Parakeet (Neural Engine)');
  await expect.poll(() => liveBackend(page)).toBe('fluidaudio-parakeet');
});

test("the live panel's model download shows its progress", async ({ launchApp }) => {
  test.skip(process.platform !== 'darwin', 'the Neural Engine backend is macOS-only');
  const session = 'Missing Neural Engine model';
  const { app, page } = await launchApp({
    mockIpc: true,
    fakeAudio: true,
    env: {
      STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1',
      STENOAI_E2E_MOCK_LIVE_ASR_BACKEND: 'fluidaudio-parakeet',
      STENOAI_E2E_LIVE_ASR_PREPARE_HOLD: '1',
    },
  });
  await page.evaluate((name) => (window as StenoWindow).stenoai.recording.start(name), session);
  await page.getByTestId('transcription-pill').getByRole('button', { name: 'Show transcript' }).click();
  const panel = page.getByTestId('live-transcript-panel');
  await emitLiveTranscriptError(app, session, {
    stage: 'live_model_missing',
    backend: 'fluidaudio-parakeet',
    message: 'The live transcription model is not downloaded.',
  });

  await panel.getByRole('button', { name: 'Download model' }).click();
  await expect(panel.getByRole('button', { name: 'Download model' })).toHaveCount(0);
  await reportLiveModelProgress(app, panel.getByTestId('live-asr-model-progress'), 63);

  await finishLiveModelDownload(app);
  await expect(panel.getByText(/Live transcription starts with your next recording/)).toBeVisible();
  await expect(panel.getByTestId('live-asr-model-progress')).toHaveCount(0);
});
