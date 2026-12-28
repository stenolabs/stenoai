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

test('closing the window asks first instead of quitting', async ({ launchApp }) => {
  // macOS keeps the app and hides the window; elsewhere closing it is a quit.
  test.skip(process.platform === 'darwin', 'closing the window does not quit on macOS');
  const { app, page } = await launchApp({ mockIpc: true });
  const title = page.getByText('Recording in progress');
  const closeWindow = () => app.evaluate(({ BrowserWindow }) => {
    for (const window of BrowserWindow.getAllWindows()) window.close();
  });
  await reportRecording(page);

  // A double-click on the X: the second close comes before the dialog is drawn.
  await app.evaluate(({ BrowserWindow }) => {
    const [window] = BrowserWindow.getAllWindows();
    window.close();
    window.close();
  });
  await expect(title).toBeVisible();
  // Closing again with the question on screen is not an answer either.
  await closeWindow();
  await expect(title).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(title).toHaveCount(0);
  expect(app.process().exitCode, 'Cancel keeps the app running').toBeNull();

  await closeWindow();
  await expect(title).toBeVisible();
  const code = exitCode(app);
  await page.getByRole('button', { name: 'Stop & quit' }).click();
  expect(await code).toBe(0);
});

test('closing the window with nothing running quits without asking', async ({ launchApp }) => {
  test.skip(process.platform === 'darwin', 'closing the window does not quit on macOS');
  const { app } = await launchApp({ mockIpc: true });
  const code = exitCode(app);
  await app.evaluate(({ BrowserWindow }) => {
    // After evaluate has answered: this close ends the app.
    setTimeout(() => BrowserWindow.getAllWindows().forEach((window) => window.close()), 50);
  });
  expect(await code).toBe(0);
});

test('a page that hangs is asked about natively, and can still be quit', async ({ launchApp }) => {
  test.setTimeout(60_000);
  const { app, page } = await launchApp({ mockIpc: true });
  type Boxes = { quitBoxes?: string[][]; quitBoxAnswer?: number };
  await app.evaluate(({ dialog }) => {
    const boxes: string[][] = ((globalThis as Boxes).quitBoxes = []);
    dialog.showMessageBox = (async (...args: unknown[]) => {
      boxes.push((args.at(-1) as { buttons: string[] }).buttons);
      return { response: (globalThis as Boxes).quitBoxAnswer ?? 0, checkboxChecked: false };
    }) as typeof dialog.showMessageBox;
  });
  await reportRecording(page);
  await page.evaluate(() => { setTimeout(() => { for (;;); }, 0); });

  const boxes = () => app.evaluate(() => (globalThis as Boxes).quitBoxes);
  await quit(app);
  await expect.poll(boxes, { timeout: 15_000 }).toEqual([['Cancel', 'Quit anyway']]);
  expect(app.process().exitCode, 'Cancel keeps the app running').toBeNull();

  await app.evaluate(() => { (globalThis as Boxes).quitBoxAnswer = 1; });
  const code = exitCode(app);
  await quit(app);
  expect(await code).toBe(0);
});
