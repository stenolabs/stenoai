import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '../fixtures/electron';
import { writeUserConfig, CLOSED_PORT_ASR } from '../fixtures/user-config';
import type { ElectronApplication, Page } from '@playwright/test';
import { settleSetupGate } from '../fixtures/setup-gate';

/**
 * T2 — Auto-record detected meetings (#463), end to end in the real app: a
 * detected call starts recording without asking, a "Recording started" toast
 * says so, and that toast acts on its own recording only.
 *
 * Seams:
 *  - STENOAI_E2E_MIC_EVENTS=1 exposes globalThis.__stenoE2EMicEvent in main,
 *    which feeds one mic-monitor line to handleMicEvent (app/main.js). The
 *    events are what mic-monitor prints for a phone or FaceTime call.
 *  - STENOAI_E2E_CALENDAR_EVENTS points meeting detection at a JSON file of
 *    calendar events (null = no calendar), for the browser rule (#262).
 *  - fakeAudio gives the renderer a microphone to capture, so the recording
 *    really starts; a closed local ASR port and no summary keep the post-stop
 *    work local and model-free.
 */

test.skip(process.platform === 'win32', 'meeting detection needs macOS or Linux');

const CALL = { event: 'start', app_id: 'com.apple.avconferenced', app_name: 'avconferenced', pid: 4242 };
const FACETIME = { event: 'start', app_id: 'com.apple.FaceTime', app_name: 'FaceTime', pid: 5151 };
const CHROME = { event: 'start', app_id: 'com.google.Chrome.helper', app_name: 'Google Chrome Helper', pid: 6262 };

function configure(userDataDir: string) {
  writeUserConfig(userDataDir, {
    ai_provider: 'local',
    // The stopped recordings are processed, and no test reads the result.
    ...CLOSED_PORT_ASR,
    system_audio_enabled: false,
    auto_summarize_enabled: false,
    privacy_notice_seen: true,
    auto_record_meetings_enabled: true,
  });
}

const detect = (app: ElectronApplication, evt: object) =>
  app.evaluate((_electron, e) => (globalThis as any).__stenoE2EMicEvent(e), evt);

const hasRecording = (page: Page) =>
  page.evaluate(async () => Boolean((await window.stenoai.recording.getQueue()).hasRecording));

const startedToasts = async (app: ElectronApplication): Promise<Page[]> => {
  const toasts = app.windows().filter((w) => !w.isClosed() && w.url().includes('#/notification'));
  const texts = await Promise.all(toasts.map((w) => w.locator('body').innerText().catch(() => '')));
  return toasts.filter((_w, i) => texts[i].includes('Recording started'));
};

test('a detected call records without asking, leaves the view alone, and its toast opens the live note', async ({
  launchApp,
  userDataDir,
}) => {
  // The settle below alone may take 30 s on a loaded runner.
  test.setTimeout(60_000);
  configure(userDataDir);
  const { app, page } = await launchApp({ fakeAudio: true, env: { STENOAI_E2E_MIC_EVENTS: '1' } });
  // The one-shot setup redirect would change the route on its own; settle it
  // before taking the route this test expects to stay.
  await settleSetupGate(page);
  const routeBefore = await page.evaluate(() => window.location.hash);

  await detect(app, CALL);
  await expect.poll(() => hasRecording(page)).toBe(true);
  await expect.poll(async () => (await startedToasts(app)).length, { timeout: 15_000 }).toBe(1);
  const toast = (await startedToasts(app))[0];
  await expect(toast.locator('body')).toContainText('Call');

  // An unattended start does not take over the window (#579 review).
  expect(await page.evaluate(() => window.location.hash)).toBe(routeBefore);

  // A second call while this one records starts nothing and announces nothing.
  await detect(app, FACETIME);
  await page.waitForTimeout(1500);
  expect(await startedToasts(app)).toHaveLength(1);
  expect(await hasRecording(page)).toBe(true);

  // Tapping the toast is the request to see the live note.
  // It closes the toast, on Linux before Playwright has finished the click.
  await toast.getByText('Recording started').click().catch((err) => {
    if (!toast.isClosed()) throw err;
  });
  await expect.poll(() => page.evaluate(() => window.location.hash)).toBe('#/recording');

  await page.evaluate(() => window.stenoai.recording.stop());
  await expect.poll(() => hasRecording(page)).toBe(false);
});

