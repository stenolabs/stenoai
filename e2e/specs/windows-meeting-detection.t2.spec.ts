import { test, expect } from '../fixtures/electron';
import { writeUserConfig } from '../fixtures/user-config';
import { readFileSync, writeFileSync } from 'fs';
import path from 'path';
import type { ElectronApplication, Page } from '@playwright/test';

// Model-free Windows T2: preference persistence, browser calendar gating,
// consent, mute/end lifecycle, native PID handoff and cancelled-quit continuity.
// Uses isolated real-backend profiles, injected Core Audio snapshots, capture-only
// mode and accelerated timings gated to explicit unpackaged Windows E2E runs.
test.skip(process.platform !== 'win32', 'Windows Core Audio detection integration');
const env = { STENOAI_E2E_MIC_EVENTS: '1', STENOAI_E2E_WINDOWS_MEETING_FAST: '1', STENOAI_E2E_CAPTURE_ONLY: '1' };
const rows = (process: string, pid = 4242) => ['capture', 'render'].map(direction => ({ pid, process, direction, active: true }));
const send = (app: ElectronApplication, sessions: object[]) => app.evaluate((_electron, sessions) =>
  (globalThis as any).__stenoE2EMicEvent({ schemaVersion: 1, type: 'snapshot', healthy: true, endpoints: 2, sessions }), sessions);
async function detect(app: ElectronApplication, sessions: object[]) {
  await send(app, sessions);
  // Unpackaged E2E uses a 100ms debounce; fake-clock unit tests cover 4s/60s.
  await new Promise(r => setTimeout(r, 150));
  await send(app, sessions);
}
const recording = (page: Page) => page.evaluate(async () => Boolean((await window.stenoai.recording.getQueue()).hasRecording));
function configure(dir: string, auto = false) {
  writeUserConfig(dir, { ai_provider: 'local', transcription_engine: 'whisper', system_audio_enabled: false,
    auto_summarize_enabled: false, privacy_notice_seen: true, auto_record_meetings_enabled: auto,
    auto_detect_meetings_enabled: true });
}

test('Windows uses existing preferences and exposes no development controls', async ({ launchApp, userDataDir }) => {
  configure(userDataDir);
  const { page } = await launchApp({ fakeAudio: true, releaseHighlightsSeen: true, env });
  await page.evaluate(() => { window.location.hash = '#/settings?tab=general'; });
  await expect(page.getByText('Auto-detected meetings', { exact: true })).toBeVisible();
  await expect(page.getByText('Auto-record detected meetings', { exact: true })).toBeVisible();
  expect((await page.evaluate(() => window.stenoai.settings.setAutoDetectMeetings(false))).success).toBe(true);
  expect(JSON.parse(readFileSync(path.join(userDataDir, 'config.json'), 'utf8')).auto_detect_meetings_enabled).toBe(false);
  expect((await page.evaluate(() => window.stenoai.settings.setAutoDetectMeetings(true))).success).toBe(true);
  expect((await page.evaluate(() => window.stenoai.settings.setAutoRecordMeetings(false))).success).toBe(true);
  expect(JSON.parse(readFileSync(path.join(userDataDir, 'config.json'), 'utf8')).auto_record_meetings_enabled).toBe(false);
  expect(await page.evaluate(() => 'windowsMeetingTest' in window.stenoai.settings)).toBe(false);
  expect(await page.evaluate(() => 'windowsMeetingDiagnostics' in window.stenoai.settings)).toBe(false);
  const expired = await page.evaluate(() => window.stenoai.recording.start('Synthetic expired request', 'notification_click', undefined, 'expired-meeting-token'));
  expect(expired.cancelled).toBe(true);
  await expect(page.getByRole('button', { name: 'Run safe simulation' })).toHaveCount(0);
  expect(await recording(page)).toBe(false);
});

test('native protocol requires consent by default; browser playback never offers recording', async ({ launchApp, userDataDir }) => {
  configure(userDataDir);
  const { app, page } = await launchApp({ fakeAudio: true, env });
  await detect(app, rows('chrome.exe').filter(s => s.direction === 'render'));
  expect(await recording(page)).toBe(false);
  expect(app.windows().filter(w => w.url().includes('#/notification'))).toHaveLength(0);
  await detect(app, rows('msteamsvdi.exe'));
  await expect.poll(async () => app.windows().filter(w => w.url().includes('#/notification')).length).toBe(1);
  expect(await recording(page)).toBe(false);
  const toast = app.windows().find(w => w.url().includes('#/notification'))!;
  await expect(toast.locator('body')).toContainText('Teams VDI');
  await toast.getByRole('button', { name: 'Take Notes' }).click().catch(error => {
    // The notification now closes as soon as its action is delivered.
    // Recording state below still proves that the action actually succeeded.
    if (!toast.isClosed()) throw error;
  });
  await expect.poll(() => recording(page)).toBe(true);
  await page.evaluate(() => window.stenoai.recording.stop());
});

