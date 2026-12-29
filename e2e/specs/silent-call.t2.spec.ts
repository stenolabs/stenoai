import fs from 'node:fs';
import path from 'node:path';
import type { ElectronApplication, Page } from '@playwright/test';
import { test, expect } from '../fixtures/electron';
import { writeUserConfig, CLOSED_PORT_ASR } from '../fixtures/user-config';

/**
 * T2 — a call is recorded, but nothing of it is heard (#694): Steno says so while
 * the recording runs. The renderer reports what it hears on macOS; here the spec
 * reports it, three minutes at once. How the time is counted is covered by
 * app/silent-call.test.js.
 *
 * STENOAI_E2E_MIC_EVENTS=1 plays the mic events of a call, as in auto-record.t2.
 */

test.skip(process.platform === 'win32', 'meeting detection needs macOS or Linux');

const mic = (app: ElectronApplication, event: 'start' | 'stop', app_id: string) =>
  app.evaluate((_electron, e) => (globalThis as any).__stenoE2EMicEvent(e), { event, app_id, app_name: app_id, pid: 4242 });
const recordingId = (page: Page) =>
  page.evaluate(async () => (await window.stenoai.recording.getQueue()).recordingId);
const hear = async (page: Page, heard: boolean, ms = 180_000) => {
  const id = (await recordingId(page))!;
  await page.evaluate(([i, h, m]) => window.stenoai.recording.reportSystemAudioHeard(i as string, m as number, h as boolean), [id, heard, ms]);
};
const notices = async (app: ElectronApplication) => {
  const toasts = app.windows().filter((w) => !w.isClosed() && w.url().includes('#/notification'));
  const texts = await Promise.all(toasts.map((w) => w.locator('body').innerText().catch(() => '')));
  return texts.filter((t) => t.includes('No sound from the call yet')).length;
};

const configure = (userDataDir: string) => writeUserConfig(userDataDir, {
  ai_provider: 'local',
  ...CLOSED_PORT_ASR,
  system_audio_enabled: false,
  auto_summarize_enabled: false,
  privacy_notice_seen: true,
});

test('a call nothing is heard of is reported, and only a call', async ({ launchApp, userDataDir }) => {
  test.setTimeout(60_000);
  configure(userDataDir);
  const { app, page } = await launchApp({ fakeAudio: true, env: { STENOAI_E2E_MIC_EVENTS: '1' } });
  const logged = () => {
    const file = path.join(userDataDir, 'logs', 'processing.log');
    return fs.readFileSync(file, 'utf8').split('nothing heard of the call yet').length - 1;
  };
  const record = async () => {
    await page.evaluate(() => window.stenoai.recording.start('Silent call'));
    await expect.poll(() => recordingId(page)).toBeTruthy();
  };
  const stop = async () => {
    await page.evaluate(() => window.stenoai.recording.stop());
    await expect.poll(() => recordingId(page)).toBeFalsy();
  };

  // A note to self, and a voice memo.
  await record();
  await hear(page, false);
  await mic(app, 'start', 'com.apple.VoiceMemos');
  await hear(page, false);
  await mic(app, 'stop', 'com.apple.VoiceMemos');
  await page.waitForTimeout(500);
  expect(logged()).toBe(0);

  // Nor does the silence of a pause count.
  await mic(app, 'start', 'us.zoom.xos');
  await page.evaluate(() => window.stenoai.recording.pause());
  await hear(page, false);
  await page.waitForTimeout(500);
  expect(logged()).toBe(0);
  await page.evaluate(() => window.stenoai.recording.resume());

  await hear(page, false);
  await expect.poll(logged).toBe(1);
  await expect.poll(() => notices(app), { timeout: 15_000 }).toBe(1);
  await stop();
  await expect.poll(() => notices(app)).toBe(0);

  // The others were heard once: they may be quiet from then on.
  await record();
  await hear(page, true);
  await hear(page, false);
  await hear(page, false);
  await page.waitForTimeout(500);
  expect(logged()).toBe(1);
  await stop();
});

test('a browser is a call only during a calendar event', async ({ launchApp, userDataDir }) => {
  test.setTimeout(60_000);
  configure(userDataDir);
  const calendar = path.join(userDataDir, 'e2e-calendar.json');
  fs.writeFileSync(calendar, 'null');
  const { app, page } = await launchApp({
    fakeAudio: true,
    env: { STENOAI_E2E_MIC_EVENTS: '1', STENOAI_E2E_CALENDAR_EVENTS: calendar },
  });
  const logged = () => fs.readFileSync(path.join(userDataDir, 'logs', 'processing.log'), 'utf8')
    .includes('nothing heard of the call yet');

  // Neither the silence nor the sound of a dictation says anything about a call.
  await mic(app, 'start', 'com.google.Chrome.helper');
  await page.evaluate(() => window.stenoai.recording.start('Browser'));
  await expect.poll(() => recordingId(page)).toBeTruthy();
  await hear(page, false, 500); // looks up the calendar
  await page.waitForTimeout(500);
  for (const heard of [false, false, true]) {
    await hear(page, heard);
    await page.waitForTimeout(300);
  }
  expect(logged()).toBe(false);

  const at = (ms: number) => new Date(Date.now() + ms).toISOString();
  fs.writeFileSync(calendar, JSON.stringify([
    { id: 'e2e-event', title: 'Weekly', start: at(-60_000), end: at(30 * 60_000) },
  ]));
  await expect.poll(async () => { await hear(page, false); return logged(); }).toBe(true);

  await page.evaluate(() => window.stenoai.recording.stop());
  await expect.poll(() => recordingId(page)).toBeFalsy();
});