test('a Linux call that goes on after a stop by hand does not record again', async ({ launchApp, userDataDir }) => {
  configure(userDataDir);
  const { app, page } = await launchApp({ fakeAudio: true, env: { STENOAI_E2E_MIC_EVENTS: '1' } });
  // As linux-mic-monitor.js reports it: `held` until the app leaves the mic.
  const zoom = { event: 'start', source: 'pipewire', app_id: 'zoom', app_name: 'ZOOM VoiceEngine' };
  await detect(app, { ...zoom, held: true });
  await page.waitForTimeout(1500);
  expect(await hasRecording(page)).toBe(false);

  await detect(app, zoom);
  await expect.poll(() => hasRecording(page)).toBe(true);
  await page.evaluate(() => window.stenoai.recording.stop());
  await expect.poll(() => hasRecording(page)).toBe(false);
});

test("a refused second start leaves the recording alone, the toast's Stop ends it, and a later recording by hand gets no toast", async ({
  launchApp,
  userDataDir,
}) => {
  configure(userDataDir);
  const { app, page } = await launchApp({ fakeAudio: true, env: { STENOAI_E2E_MIC_EVENTS: '1' } });
  await app.evaluate(({ ipcMain }) => {
    ipcMain.on('system-audio-recording-state', (_event: unknown, active: boolean) => {
      (globalThis as any).__captureActive = active;
    });
    (globalThis as any).__capturePhases = [];
    ipcMain.on('recording-capture-error', (_event: unknown, _message: string, _name: string, phase: string) => {
      (globalThis as any).__capturePhases.push(phase);
    });
  });

  await detect(app, CALL);
  await expect.poll(async () => (await startedToasts(app)).length, { timeout: 15_000 }).toBe(1);
  const sessionName = await page.evaluate(async () => (await window.stenoai.recording.getQueue()).sessionName);

  // A second start reaching the renderer during the recording, as a Shortcuts
  // start racing main's status check delivers it, is refused by main. It
  // reports as 'request' and leaves the running recording's state alone (#579
  // review).
  await app.evaluate(({ BrowserWindow }) => {
    const main = BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('#/notification'));
    main!.webContents.send('shortcut-start-recording', { sessionName: 'Second start' });
  });
  await expect.poll(() => app.evaluate(() => (globalThis as any).__capturePhases)).toEqual(['request']);
  expect(await hasRecording(page)).toBe(true);
  expect(await page.evaluate(async () => (await window.stenoai.recording.getQueue()).sessionName)).toBe(sessionName);

  // Stop closes the toast, on Linux before Playwright has finished the click.
  const [stopToast] = await startedToasts(app);
  await stopToast.getByRole('button', { name: 'Stop' }).click().catch((err) => {
    if (!stopToast.isClosed()) throw err;
  });
  await expect.poll(() => hasRecording(page)).toBe(false);

  // Wait for the stopped capture to finish shutting down (its last state
  // report) before starting another, as a user would.
  await expect.poll(() => app.evaluate(() => (globalThis as any).__captureActive)).toBe(false);
  await page.evaluate(() => window.stenoai.recording.start('By hand', 'manual'));
  await expect.poll(() => hasRecording(page)).toBe(true);
  await page.waitForTimeout(1500);
  expect(await startedToasts(app)).toHaveLength(0);
  await page.evaluate(() => window.stenoai.recording.stop());
});

