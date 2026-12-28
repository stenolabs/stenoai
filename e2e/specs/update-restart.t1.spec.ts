import type { ElectronApplication, Page } from '@playwright/test';
import { test, expect } from '../fixtures/electron';
import { settleSetupGate } from '../fixtures/setup-gate';

/**
 * T1 - "Restart" in the update notice. The real install-update path runs in the
 * main process; only electron-updater's last step is replaced, since there is no
 * update to install.
 */

// The notice lives in the app shell, which Setup does not have.
const HOME = {
  mockIpc: true,
  releaseHighlightsSeen: true,
  env: { STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1' },
};

type Installs = { stenoInstalls?: unknown[][] };

async function announceUpdate(app: ElectronApplication, page: Page): Promise<void> {
  await settleSetupGate(page);
  await app.evaluate(({ app: electronApp, BrowserWindow }) => {
    // Resolved from the app's folder, so this is the instance main.js uses.
    const { createRequire } = process.getBuiltinModule('module');
    const { autoUpdater } = createRequire(`${electronApp.getAppPath()}/main.js`)('electron-updater');
    const seen: unknown[][] = ((globalThis as Installs).stenoInstalls = []);
    autoUpdater.quitAndInstall = (...args: unknown[]) => { seen.push(args); };
    for (const window of BrowserWindow.getAllWindows()) {
      window.webContents.send('update-downloaded', { version: '99.0.0' });
    }
  });
}

const installs = (app: ElectronApplication) =>
  app.evaluate(() => (globalThis as Installs).stenoInstalls);

test('restarting into an update asks before it ends a recording', async ({ launchApp }) => {
  const { app, page } = await launchApp(HOME);
  await announceUpdate(app, page);
  await page.evaluate(() => { window.stenoai.recording.reportSystemAudioState(true); });

  const title = page.getByText('Recording in progress');
  const restart = page.getByRole('button', { name: 'Restart', exact: true });
  // The dialog is there before the second click of a double click.
  const box = (await restart.boundingBox())!;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
  await expect(title).toBeVisible();
  await page.mouse.down({ clickCount: 2 });
  await page.mouse.up({ clickCount: 2 });
  await expect(page.getByText('Restarting will stop and save the current recording.')).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(title).toHaveCount(0);
  expect(await installs(app)).toEqual([]);

  await restart.click();
  await page.getByRole('button', { name: 'Stop & restart' }).click();
  await expect.poll(() => installs(app), { timeout: 15_000 }).toEqual([[false, true]]);
});

test('restarting into an update goes ahead at once when nothing is running', async ({ launchApp }) => {
  const { app, page } = await launchApp(HOME);
  await announceUpdate(app, page);
  await page.getByRole('button', { name: 'Restart', exact: true }).click();
  await expect.poll(() => installs(app)).toEqual([[false, true]]);
  await expect(page.locator('#dialog-host')).toHaveText('');
});

test('losing the window with the restart question open quits instead of restarting', async ({ launchApp }) => {
  // macOS keeps the app and hides the window; elsewhere closing it is a quit.
  test.skip(process.platform === 'darwin', 'closing the window does not quit on macOS');
  const { app, page } = await launchApp(HOME);
  await announceUpdate(app, page);
  await app.evaluate(({ app: electronApp }) => {
    const { createRequire } = process.getBuiltinModule('module');
    const { autoUpdater } = createRequire(`${electronApp.getAppPath()}/main.js`)('electron-updater');
    autoUpdater.quitAndInstall = () => process.exit(7);
  });
  await page.evaluate(() => { window.stenoai.recording.reportSystemAudioState(true); });
  await page.getByRole('button', { name: 'Restart', exact: true }).click();
  const restarting = page.getByText('Restarting will stop and save the current recording.');
  await expect(restarting).toBeVisible();

  // The X is not an answer: the question stays.
  await app.evaluate(({ BrowserWindow }) => {
    for (const window of BrowserWindow.getAllWindows()) window.close();
  });
  await expect(restarting).toBeVisible();

  const code = new Promise((resolve) => { app.process().once('exit', resolve); });
  await app.evaluate(({ BrowserWindow }) => {
    for (const window of BrowserWindow.getAllWindows()) window.destroy();
  });
  expect(await code).toBe(0);
});
