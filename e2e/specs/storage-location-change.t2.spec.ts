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

test('a recording asked for during the change starts once the change is through', async ({
  launchApp,
  userDataDir,
}) => {
  enableDeterministicRecording(userDataDir);
  const elsewhere = path.join(userDataDir, 'elsewhere');
  const { page } = await launchApp();
  const support = await page.evaluate(() =>
    (window as StenoWindow).stenoai.recording.getSystemAudioSupport(),
  );
  test.skip(!support?.supported, 'system audio is not supported on this host');

  const { order, moved, started } = await page.evaluate(async (dir) => {
    const { recording, settings } = (window as StenoWindow).stenoai;
    const done: string[] = [];
    const change = settings.setStoragePath(dir).then((r) => (done.push('changed'), r));
    const start = recording.start('During the change').then((r) => (done.push('started'), r));
    const results = await Promise.all([change, start]);
    return { order: done, moved: results[0], started: results[1] };
  }, elsewhere);
  expect(moved.success).toBe(true);
  expect(started.success).toBe(true);
  expect(order).toEqual(['changed', 'started']);
  expect(readUserConfig(userDataDir).storage_path).toBe(elsewhere);
  await page.evaluate(() => (window as StenoWindow).stenoai.recording.stop());
});