// Record what main tells the renderer about pausing and stopping by itself,
// read back with autoRequests().
const recordAutoRequests = (app: ElectronApplication) =>
  app.evaluate(({ BrowserWindow }) => {
    const main = BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('#/notification'));
    const contents = main!.webContents;
    const send = contents.send.bind(contents);
    (globalThis as any).__autoRequests = [];
    contents.send = (channel: string, ...args: unknown[]) => {
      if (channel === 'auto-paused' || channel === 'auto-summarise-requested') {
        (globalThis as any).__autoRequests.push(channel);
      }
      return send(channel, ...args);
    };
  });

const autoRequests = (app: ElectronApplication): Promise<string[]> =>
  app.evaluate(() => (globalThis as any).__autoRequests);

test("the call releasing the mic pauses the detected recording when nobody stopped it", async ({
  launchApp,
  userDataDir,
}) => {
  // The positive control for the case below: without a stop by hand, the
  // same release does pause it after the debounce, so an empty list there
  // means the stop cleared it, not that nothing was wired.
  configure(userDataDir);
  const { app, page } = await launchApp({ fakeAudio: true, env: { STENOAI_E2E_MIC_EVENTS: '1' } });
  await recordAutoRequests(app);

  await detect(app, CALL);
  await expect.poll(() => hasRecording(page)).toBe(true);

  await detect(app, { event: 'stop', app_id: CALL.app_id, pid: CALL.pid });
  await expect.poll(() => autoRequests(app), { timeout: 10_000 }).toContain('auto-paused');
});

test('turning detection off during a detected recording still ends it with its call, and detects nothing new', async ({
  launchApp,
  userDataDir,
}) => {
  test.setTimeout(60_000);
  configure(userDataDir);
  const { app, page } = await launchApp({ fakeAudio: true, env: { STENOAI_E2E_MIC_EVENTS: '1' } });
  await recordAutoRequests(app);

  await detect(app, CALL);
  await expect.poll(() => hasRecording(page)).toBe(true);
  await page.evaluate(() => window.stenoai.settings.setAutoDetectMeetings(false));
  await detect(app, { event: 'stop', app_id: CALL.app_id, pid: CALL.pid });
  await expect.poll(() => autoRequests(app), { timeout: 10_000 }).toContain('auto-paused');
  // While it waits for the call to come back, another one is not picked up.
  await detect(app, FACETIME);
  await expect.poll(() => hasRecording(page), { timeout: 20_000 }).toBe(false);
  expect(await autoRequests(app)).toEqual(['auto-paused', 'auto-summarise-requested']);
});

test('a detected recording resumed by hand after the call ended is not stopped', async ({ launchApp, userDataDir }) => {
  test.setTimeout(60_000);
  configure(userDataDir);
  const { app, page } = await launchApp({ fakeAudio: true, env: { STENOAI_E2E_MIC_EVENTS: '1' } });
  await recordAutoRequests(app);

  await detect(app, CALL);
  await expect.poll(() => hasRecording(page)).toBe(true);
  await detect(app, { event: 'stop', app_id: CALL.app_id, pid: CALL.pid });
  const isPaused = () => page.evaluate(async () => (await window.stenoai.recording.getQueue()).isPaused);
  await expect.poll(isPaused, { timeout: 10_000 }).toBe(true);

  await page.evaluate(() => window.stenoai.recording.resume());
  // Past the 10 s after which an ended call's recording is stopped.
  await page.waitForTimeout(11_000);
  expect(await autoRequests(app)).toEqual(['auto-paused']);
  expect(await hasRecording(page)).toBe(true);
  expect(await isPaused()).toBe(false);
  await page.evaluate(() => window.stenoai.recording.stop());
  await expect.poll(() => hasRecording(page)).toBe(false);
});

