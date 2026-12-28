import { test, expect } from '../fixtures/electron';
import { writeMeetingMarkdown, writeUserConfig } from '../fixtures/user-config';
import { readFileSync, writeFileSync } from 'fs';
import path from 'path';

/**
 * T2 - the real note write handlers against files on disk. An edit that is
 * still being written when the app is told to quit reaches its file: the main
 * process counts both handlers (noteWrites.track in main.js) and holds the exit
 * until they are done (quit-hold.js). The T1 of the same name covers the editor
 * itself, on mocked handlers.
 *
 * Each case quits a second time while the first quit still waits, as the tray
 * menu allows; that must not cut the write off.
 *
 * Seam (app/main.js, unpackaged only): STENOAI_E2E_NOTE_SAVE_DELAY_MS makes the
 * handlers as slow as a storage folder that takes its time.
 */

test.beforeEach(({ userDataDir }) => {
  writeUserConfig(userDataDir, { privacy_notice_seen: true });
});

const ENV = { STENOAI_E2E_NOTE_SAVE_DELAY_MS: '1500' };

for (const kind of ['note', 'report'] as const) {
  test(`a ${kind} edit still being written at quit is in its file afterwards`, async ({ launchApp, userDataDir }) => {
    const file = writeMeetingMarkdown(userDataDir, 'slow', {
      name: 'Slow Note',
      summaryMarkdown: '## Summary\nThe text before.',
      transcript: 'Nothing to see here.',
    });
    const sidecar = path.join(path.dirname(file), 'slow_reports.json');
    writeFileSync(
      sidecar,
      JSON.stringify({
        active_report: null,
        reports: [
          {
            id: 'rep_1',
            template_id: 'tpl',
            template_name: 'Report',
            model: 'test-model',
            content: 'The text before.',
            created_at: '2026-06-19T13:00:00Z',
          },
        ],
      }),
    );
    const target = kind === 'note' ? file : sidecar;

    const { app, page } = await launchApp({ releaseHighlightsSeen: true, env: ENV });
    await page.evaluate(
      ([k, f]) => {
        const write =
          k === 'note'
            ? window.stenoai.meetings.update(f, { summary: 'Saved on the way out.' })
            : window.stenoai.meetings.updateReport(f, 'rep_1', '', 'Saved on the way out.');
        void write.catch(() => {});
      },
      [kind, file],
    );
    expect(readFileSync(target, 'utf8')).toContain('The text before.');

    const proc = app.process();
    const exited = app.waitForEvent('close');
    await app.evaluate(({ app: electronApp }) => {
      setImmediate(() => electronApp.quit());
      setTimeout(() => electronApp.quit(), 300);
    });
    await exited;

    expect(readFileSync(target, 'utf8')).toContain('Saved on the way out.');
    expect(proc.exitCode).toBe(0);
  });
}
