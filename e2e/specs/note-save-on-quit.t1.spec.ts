import { test, expect } from '../fixtures/electron';
import { mainWindow } from '../fixtures/main-window';
import { existsSync, readFileSync } from 'fs';
import path from 'path';

/**
 * T1 - renderer + mock IPC. What was typed into a note just before the app
 * goes is still saved: the editor writes it as its window closes, and the main
 * process holds the exit until that write has finished (note-write-drain.js).
 * Without that, a storage folder that answers slowly loses the last edit.
 *
 * Covers quitting and closing the window. On macOS closing the window leaves
 * the app running, so only the quit case runs there.
 *
 * Seams (app/e2e-mock-ipc.js): STENOAI_E2E_SEED_MEETING + STENOAI_E2E_EDIT_MARKDOWN
 * seed the note; STENOAI_E2E_NOTE_SAVE_DELAY_MS makes the mocked note write
 * slow; STENOAI_E2E_NOTE_SAVE_LOG receives one line per finished write, read
 * after the app has exited.
 */

const SUMMARY_FILE = 'epsilon_summary.md';
const TYPED = ' Typed just before leaving.';

for (const how of ['quit', 'close'] as const) {
  test(`an edit typed right before a ${how} is saved, also when the write is slow`, async ({
    launchApp,
    userDataDir,
  }) => {
    test.skip(how === 'close' && process.platform === 'darwin', 'closing the window does not quit on macOS');
    const log = path.join(userDataDir, 'note-saves.jsonl');
    const { app, page } = await launchApp({
      mockIpc: true,
      env: {
        STENOAI_E2E_SEED_MEETING: '1',
        STENOAI_E2E_EDIT_MARKDOWN: '1',
        STENOAI_E2E_NOTE_SAVE_DELAY_MS: '400',
        STENOAI_E2E_NOTE_SAVE_LOG: log,
      },
    });
    await page.evaluate((f) => {
      window.location.hash = `#/meetings/${encodeURIComponent(f)}`;
    }, SUMMARY_FILE);
    await expect(page.getByTestId('meeting-detail')).toBeVisible();

    const summary = page.getByRole('textbox', { name: 'Summary', exact: true });
    await summary.click();
    await summary.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(el.value.length, el.value.length));
    await page.keyboard.type(TYPED);

    // Leave before the editor's own debounce has saved anything.
    expect(existsSync(log)).toBe(false);
    const exited = app.waitForEvent('close');
    if (how === 'quit') {
      await app.evaluate(({ app: electronApp }) => {
        setImmediate(() => electronApp.quit());
      });
    } else {
      await (await mainWindow(app)).evaluate((win) => {
        setImmediate(() => win.close());
      });
    }
    await exited;

    expect(existsSync(log)).toBe(true);
    const saves = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(saves).toHaveLength(1);
    expect(saves[0].summaryFile).toBe(SUMMARY_FILE);
    expect(saves[0].patch.summary).toContain(TYPED.trim());
  });
}