test("stopping a detected call by hand ends its meeting, so the call's release does not pause anything later", async ({
  launchApp,
  userDataDir,
}) => {
  // #652: a stop by hand used to leave the auto-started session and its pause
  // timer behind, so the call releasing the mic just before the stop still
  // paused (and scheduled an auto-stop) about 3 s later.
  configure(userDataDir);
  const { app, page } = await launchApp({ fakeAudio: true, env: { STENOAI_E2E_MIC_EVENTS: '1' } });
  await recordAutoRequests(app);

  await detect(app, CALL);
  await expect.poll(() => hasRecording(page)).toBe(true);

  await detect(app, { event: 'stop', app_id: CALL.app_id, pid: CALL.pid });
  await page.evaluate(() => window.stenoai.recording.stop());
  await expect.poll(() => hasRecording(page)).toBe(false);

  await page.waitForTimeout(4500);
  expect(await autoRequests(app)).toEqual([]);
});

test('a browser using the mic with no calendar event is not a meeting', async ({ launchApp, userDataDir }) => {
  // #262: dictation, voice search or any WebRTC site opens the mic through the
  // browser too. With no calendar connected there is no running event, so
  // nothing starts; a native meeting app right after still does.
  configure(userDataDir);
  const { app, page } = await launchApp({ fakeAudio: true, env: { STENOAI_E2E_MIC_EVENTS: '1' } });

  await detect(app, CHROME);
  await page.waitForTimeout(1500);
  expect(await hasRecording(page)).toBe(false);
  expect(await startedToasts(app)).toHaveLength(0);

  await detect(app, FACETIME);
  await expect.poll(() => hasRecording(page)).toBe(true);

  await page.evaluate(() => window.stenoai.recording.stop());
  await expect.poll(() => hasRecording(page)).toBe(false);
});

function writeCalendar(userDataDir: string, events: object[] | null): string {
  const file = path.join(userDataDir, 'e2e-calendar.json');
  fs.writeFileSync(file, JSON.stringify(events));
  return file;
}

const calendarEvent = (startOffsetMs: number, durationMs: number) => ({
  id: 'e2e-event',
  title: 'Design review',
  start: new Date(Date.now() + startOffsetMs).toISOString(),
  end: new Date(Date.now() + startOffsetMs + durationMs).toISOString(),
});

test('a browser counts once its calendar event is running, not before', async ({ launchApp, userDataDir }) => {
  // #262: no calendar at first, so Chrome's mic start is ignored without
  // claiming the debounce; once an event is running, the next start from the
  // same browser records.
  configure(userDataDir);
  const calendar = writeCalendar(userDataDir, null);
  const { app, page } = await launchApp({
    fakeAudio: true,
    env: { STENOAI_E2E_MIC_EVENTS: '1', STENOAI_E2E_CALENDAR_EVENTS: calendar },
  });

  await detect(app, CHROME);
  await page.waitForTimeout(1500);
  expect(await hasRecording(page)).toBe(false);

  writeCalendar(userDataDir, [calendarEvent(-60_000, 30 * 60_000)]);
  await detect(app, CHROME);
  await expect.poll(() => hasRecording(page)).toBe(true);

  await page.evaluate(() => window.stenoai.recording.stop());
  await expect.poll(() => hasRecording(page)).toBe(false);
});

test('a browser does not count in the minutes before its event starts', async ({ launchApp, userDataDir }) => {
  // The early grace that names a recording after an upcoming event does not
  // make a browser's mic a meeting.
  configure(userDataDir);
  const calendar = writeCalendar(userDataDir, [calendarEvent(4 * 60_000, 30 * 60_000)]);
  const { app, page } = await launchApp({
    fakeAudio: true,
    env: { STENOAI_E2E_MIC_EVENTS: '1', STENOAI_E2E_CALENDAR_EVENTS: calendar },
  });

  await detect(app, CHROME);
  await page.waitForTimeout(1500);
  expect(await hasRecording(page)).toBe(false);
  expect(await startedToasts(app)).toHaveLength(0);
});

