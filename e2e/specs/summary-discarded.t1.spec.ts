import { test, expect } from '../fixtures/electron';
import type { ElectronApplication } from '@playwright/test';

/**
 * T1 - a summary the model cut off at its length limit disappears from the
 * screen at once, while the job goes on (it may still write a template report).
 * Mock IPC; the events are sent as main sends them. The backend half is in
 * tests/test_summary_truncation.py, main's in app/summary-discarded.test.js.
 */

const NOTE = 'processing_summary.md';

function emit(app: ElectronApplication, channel: string, payload: unknown) {
  return app.evaluate(
    ({ BrowserWindow }, arg) => {
      BrowserWindow.getAllWindows()[0].webContents.send(arg.channel, arg.payload);
    },
    { channel, payload },
  );
}

test('the processing screen drops the cut-off text and stays busy', async ({ launchApp }) => {
  const { app, page } = await launchApp({ mockIpc: true, fakeAudio: true });
  await page.evaluate(() => window.stenoai.recording.start('test-session'));
  await page.evaluate(() => {
    window.location.hash = '/meetings/processing';
  });
  await expect(page.getByRole('heading', { name: 'test-session' })).toBeVisible();

  await emit(app, 'summary-chunk', { chunk: '## Summary\n\nHalf a sent', sessionName: 'test-session' });
  await expect(page.getByText('Half a sent')).toBeVisible();
  // Another note's event must not touch this screen.
  await emit(app, 'summary-discarded', { sessionName: 'test-session', summaryFile: '/out/other_summary.md' });
  await expect(page.getByText('Half a sent')).toBeVisible();
  // The last chunk is still in the 50 ms buffer when the event arrives: it
  // must not come back with the next flush.
  await app.evaluate(({ BrowserWindow }) => {
    const { webContents } = BrowserWindow.getAllWindows()[0];
    webContents.send('summary-chunk', { chunk: ' LATE', sessionName: 'test-session' });
    webContents.send('summary-discarded', { sessionName: 'test-session' });
  });
  await expect(page.getByText('Half a sent')).toHaveCount(0);
  await page.waitForTimeout(200);
  await expect(page.getByText('LATE')).toHaveCount(0);
  await expect(page.getByTestId('processing-stage-label')).toHaveAttribute('data-stage', 'summarizing');
});

test('a note drops the cut-off text, stays busy, and does not show it again when reopened', async ({
  launchApp,
}) => {
  const { app, page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1', STENOAI_E2E_SEED_PROCESSING_NOTE: '1' },
  });
  const open = (hash: string) => page.evaluate((h) => { window.location.hash = h; }, hash);
  // What the instant note shows while nothing streams.
  const waiting = page.getByTestId('note-processing');
  const half = page.getByText('Half a sent');
  const busy = page.getByText('Generating notes', { exact: true });

  await open(`#/meetings/${NOTE}`);
  await expect(waiting).toBeVisible();
  const chunk = { chunk: '## Summary\n\nHalf a sent', sessionName: 'x', summaryFile: NOTE };
  await emit(app, 'summary-chunk', chunk);
  await expect(half).toBeVisible();
  await emit(app, 'summary-discarded', { sessionName: 'x', summaryFile: NOTE });
  await expect(half).toHaveCount(0);
  await expect(busy).toBeVisible();
  // Not released: the note itself only comes back when the job completes.
  await expect(waiting).toHaveCount(0);

  // The event arrives while the note is closed.
  await emit(app, 'summary-chunk', chunk);
  await expect(half).toBeVisible();
  await open('#/settings');
  await expect(busy).toHaveCount(0);
  await emit(app, 'summary-discarded', { sessionName: 'x', summaryFile: NOTE });
  await open(`#/meetings/${NOTE}`);
  await expect(busy).toBeVisible();
  await expect(waiting).toHaveCount(0);
  await expect(half).toHaveCount(0);

  await emit(app, 'processing-complete', { success: true, sessionName: 'x', summaryFile: NOTE });
  await expect(waiting).toBeVisible();
});