test('opted-in auto-record survives mute and a native PID handoff; sustained end finalizes', async ({ launchApp, userDataDir }) => {
  configure(userDataDir, true);
  const { app, page } = await launchApp({ fakeAudio: true, env });
  await page.evaluate(() => {
    (window as any).__windowsLifecycleLogs = [];
    window.stenoai.on.debugLog(message => {
      if (message.startsWith('[auto-detect]')) (window as any).__windowsLifecycleLogs.push(message);
    });
  });
  await detect(app, rows('hdxrtcengine.exe'));
  await expect.poll(() => recording(page)).toBe(true);
  // Cancelling the real quit dialog must preserve end detection.
  await app.evaluate(({ app }) => app.quit());
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(await recording(page)).toBe(true);
  for (let i = 0; i < 3; ++i) {
    await send(app, rows('hdxrtcengine.exe').filter(s => s.direction === 'render'));
    await page.waitForTimeout(100);
  }
  expect(await recording(page)).toBe(true);
  await detect(app, rows('hdxrtcengine.exe', 4343));
  // The old PID must finish its healthy end window without stopping the
  // recording while the replacement independently holds duplex sessions.
  for (let i = 0; i < 8; ++i) { await send(app, rows('hdxrtcengine.exe', 4343)); await page.waitForTimeout(100); }
  await expect.poll(() => page.evaluate(() => (window as any).__windowsLifecycleLogs.includes('[auto-detect] continuing meeting after audio process change'))).toBe(true);
  expect(await recording(page), JSON.stringify(await page.evaluate(() => (window as any).__windowsLifecycleLogs))).toBe(true);
  // Exercise the healthy end window with the unpackaged E2E timing override.
  for (let i = 0; i < 8; ++i) { await send(app, []); await page.waitForTimeout(100); }
  await expect.poll(() => recording(page), { timeout: 20000 }).toBe(false);
});

for (const route of ['settings', 'config-file']) test(`turning detection off via ${route} still ends the owned recording`, async ({ launchApp, userDataDir }) => {
  configure(userDataDir, true);
  const { app, page } = await launchApp({ fakeAudio: true, env });
  await detect(app, rows('hdxrtcengine.exe'));
  await expect.poll(() => recording(page)).toBe(true);
  if (route === 'settings') {
    expect((await page.evaluate(() => window.stenoai.settings.setAutoDetectMeetings(false))).success).toBe(true);
  } else {
    writeUserConfig(userDataDir, { auto_detect_meetings_enabled: false });
    // Exercise the real watchFile poll rather than another settings IPC write.
    await expect.poll(() => app.evaluate(() => (globalThis as any).__stenoE2EWindowsDetectionEnabled()),
      { timeout: 10000 }).toBe(false);
  }
  await detect(app, [...rows('hdxrtcengine.exe').filter(s => s.direction === 'render'), ...rows('zoom.exe', 4343)]);
  expect(await recording(page)).toBe(true);
  for (let i = 0; i < 8; ++i) { await send(app, rows('zoom.exe', 4343)); await page.waitForTimeout(100); }
  await expect.poll(() => recording(page), { timeout: 20000 }).toBe(false);
  await detect(app, rows('zoom.exe', 4343));
  expect(await recording(page)).toBe(false);
});

test('Windows browser duplex prompts only inside a calendar event', async ({ launchApp, userDataDir }) => {
  configure(userDataDir, true);
  const calendar = path.join(userDataDir, 'e2e-calendar.json');
  writeFileSync(calendar, 'null');
  const { app, page } = await launchApp({ fakeAudio: true, env: { ...env, STENOAI_E2E_CALENDAR_EVENTS: calendar } });
  await detect(app, rows('chrome.exe'));
  expect(app.windows().filter(w => w.url().includes('#/notification'))).toHaveLength(0);
  expect(await recording(page)).toBe(false);
  await send(app, []); await page.waitForTimeout(350); await send(app, []);
  writeFileSync(calendar, JSON.stringify([{ id: 'windows-e2e', title: 'Browser meeting',
    start: new Date(Date.now() - 60000).toISOString(), end: new Date(Date.now() + 60000).toISOString() }]));
  await detect(app, rows('chrome.exe'));
  await expect.poll(() => app.windows().filter(w => w.url().includes('#/notification')).length).toBe(1);
  expect(await recording(page)).toBe(false);
});

test('ambiguous Citrix duplex asks even when auto-record is enabled; dismissal is deduplicated', async ({ launchApp, userDataDir }) => {
  configure(userDataDir, true);
  const { app, page } = await launchApp({ fakeAudio: true, env });
  await detect(app, rows('wfica32.exe'));
  await expect.poll(async () => app.windows().filter(w => w.url().includes('#/notification')).length).toBe(1);
  const toast = app.windows().find(w => w.url().includes('#/notification'))!;
  await expect(toast.locator('body')).toContainText('Possible Citrix meeting');
  await toast.close();
  await detect(app, rows('wfica32.exe'));
  expect(await recording(page)).toBe(false);
  expect(app.windows().filter(w => !w.isClosed() && w.url().includes('#/notification'))).toHaveLength(0);
});

test('an ended detected call cannot stop a later manual recording', async ({ launchApp, userDataDir }) => {
  configure(userDataDir, true);
  const { app, page } = await launchApp({ fakeAudio: true, env });
  await detect(app, rows('hdxrtcengine.exe'));
  await expect.poll(() => recording(page)).toBe(true);
  expect((await page.evaluate(() => window.stenoai.recording.stop())).success).toBe(true);
  expect((await page.evaluate(() => window.stenoai.recording.start('Synthetic manual note'))).success).toBe(true);
  await expect.poll(() => recording(page)).toBe(true);
  for (let i = 0; i < 8; ++i) { await send(app, []); await page.waitForTimeout(100); }
  await page.waitForTimeout(600);
  expect(await recording(page)).toBe(true);
  await page.evaluate(() => window.stenoai.recording.stop());
});