test('a browser that joined just before its event is picked up when the event starts', async ({
  launchApp,
  userDataDir,
}) => {
  // Joining a minute early is the usual case, and the mic is already open
  // when the event starts, so no second start ever comes: the first one is
  // looked at again at the event's start.
  configure(userDataDir);
  const calendar = writeCalendar(userDataDir, null);
  const { app, page } = await launchApp({
    fakeAudio: true,
    env: { STENOAI_E2E_MIC_EVENTS: '1', STENOAI_E2E_CALENDAR_EVENTS: calendar },
  });

  // Written after launch, so the few seconds to the start are not used up by it.
  writeCalendar(userDataDir, [calendarEvent(6_000, 30 * 60_000)]);
  await detect(app, CHROME);
  await page.waitForTimeout(1500);
  expect(await hasRecording(page)).toBe(false);

  await expect.poll(() => hasRecording(page), { timeout: 20_000 }).toBe(true);

  await page.evaluate(() => window.stenoai.recording.stop());
  await expect.poll(() => hasRecording(page)).toBe(false);
});

test('a browser that released the mic before its event starts is not picked up', async ({
  launchApp,
  userDataDir,
}) => {
  configure(userDataDir);
  const calendar = writeCalendar(userDataDir, null);
  const { app, page } = await launchApp({
    fakeAudio: true,
    env: { STENOAI_E2E_MIC_EVENTS: '1', STENOAI_E2E_CALENDAR_EVENTS: calendar },
  });

  writeCalendar(userDataDir, [calendarEvent(8_000, 30 * 60_000)]);
  await detect(app, CHROME);
  await detect(app, { event: 'stop', app_id: CHROME.app_id, pid: CHROME.pid });
  await page.waitForTimeout(12_000);
  expect(await hasRecording(page)).toBe(false);
  expect(await startedToasts(app)).toHaveLength(0);
});

test('a browser meeting resumes after a short mic drop even when the calendar no longer lists it', async ({
  launchApp,
  userDataDir,
}) => {
  // A device switch releases and reopens the mic. The recording was started in
  // a known event, so it resumes without asking the calendar again: a lookup
  // that fails, or one made after the scheduled end, must not end the recording.
  test.setTimeout(90_000);
  configure(userDataDir);
  const calendar = writeCalendar(userDataDir, [calendarEvent(-60_000, 30 * 60_000)]);
  const { app, page } = await launchApp({
    fakeAudio: true,
    env: { STENOAI_E2E_MIC_EVENTS: '1', STENOAI_E2E_CALENDAR_EVENTS: calendar },
  });
  await app.evaluate(({ BrowserWindow }) => {
    const main = BrowserWindow.getAllWindows().find((w) => !w.webContents.getURL().includes('#/notification'));
    const contents = main!.webContents;
    const send = contents.send.bind(contents);
    (globalThis as any).__autoRequests = [];
    contents.send = (channel: string, ...args: unknown[]) => {
      if (channel.startsWith('auto-') && channel !== 'auto-record-requested') {
        (globalThis as any).__autoRequests.push(channel);
      }
      return send(channel, ...args);
    };
  });
  const requests = () => app.evaluate(() => (globalThis as any).__autoRequests as string[]);

  await detect(app, CHROME);
  await expect.poll(() => hasRecording(page)).toBe(true);

  // The calendar stops listing the event; the mic drops and comes back.
  writeCalendar(userDataDir, []);
  await detect(app, { event: 'stop', app_id: CHROME.app_id, pid: CHROME.pid });
  await expect.poll(requests, { timeout: 10_000 }).toContain('auto-paused');
  await detect(app, CHROME);
  await expect.poll(requests).toContain('auto-resumed');

  // Past the auto-stop grace: the recording is still running.
  await page.waitForTimeout(12_000);
  expect(await requests()).not.toContain('auto-summarise-requested');
  expect(await hasRecording(page)).toBe(true);

  await page.evaluate(() => window.stenoai.recording.stop());
  await expect.poll(() => hasRecording(page)).toBe(false);
});
