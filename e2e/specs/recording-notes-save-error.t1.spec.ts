import { test, expect } from '../fixtures/electron';
import { emitMainEvent } from '../fixtures/notifications';

/**
 * T1 - renderer-only, mock IPC. My notes on the recording page are saved a
 * moment after typing (useLiveMeeting). When that save fails the page says so
 * under the field, keeps the text, and "Try again" writes it once more; the
 * warning goes once a save lands. The mock `save-meeting-notes` fails while
 * `__mockNotesSaveFails` is set in the main process (app/e2e-mock-ipc.js).
 */

const PILL_ENV = { STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1' };
type Saves = { __mockNotesSaves?: string[]; __mockNotesSaveFails?: boolean };

test('a failed notes save on the recording page is shown and can be retried', async ({ launchApp }) => {
  const { app, page } = await launchApp({ mockIpc: true, fakeAudio: true, env: PILL_ENV });
  await app.evaluate(() => { (globalThis as Saves).__mockNotesSaveFails = true; });

  await emitMainEvent(app, 'auto-record-requested', { sessionName: 'Note', appName: 'DevMeeting' });
  await expect(page.getByTestId('recording-page')).toBeVisible();

  const notes = page.getByRole('textbox', { name: 'My notes' });
  await notes.fill('Ship on Friday');
  const alert = page.getByRole('alert').filter({ hasText: 'Your notes could not be saved' });
  await expect(alert).toBeVisible();
  await expect(notes).toHaveValue('Ship on Friday');
  await expect(notes).toHaveAttribute('aria-describedby', /.+/);

  await app.evaluate(() => { (globalThis as Saves).__mockNotesSaveFails = false; });
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(alert).toHaveCount(0);
  const saves = await app.evaluate(() => (globalThis as Saves).__mockNotesSaves);
  expect(saves?.at(-1)).toBe('Ship on Friday');
  await expect(notes).toHaveValue('Ship on Friday');
});
