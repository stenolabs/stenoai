import type { ElectronApplication, Page } from '@playwright/test';
import { test, expect } from '../fixtures/electron';

/**
 * T1 - answering the quit confirmation. The real before-quit flow runs in the
 * main process; only the recording is reported by hand, so quitting has
 * something to ask about without a microphone.
 */

const quit = (app: ElectronApplication) => app.evaluate(({ app: electronApp }) => electronApp.quit());
// Resolves with the exit code; Playwright drops the process once it is gone.
const exitCode = (app: ElectronApplication) =>
  new Promise<number | null>((resolve) => { app.process().once('exit', (code) => resolve(code)); });

function reportRecording(page: Page): Promise<void> {
  return page.evaluate(() => {
    window.stenoai.recording.reportSystemAudioState(true);
  });
}

test('the quit confirmation waits for its answer for as long as it takes', async ({ launchApp }) => {
  const { app, page } = await launchApp({ mockIpc: true });
  const title = page.getByText('Recording in progress');
  await reportRecording(page);

  await quit(app);
  await expect(title).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(title).toHaveCount(0);
  expect(app.process().exitCode, 'Cancel keeps the app running').toBeNull();

  await quit(app);
  await expect(title).toBeVisible();
  // Real time on purpose: main gives a renderer 5 s to draw the dialog, and
  // that limit must not apply to the person reading it.
  await page.waitForTimeout(6_000);
  await expect(title).toBeVisible();
  // A second quit meanwhile brings back the same question, not another one.
  await quit(app);
  await expect(title).toHaveCount(1);
  await expect(title).toBeVisible();

  const code = exitCode(app);
  await page.getByRole('button', { name: 'Stop & quit' }).click();
  expect(await code).toBe(0);
});

test('a reload with the quit confirmation open does not swallow the next quit', async ({ launchApp }) => {
  const { app, page } = await launchApp({ mockIpc: true });
  const title = page.getByText('Recording in progress');
  await reportRecording(page);
  await quit(app);
  await expect(title).toBeVisible();

  await page.reload();
  await page.waitForSelector('[data-app-ready]');
  await expect(title).toHaveCount(0);

  // The question that went with the page is over, so the next quit asks anew
  // instead of being swallowed as a second one.
  await quit(app);
  await expect(title).toBeVisible();
  const code = exitCode(app);
  await page.getByRole('button', { name: 'Stop & quit' }).click();
  expect(await code).toBe(0);
});

test('a double click on one question does not answer the next', async ({ launchApp }) => {
  const { app, page } = await launchApp({ mockIpc: true });
  type Answers = { quitAnswers?: unknown[] };
  await app.evaluate(({ BrowserWindow, ipcMain }) => {
    const answers: unknown[] = ((globalThis as Answers).quitAnswers = []);
    // Main asks again as soon as it has the first answer when a recording started
    // in the meantime.
    ipcMain.on('quit-dialog-response', (event, data) => {
      if (answers.push(data) === 1) event.sender.send('show-quit-dialog', { id: 102, type: 'recording' });
    });
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.send('show-quit-dialog', { id: 101, type: 'processing', jobCount: 1 });
    }
  });

  const box = (await page.getByRole('button', { name: 'Quit anyway' }).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down({ clickCount: 1 });
  await page.mouse.up({ clickCount: 1 });
  await expect(page.getByText('Recording in progress')).toBeVisible();
  await page.mouse.down({ clickCount: 2 });
  await page.mouse.up({ clickCount: 2 });

  await page.getByRole('button', { name: 'Stop & quit' }).click();
  await expect.poll(() => app.evaluate(() => (globalThis as Answers).quitAnswers)).toEqual([
    { id: 101, confirmed: true },
    { id: 102, confirmed: true },
  ]);
});

test('closing the window with the quit confirmation open quits the app', async ({ launchApp }) => {
  // macOS keeps the app and hides the window; elsewhere closing it is a quit.
  test.skip(process.platform === 'darwin', 'closing the window does not quit on macOS');
  const { app, page } = await launchApp({ mockIpc: true });
  await reportRecording(page);
  await quit(app);
  await expect(page.getByText('Recording in progress')).toBeVisible();

  const code = exitCode(app);
  await app.evaluate(({ BrowserWindow }) => {
    for (const window of BrowserWindow.getAllWindows()) window.close();
  });
  expect(await code).toBe(0);
});
