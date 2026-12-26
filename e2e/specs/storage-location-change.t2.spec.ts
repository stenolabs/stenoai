import { test, expect } from '../fixtures/electron';
import { startMockOllama } from '../fixtures/mock-ollama';
import { makeWav } from '../fixtures/make-wav';
import { killOllama } from '../fixtures/kill-ollama';
import { realUserDataDir, fileSig } from '../fixtures/real-user-data';
import { enableDeterministicRecording, readUserConfig } from '../fixtures/user-config';
import { existsSync, mkdirSync } from 'fs';
import path from 'path';

/**
 * T2 (model-free) - a change of the storage location against work that begins at
 * the same moment. Both resolve their folders in steps, so overlapping they
 * would split a note between the old location and the new one.
 *
 * Main handles the calls of one page in the order they were made, so "at the
 * same moment" needs no delay here: the first call is still waiting for the
 * file system or the backend when the second one arrives.
 */

type Result = { success: boolean; error?: string; in_use?: boolean };
type StenoWindow = Window & {
  stenoai: {
    recording: {
      start: (name?: string) => Promise<Result>;
      stop: () => Promise<Result>;
      reportCaptureError: (message: string, name?: string, phase?: string) => void;
      getQueue: () => Promise<{ hasRecording?: boolean }>;
      processFile: (filePath: string, name: string) => Promise<Result>;
      getSystemAudioSupport: () => Promise<{ supported?: boolean }>;
    };
    settings: { setStoragePath: (p: string) => Promise<Result> };
  };
};

test('the storage location stays where it is while an import is being copied', async ({
  launchApp,
  userDataDir,
}) => {
  // Own the port, so the queued job cannot reach a real model.
  killOllama();
  const ollama = await startMockOllama();
  try {
    const realDirBefore = fileSig(realUserDataDir());
    const srcDir = path.join(userDataDir, 'import-src');
    mkdirSync(srcDir, { recursive: true });
    const srcPath = path.join(srcDir, 'interview.wav');
    makeWav(srcPath, { seconds: 2 });
    const elsewhere = path.join(userDataDir, 'elsewhere');
    const { page } = await launchApp();

    const [imported, moved] = await page.evaluate(
      ([file, dir]) => {
        const { recording, settings } = (window as StenoWindow).stenoai;
        return Promise.all([recording.processFile(file, 'Interview'), settings.setStoragePath(dir)]);
      },
      [srcPath, elsewhere],
    );
    expect(imported.success).toBe(true);
    expect(moved).toMatchObject({ success: false, in_use: true });
    expect(readUserConfig(userDataDir).storage_path || '').toBe('');
    expect(existsSync(elsewhere)).toBe(false);
    expect(fileSig(realUserDataDir())).toBe(realDirBefore);
  } finally {
    await ollama.close();
    killOllama();
  }
});

test('a recording asked for during the change is refused, and starts once it is through', async ({
  launchApp,
  userDataDir,
}) => {
  enableDeterministicRecording(userDataDir);
  const elsewhere = path.join(userDataDir, 'elsewhere');
  const { app, page } = await launchApp();

  const { moved, refused, recording } = await page.evaluate(async (dir) => {
    const { recording, settings } = (window as StenoWindow).stenoai;
    const change = settings.setStoragePath(dir);
    const refused = await recording.start('During the change');
    const queue = await recording.getQueue();
    return { moved: await change, refused, recording: queue.hasRecording };
  }, elsewhere);
  expect(refused.success).toBe(false);
  expect(refused.error).toContain('still changing the storage location');
  expect(recording).toBe(false);
  expect(moved.success).toBe(true);
  expect(readUserConfig(userDataDir).storage_path).toBe(elsewhere);

  // The renderer reports the refusal; the toast must say what to do, in full.
  const shown = app.waitForEvent('window');
  await page.evaluate(
    (error) => (window as StenoWindow).stenoai.recording.reportCaptureError(error, undefined, 'request'),
    refused.error as string,
  );
  const toast = await shown;
  for (const line of ['Storage location is changing', 'Try recording again in a moment']) {
    const text = toast.getByText(line, { exact: true });
    await expect(text).toBeVisible();
    expect(await text.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  }

  const support = await page.evaluate(() =>
    (window as StenoWindow).stenoai.recording.getSystemAudioSupport(),
  );
  test.skip(!support?.supported, 'system audio is not supported on this host');
  const started = await page.evaluate(() =>
    (window as StenoWindow).stenoai.recording.start('After the change'),
  );
  expect(started.success).toBe(true);
  await page.evaluate(() => (window as StenoWindow).stenoai.recording.stop());
});
