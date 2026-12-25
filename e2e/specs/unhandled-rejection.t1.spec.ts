// A promise that rejects with no handler in the main process must not end the
// app: a recording or a note being processed would go with it. An uncaught
// exception still ends it (not covered here; the process state is unsafe then).
// T1, mock IPC: the rejection is raised inside the real main process.
import { test, expect } from '../fixtures/electron';

test('an unhandled promise rejection in the main process leaves the app running', async ({ launchApp }) => {
  const { app, page } = await launchApp({ mockIpc: true });
  let exited = false;
  let stderr = '';
  app.process().once('exit', () => { exited = true; });
  app.process().stderr?.on('data', (chunk) => { stderr += String(chunk); });

  await app.evaluate(() => {
    void Promise.reject(new Error('e2e: rejection nobody handles'));
    // A reason that cannot be turned into a string must not make the handler
    // itself reject.
    void Promise.reject(Object.create(null));
  });

  // Main's handler ran (it logs the rejection) ...
  await expect.poll(() => stderr).toContain('unhandled promise rejection: Error: e2e: rejection nobody handles');
  await expect.poll(() => stderr).toContain('unhandled promise rejection: Error: unhandled rejection');
  // ... and did not end the app. The old handler flushed telemetry for up to
  // about a second, then exited; wait without touching the page, which is
  // gone if the app is.
  await new Promise((resolve) => setTimeout(resolve, 2500));
  expect(exited, 'the main process exited').toBe(false);
  // Main still answers, and the window is still there.
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length)).toBe(1);
  await expect(page.locator('[data-app-ready]')).toHaveCount(1);
});
