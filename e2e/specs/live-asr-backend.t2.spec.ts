import { chmodSync, mkdtempSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { test, expect } from '../fixtures/electron';
import { readUserConfig, writeUserConfig } from '../fixtures/user-config';

/**
 * T2 - the live transcription backend setting against the real bundled
 * backend. Model-free: nothing here downloads or loads a model.
 *
 * Live transcription is set independently of the batch engine (config key
 * live_asr_backend). This pins:
 *   - the upgrade migration (live stays exactly as it was: on for Parakeet
 *     batch users, off for everyone else),
 *   - get/set persisting to config.json without touching the batch engine,
 *   - the CLI refusing a backend whose model is missing, so the setting can
 *     only ever point at a usable model,
 *   - main.js's allowlist rejecting bogus values and, off macOS, the
 *     macOS-only Neural Engine backend.
 * The picker UI (download-then-save) is live-asr-backend.t1.
 */

type Bridge = {
  liveAsrBackend: {
    get: () => Promise<{ success: boolean; backend?: string; valid_backends?: string[] }>;
    set: (b: string) => Promise<{ success: boolean; error?: string; code?: string }>;
    modelStatus: (b: string) => Promise<{ success: boolean; ready: boolean; error?: string }>;
  };
  transcriptionEngine: { set: (v: string) => Promise<unknown> };
};
type StenoWindow = Window & { stenoai: Bridge };

test('an upgraded Whisper user keeps live transcription off', async ({ launchApp, userDataDir }) => {
  // A config from before the split: no live_asr_backend key.
  writeUserConfig(userDataDir, { transcription_engine: 'whisper' });
  const { page } = await launchApp();
  const got = await page.evaluate(() => (window as StenoWindow).stenoai.liveAsrBackend.get());
  expect(got).toMatchObject({ success: true, backend: 'off' });
  expect(readUserConfig(userDataDir).live_asr_backend).toBe('off');
});

test('an upgraded Parakeet user keeps live transcription on', async ({ launchApp, userDataDir }) => {
  writeUserConfig(userDataDir, { transcription_engine: 'parakeet' });
  const { page } = await launchApp();
  const got = await page.evaluate(() => (window as StenoWindow).stenoai.liveAsrBackend.get());
  expect(got).toMatchObject({ success: true, backend: 'parakeet' });
  expect(readUserConfig(userDataDir).live_asr_backend).toBe('parakeet');
});

test('the live setting persists independently of the batch engine', async ({
  launchApp,
  userDataDir,
}) => {
  writeUserConfig(userDataDir, { transcription_engine: 'parakeet', live_asr_backend: 'parakeet' });
  const { page } = await launchApp();

  await page.evaluate(() => (window as StenoWindow).stenoai.transcriptionEngine.set('whisper'));
  // Switching the batch engine no longer turns live transcription off.
  expect(readUserConfig(userDataDir)).toMatchObject({
    transcription_engine: 'whisper',
    live_asr_backend: 'parakeet',
  });

  const off = await page.evaluate(() => (window as StenoWindow).stenoai.liveAsrBackend.set('off'));
  expect(off).toMatchObject({ success: true });
  expect(readUserConfig(userDataDir)).toMatchObject({
    transcription_engine: 'whisper',
    live_asr_backend: 'off',
  });
});

test('a backend whose model is missing is refused and nothing is saved', async ({
  launchApp,
  userDataDir,
}) => {
  test.skip(process.platform !== 'darwin', 'the Neural Engine backend is macOS-only');
  writeUserConfig(userDataDir, { transcription_engine: 'parakeet', live_asr_backend: 'off' });
  // An empty model dir: the sidecar (when bundled) reports the model missing.
  // Without a bundled sidecar the backend is unavailable, which must be refused
  // the same way.
  const emptyModels = mkdtempSync(path.join(os.tmpdir(), 'steno-asr-empty-'));
  const { page } = await launchApp({ env: { STENOAI_ASR_MODEL_DIR: emptyModels } });

  const status = await page.evaluate(() =>
    (window as StenoWindow).stenoai.liveAsrBackend.modelStatus('fluidaudio-parakeet'),
  );
  expect(status.ready).toBe(false);

  const res = await page.evaluate(() =>
    (window as StenoWindow).stenoai.liveAsrBackend.set('fluidaudio-parakeet'),
  );
  expect(res.success).toBe(false);
  expect(readUserConfig(userDataDir).live_asr_backend).toBe('off');
});

test('main.js rejects values outside the allowlist before they reach the CLI', async ({
  launchApp,
  userDataDir,
}) => {
  writeUserConfig(userDataDir, { transcription_engine: 'parakeet', live_asr_backend: 'parakeet' });
  const { page } = await launchApp();
  const bogus = ['whisper', '--help', '', 'fluidaudio'];
  if (process.platform !== 'darwin') bogus.push('fluidaudio-parakeet');
  for (const value of bogus) {
    const res = await page.evaluate(
      (v) => (window as StenoWindow).stenoai.liveAsrBackend.set(v),
      value,
    );
    expect(res, value).toMatchObject({ success: false, error: 'Invalid live transcription engine' });
  }
  expect(readUserConfig(userDataDir).live_asr_backend).toBe('parakeet');

  const got = await page.evaluate(() => (window as StenoWindow).stenoai.liveAsrBackend.get());
  if (process.platform === 'darwin') {
    expect(got.valid_backends).toContain('fluidaudio-parakeet');
  } else {
    expect(got.valid_backends).not.toContain('fluidaudio-parakeet');
  }
});

test('the Neural Engine model download relays sidecar progress to the renderer', async ({
  launchApp,
}) => {
  test.skip(process.platform !== 'darwin', 'the Neural Engine backend is macOS-only');
  // A fixture stands in for steno-diarize, so nothing is downloaded: it emits
  // the sidecar's STENO_PROGRESS stderr lines (plus noise and an invalid one)
  // and the status JSON. Pins the whole chain the progress bar depends on:
  // sidecar -> prepare-live-asr-models -> main.js -> 'live-asr-model-progress'.
  const fixtureDir = mkdtempSync(path.join(os.tmpdir(), 'stenoai-e2e-live-asr-progress-'));
  const script = path.join(fixtureDir, 'mock-steno-diarize.sh');
  const ready = JSON.stringify({
    ready: true,
    cache_directory: path.join(fixtureDir, 'asr'),
    required_models: ['parakeet-tdt-0.6b-v3/Encoder.mlmodelc'],
    missing_models: [],
  });
  writeFileSync(script, [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'case "$1" in',
    '  asr-prepare-models)',
    `    echo 'STENO_PROGRESS {"percent":20,"phase":"downloading"}' >&2`,
    `    echo 'E5RT diagnostic /private/var/folders/x' >&2`,
    `    echo 'STENO_PROGRESS {"percent":250,"phase":"downloading"}' >&2`,
    `    echo 'STENO_PROGRESS {"percent":100,"phase":"compiling"}' >&2`,
    `    echo '${ready}' ;;`,
    '  *) exit 2 ;;',
    'esac',
    '',
  ].join('\n'));
  chmodSync(script, 0o755);

  const { page } = await launchApp({ env: { STENOAI_DIARIZE_SIDECAR_PATH: script } });
  await page.evaluate(() => {
    const w = window as ProgressWindow;
    w.__liveAsrProgress = [];
    w.stenoai.on.liveAsrModelProgress((p) => w.__liveAsrProgress!.push(p));
  });
  const result = await page.evaluate(() =>
    (window as ProgressWindow).stenoai.liveAsrBackend.prepareModel('fluidaudio-parakeet'),
  );
  expect(result).toMatchObject({ success: true, ready: true });
  await expect
    .poll(() => page.evaluate(() => (window as ProgressWindow).__liveAsrProgress))
    .toEqual([
      { percent: 20, phase: 'downloading' },
      { percent: 100, phase: 'compiling' },
    ]);
});

type ProgressWindow = Window & {
  stenoai: {
    liveAsrBackend: { prepareModel: (b: string) => Promise<{ success: boolean; ready: boolean }> };
    on: { liveAsrModelProgress: (cb: (p: { percent: number; phase: string }) => void) => () => void };
  };
  __liveAsrProgress?: { percent: number; phase: string }[];
};
