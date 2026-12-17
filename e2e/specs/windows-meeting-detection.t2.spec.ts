import { test, expect } from '../fixtures/electron';
import { writeUserConfig } from '../fixtures/user-config';
import { readFileSync } from 'fs';
import path from 'path';
import type { ElectronApplication, Page } from '@playwright/test';

test.skip(process.platform !== 'win32', 'Windows Core Audio detection integration');
const rows = (process: string, pid = 4242) => ['capture', 'render'].map(direction => ({ pid, process, direction, active: true }));
const send = (app: ElectronApplication, sessions: object[]) => app.evaluate((_electron, sessions) =>
  (globalThis as any).__stenoE2EMicEvent({ schemaVersion: 1, type: 'snapshot', healthy: true, endpoints: 2, sessions }), sessions);
async function detect(app: ElectronApplication, sessions: object[]) {
  await send(app, sessions);
  // Real start debounce; deterministic engine edge cases use fake-clock unit tests.
  await new Promise(r => setTimeout(r, 4200));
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
  const { page } = await launchApp({ fakeAudio: true, releaseHighlightsSeen: true });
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
  const { app, page } = await launchApp({ fakeAudio: true, env: { STENOAI_E2E_MIC_EVENTS: '1' } });
  await detect(app, rows('chrome.exe').filter(s => s.direction === 'render'));
  expect(await recording(page)).toBe(false);
  expect(app.windows().filter(w => w.url().includes('#/notification'))).toHaveLength(0);
  await detect(app, rows('msteamsvdi.exe'));
  await expect.poll(async () => app.windows().filter(w => w.url().includes('#/notification')).length).toBe(1);
  expect(await recording(page)).toBe(false);
  const toast = app.windows().find(w => w.url().includes('#/notification'))!;
  await expect(toast.locator('body')).toContainText('Teams VDI');
  await toast.getByRole('button', { name: 'Take Notes' }).click();
  await expect.poll(() => recording(page)).toBe(true);
  await page.evaluate(() => window.stenoai.recording.stop());
});

test('opted-in auto-record survives mute and a native PID handoff; sustained end finalizes', async ({ launchApp, userDataDir }) => {
  test.setTimeout(240000);
  configure(userDataDir, true);
  const { app, page } = await launchApp({ fakeAudio: true, env: { STENOAI_E2E_MIC_EVENTS: '1' } });
  await page.evaluate(() => {
    (window as any).__windowsLifecycleLogs = [];
    window.stenoai.on.debugLog(message => {
      if (message.startsWith('[auto-detect]')) (window as any).__windowsLifecycleLogs.push(message);
    });
  });
  await detect(app, rows('hdxrtcengine.exe'));
  await expect.poll(() => recording(page)).toBe(true);
  for (let i = 0; i < 3; ++i) {
    await send(app, rows('hdxrtcengine.exe').filter(s => s.direction === 'render'));
    await page.waitForTimeout(2000);
  }
  expect(await recording(page)).toBe(true);
  await detect(app, rows('hdxrtcengine.exe', 4343));
  // The old PID must finish its healthy end window without stopping the
  // recording while the replacement independently holds duplex sessions.
  for (let i = 0; i <= 31; ++i) { await send(app, rows('hdxrtcengine.exe', 4343)); await page.waitForTimeout(2000); }
  await expect.poll(() => page.evaluate(() => (window as any).__windowsLifecycleLogs.includes('[auto-detect] continuing meeting after audio process change'))).toBe(true);
  expect(await recording(page), JSON.stringify(await page.evaluate(() => (window as any).__windowsLifecycleLogs))).toBe(true);
  // A real uninterrupted minute of healthy empty snapshots is required.
  for (let i = 0; i <= 31; ++i) { await send(app, []); await page.waitForTimeout(2000); }
  await expect.poll(() => recording(page), { timeout: 20000 }).toBe(false);
});

test('ambiguous Citrix duplex asks even when auto-record is enabled; dismissal is deduplicated', async ({ launchApp, userDataDir }) => {
  configure(userDataDir, true);
  const { app, page } = await launchApp({ fakeAudio: true, env: { STENOAI_E2E_MIC_EVENTS: '1' } });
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
  test.setTimeout(150000);
  configure(userDataDir, true);
  const { app, page } = await launchApp({ fakeAudio: true, env: { STENOAI_E2E_MIC_EVENTS: '1' } });
  await detect(app, rows('hdxrtcengine.exe'));
  await expect.poll(() => recording(page)).toBe(true);
  expect((await page.evaluate(() => window.stenoai.recording.stop())).success).toBe(true);
  expect((await page.evaluate(() => window.stenoai.recording.start('Synthetic manual note'))).success).toBe(true);
  await expect.poll(() => recording(page)).toBe(true);
  for (let i = 0; i <= 31; ++i) { await send(app, []); await page.waitForTimeout(2000); }
  await page.waitForTimeout(12000);
  expect(await recording(page)).toBe(true);
  await page.evaluate(() => window.stenoai.recording.stop());
});
