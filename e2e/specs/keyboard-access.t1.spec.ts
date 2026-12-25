import { test, expect } from '../fixtures/electron';
import type { ElectronApplication } from '@playwright/test';

/**
 * T1 -- renderer-only, mock IPC. Controls that only worked with a mouse now
 * have a role and a keyboard path: the sidebar's Spaces header is a toggle
 * button, a note's title opens for editing on Enter, and a collapsed sidebar
 * is out of the tab order.
 */

type UpdateMeetingCall = { summaryFile: string; patch: Record<string, unknown> };

function renameCalls(app: ElectronApplication) {
  return app.evaluate(() =>
    (
      (global as unknown as { __stenoaiE2eUpdateMeetingCalls: UpdateMeetingCall[] })
        .__stenoaiE2eUpdateMeetingCalls ?? []
    ).filter((c) => c.patch && 'name' in c.patch),
  );
}

test('the Spaces group opens and closes from the keyboard', async ({ launchApp }) => {
  // An installed model, so startup does not redirect to setup mid-test.
  const { page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1' },
  });
  await page.evaluate(() => {
    window.location.hash = '#/meetings';
  });
  const toggle = page.getByRole('button', { name: 'Spaces', exact: true });
  const before = await toggle.getAttribute('aria-expanded');
  expect(before === 'true' || before === 'false').toBe(true);
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', before === 'true' ? 'false' : 'true');
  await page.keyboard.press('Space');
  await expect(toggle).toHaveAttribute('aria-expanded', before!);
  // The header's padding, outside both buttons, still toggles for the mouse.
  const header = page.locator('.sb-group-head').filter({ has: toggle });
  const box = (await header.boundingBox())!;
  await header.click({ position: { x: box.width - 4, y: box.height / 2 } });
  await expect(toggle).toHaveAttribute('aria-expanded', before === 'true' ? 'false' : 'true');
});

test('a note title is edited from the keyboard; Escape cancels', async ({ launchApp }) => {
  const { app, page } = await launchApp({ mockIpc: true, env: { STENOAI_E2E_SEED_MEETING: '1' } });
  await page.evaluate(() => {
    window.location.hash = `/meetings/${encodeURIComponent('epsilon_summary.json')}`;
  });
  const title = page.getByRole('button', { name: 'Epsilon Planning', exact: true });
  await title.focus();
  // A modified Enter or Space belongs to shortcuts, not to the title.
  const editor = page.getByTestId('meeting-detail-title').locator('[contenteditable]');
  for (const key of ['Enter', 'Space']) {
    for (const modifier of ['Control', 'Meta', 'Alt']) {
      await page.keyboard.press(`${modifier}+${key}`);
      await expect(editor).toHaveCount(0);
      await expect(title).toBeFocused();
    }
  }
  // Space opens the editor like Enter does.
  await page.keyboard.press('Space');
  await expect(editor).toHaveCount(1);
  await page.keyboard.press('Escape');
  await expect(title).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(editor).toHaveCount(1);
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('Ignored');
  await page.keyboard.press('Escape');
  // Focus returns to the title, so Tab continues from there.
  await expect(title).toBeFocused();

  // An emptied title is not saved, and focus returns to the title as well.
  await page.keyboard.press('Enter');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Delete');
  await page.keyboard.press('Enter');
  await expect(title).toBeFocused();

  await page.keyboard.press('Enter');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('Renamed by keyboard');
  await page.keyboard.press('Enter');
  await expect.poll(() => renameCalls(app)).toEqual([
    { summaryFile: 'epsilon_summary.json', patch: { name: 'Renamed by keyboard' } },
  ]);
  await expect(page.getByTestId('meeting-detail-title').locator('[role="button"]')).toBeFocused();
});

test('a collapsed sidebar takes its controls out of the tab order', async ({ launchApp }) => {
  // An installed model, so startup does not redirect to setup mid-test.
  const { page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1' },
  });
  await page.evaluate(() => {
    window.location.hash = '#/meetings';
  });
  const toggle = await page.getByRole('button', { name: 'Spaces', exact: true }).elementHandle();
  const focusable = () =>
    toggle!.evaluate((el) => {
      (el as HTMLElement).focus();
      const focused = document.activeElement === el;
      (el as HTMLElement).blur();
      return focused;
    });
  expect(await focusable()).toBe(true);
  await page.getByRole('button', { name: 'Hide sidebar' }).click();
  // Faded out, not removed: without inert, Tab would land on invisible controls.
  await expect.poll(focusable).toBe(false);
});

test('a space row has separate keyboard stops for its icon and its page', async ({ launchApp }) => {
  // An installed model, so startup does not redirect to setup mid-test.
  const { page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1', STENOAI_E2E_SEED_FOLDERS: '1' },
  });
  await page.evaluate(() => {
    window.location.hash = '#/meetings';
  });
  const folder = page.getByTestId('sidebar-folder').first();
  await folder.focus();
  await page.keyboard.press('Shift+Tab');
  await expect(page.getByRole('button', { name: 'Change icon for Sales' })).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(folder).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(folder).toHaveAttribute('aria-current', 'page');
});
