import type { ElectronApplication, Page } from '@playwright/test';
import { test, expect } from '../fixtures/electron';
import { readFileSync } from 'node:fs';
import { settleSetupGate } from '../fixtures/setup-gate';
import { writeMeetingMarkdown, writeUserConfig } from '../fixtures/user-config';

/**
 * T2 - the notification for a recording that ended without notes, in the real
 * main-process toast. After a failed summary it says so, and a click opens the
 * note without starting another attempt. After "Set up notes later" it offers
 * no "Summarise", which could only fail; with a provider that can write notes
 * it does. Model-free.
 */

const toasts = (app: ElectronApplication): Page[] =>
  app.windows().filter((w) => !w.isClosed() && w.url().includes('#/notification'));
const toastText = async (app: ElectronApplication) =>
  (await Promise.all(toasts(app).map((w) => w.locator('body').innerText().catch(() => '')))).join('\n');

async function clickToast(app: ElectronApplication, text: string) {
  // The window can be gone before Playwright hears back from the click.
  await toasts(app)[0].getByText(text).first().click({ force: true }).catch((error: Error) => {
    if (!error.message.includes('has been closed')) throw error;
  });
}

for (const [name, config, show, expected] of [
  ['a failed summary', {}, 'failed', 'Notes weren’t generated'],
  ['"Set up notes later"', { summaries_deferred: true }, 'transcript', 'Transcript ready'],
] as const) {
  test(`after ${name} a click only opens the note`, async ({ launchApp, userDataDir }) => {
    writeUserConfig(userDataDir, { ai_provider: 'local', privacy_notice_seen: true, ...config });
    const note = writeMeetingMarkdown(userDataDir, 'weekly', {
      name: 'Weekly', summaryMarkdown: '', transcript: 'We ship on Friday.', frontmatter: { notes_generated: false },
    });
    const before = readFileSync(note, 'utf8');
    const { app, page } = await launchApp({ releaseHighlightsSeen: true });
    await settleSetupGate(page);
    await page.evaluate(() => {
      const w = window as unknown as { __asked: number; stenoai: { on: { generateNotesRequested: (cb: () => void) => void } } };
      w.__asked = 0;
      w.stenoai.on.generateNotesRequested(() => { w.__asked += 1; });
      window.location.hash = '#/settings';
    });
    const shown = await page.evaluate(([file, kind]) => kind === 'failed'
      ? window.stenoai.settings.showNoteReadyNotification({ title: 'Weekly', summaryFile: file, summaryFailed: true })
      : window.stenoai.settings.showTranscriptReadyNotification({ title: 'Weekly', summaryFile: file, name: 'Weekly' }),
    [note, show] as const);
    expect(shown.success).toBe(true);
    await expect.poll(() => toastText(app)).toContain(expected);
    expect(await toastText(app)).not.toContain('Summarise');

    await clickToast(app, expected);
    await expect(page).toHaveURL(new RegExp(`#/meetings/${encodeURIComponent(note).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    await page.waitForTimeout(500);
    expect(await page.evaluate(() => (window as unknown as { __asked: number }).__asked)).toBe(0);
    expect(readFileSync(note, 'utf8')).toBe(before);
  });
}

test('with another provider "Summarise" stays, also after "Set up notes later"', async ({ launchApp, userDataDir }) => {
  writeUserConfig(userDataDir, { ai_provider: 'cloud', summaries_deferred: true, privacy_notice_seen: true });
  const { app, page } = await launchApp({ releaseHighlightsSeen: true });
  await settleSetupGate(page);
  await page.evaluate(() => window.stenoai.settings.showTranscriptReadyNotification({ title: 'Weekly', summaryFile: 'weekly_summary.md', name: 'Weekly' }));
  await expect.poll(() => toastText(app)).toContain('Summarise "Weekly"?');
});
