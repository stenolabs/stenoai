import type { ElectronApplication } from '@playwright/test';
import { test, expect } from '../fixtures/electron';

function sendToWindows(app: ElectronApplication, channel: string, payload?: unknown): Promise<void> {
  return app.evaluate(({ BrowserWindow }, [name, data]) => {
    for (const window of BrowserWindow.getAllWindows()) window.webContents.send(name as string, data);
  }, [channel, payload] as const);
}

test('the quit confirmation shows on the Setup screen, which has no dialog host', async ({ launchApp }) => {
  const { app, page } = await launchApp({ mockIpc: true });

  await page.evaluate(() => {
    window.location.hash = '#/setup';
  });
  await expect(page).toHaveURL(/#\/setup$/);
  await expect(page.locator('#dialog-host')).toHaveCount(0);

  await sendToWindows(app, 'show-quit-dialog', { id: 1, type: 'processing', jobCount: 1 });

  await expect(page.getByText('Processing in progress')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Quit anyway' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await expect(page.getByText('Processing in progress')).toHaveCount(0);
});

test('a quit confirmation that main stopped waiting for does not come back on another screen', async ({ launchApp }) => {
  const { app, page } = await launchApp({ mockIpc: true });

  await page.evaluate(() => {
    window.location.hash = '#/setup';
  });
  await expect(page).toHaveURL(/#\/setup$/);

  await sendToWindows(app, 'show-quit-dialog', { id: 1, type: 'recording' });
  await expect(page.getByText('Recording in progress')).toBeVisible();

  await sendToWindows(app, 'hide-quit-dialog');
  await expect(page.getByText('Recording in progress')).toHaveCount(0);

  await page.evaluate(() => {
    window.location.hash = '#/';
  });
  await expect(page).toHaveURL(/#\/$/);
  await expect(page.locator('#dialog-host')).toHaveCount(1);
  await expect(page.getByText('Recording in progress')).toHaveCount(0);
});
