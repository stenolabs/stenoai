import { test, expect } from '../fixtures/electron';

/**
 * T1 - renderer-only, mock IPC. While the chosen storage folder is not there
 * (a drive or share not connected), a notice says so with "Try again" and
 * "Choose another location"; Try again asks once more and the notice goes
 * once the folder is back. The mock `get-storage-status` reports the folder
 * named in STENOAI_E2E_MOCK_STORAGE_UNREACHABLE as missing until
 * `__mockStorageReachable` is set in the main process (app/e2e-mock-ipc.js).
 * The check itself (main.js unreachableStorageLocation, config.py
 * storage_location_reachable) is covered by storage-unreachable.test.js and
 * tests/test_storage_unreachable.py.
 */

const FOLDER = '/Volumes/Notes/Steno';

test('a missing storage folder is reported, with Try again and Choose another location', async ({ launchApp }) => {
  const { app, page } = await launchApp({ mockIpc: true, env: { STENOAI_E2E_MOCK_STORAGE_UNREACHABLE: FOLDER } });
  const notice = page.getByTestId('storage-unreachable');
  await expect(notice).toBeVisible();
  await expect(notice.getByText('Storage location not reachable')).toBeVisible();
  await expect(notice.getByText(FOLDER, { exact: false })).toBeVisible();

  // Still missing: Try again keeps the notice.
  await notice.getByRole('button', { name: 'Try again' }).click();
  await expect(notice).toBeVisible();

  // Settings, where another location is chosen, stays clear of the notice.
  await notice.getByRole('button', { name: 'Choose another location' }).click();
  await expect(page).toHaveURL(/#\/settings\?tab=advanced/);
  await expect(notice).toHaveCount(0);
  await page.evaluate(() => { window.location.hash = '/'; });
  await expect(notice).toBeVisible();

  // The drive is back.
  await app.evaluate(() => { (globalThis as { __mockStorageReachable?: boolean }).__mockStorageReachable = true; });
  await notice.getByRole('button', { name: 'Try again' }).click();
  await expect(notice).toHaveCount(0);
});

test('no notice while the storage folder is there', async ({ launchApp }) => {
  const { page } = await launchApp({ mockIpc: true });
  await expect(page.getByTestId('storage-unreachable')).toHaveCount(0);
});
