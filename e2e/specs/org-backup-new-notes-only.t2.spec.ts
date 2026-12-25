import { test, expect } from '../fixtures/electron';
import { startMockAdapter } from '../fixtures/mock-adapter';
import { skipWithoutSecureStorage } from '../fixtures/secure-storage';
import { CLOSED_PORT_ASR, writeMeetingMarkdown, writeUserConfig } from '../fixtures/user-config';
import { settleSetupGate } from '../fixtures/setup-gate';
import { makeWav } from '../fixtures/make-wav';
import { markPendingOrgBackup, pendingOrgBackups } from '../fixtures/org-backup-state';
import { mkdirSync } from 'fs';
import path from 'path';
import type { ElectronApplication, Page } from '@playwright/test';

/**
 * T2: the org auto-backup uploads new recordings only.
 *
 * processing-complete also fires when an existing note is regenerated,
 * retranscribed or continued. Those notes used to be uploaded as well: ones
 * recorded before the sign-in, and ones the user had unshared. A new recording
 * is due from the moment it is queued, and is uploaded by the run that writes
 * its notes, also when that is a later one.
 *
 * Model-free: the import in the second test fails on a closed transcription
 * port, and the later runs are played back as processing-complete events.
 */

/* eslint-disable @typescript-eslint/no-explicit-any */

async function signIn(page: Page, url: string) {
  const login = await page.evaluate(
    (u) => (window as any).stenoai.org.login(u, 'e2e@example.com', 'hunter2'),
    url,
  );
  expect(login.success).toBe(true);
  await expect
    .poll(
      () =>
        page.evaluate(
          async () => (await (window as any).stenoai.org.getAutoBackup()).org_auto_backup_preference_set,
        ),
      { timeout: 30_000 },
    )
    .toBe(true);
}

/** Send the event a finished job sends, with the note as list-meetings returns it. */
async function complete(app: ElectronApplication, page: Page, summaryFile: string) {
  const meetingData = await page.evaluate(async (file) => {
    const res = await (window as any).stenoai.meetings.list();
    return (res.meetings ?? res).find((m: any) => m.session_info.summary_file === file) ?? null;
  }, summaryFile);
  expect(meetingData).not.toBeNull();
  await app.evaluate(
    ({ BrowserWindow }, event) => {
      // The first event opens the notification window, which has no URL at first.
      BrowserWindow.getAllWindows()
        .find((w) => /index\.html(?!#\/notification)/.test(w.webContents.getURL()))!
        .webContents.send('processing-complete', event);
    },
    { success: true, sessionName: 'Note', summaryFile, meetingData, notesGenerated: true },
  );
}

const waitForIdleQueue = (page: Page) =>
  expect
    .poll(() => page.evaluate(async () => {
      const queue = await (window as any).stenoai.recording.getQueue();
      return queue.success && !queue.isProcessing && queue.queueSize === 0;
    }), { timeout: 60_000 })
    .toBe(true);

const isShared = (page: Page, file: string) =>
  page.evaluate(async (f) => (await (window as any).stenoai.org.getBackupState(f)).shared, file);

test('auto-backup leaves existing and unshared notes alone', async ({ launchApp, userDataDir }) => {
  test.setTimeout(90_000);
  writeUserConfig(userDataDir, { privacy_notice_seen: true });
  const note = (stem: string) =>
    writeMeetingMarkdown(userDataDir, stem, {
      name: stem,
      summaryMarkdown: '## Summary\n\nWe agreed on the budget.',
      transcript: 'We agreed on the budget.',
    });
  const oldNote = note('old-note');
  const newNote = note('new-note');
  const lastNote = note('last-note');

  const adapter = await startMockAdapter();
  try {
    const { app, page } = await launchApp({ releaseHighlightsSeen: true });
    await skipWithoutSecureStorage(app);
    await settleSetupGate(page);
    await signIn(page, adapter.url);

    // The old note is regenerated, then a new recording is processed.
    await complete(app, page, oldNote);
    markPendingOrgBackup(userDataDir, newNote, adapter.url);
    await complete(app, page, newNote);
    await expect.poll(() => isShared(page, newNote), { timeout: 30_000 }).toBe(true);

    // Unshared, then regenerated.
    const unshared = await page.evaluate(
      (f) => (window as any).stenoai.org.unshareBySummary(f),
      newNote,
    );
    expect(unshared.success).toBe(true);
    await complete(app, page, newNote);

    // Uploaded after both, so their runs have been decided by now.
    markPendingOrgBackup(userDataDir, lastNote, adapter.url);
    await complete(app, page, lastNote);
    await expect.poll(() => isShared(page, lastNote), { timeout: 30_000 }).toBe(true);
    expect(await isShared(page, oldNote)).toBe(false);
    expect(await isShared(page, newNote)).toBe(false);

    const tryBackup = (file: string) =>
      page.evaluate(
        (f) =>
          (window as any).stenoai.org.tryAutoBackup({ summaryFile: f, title: 'Note', body: 'Notes' }),
        file,
      );
    const setAutoBackup = (on: boolean) =>
      page.evaluate((v) => (window as any).stenoai.org.setAutoBackup(v), on);
    expect(await tryBackup(oldNote)).toEqual({ attempted: false, reason: 'not-due' });

    // Recorded while signed in to another organisation.
    for (const [url, orgId] of [['https://other.example'], [adapter.url, 'org-other']]) {
      markPendingOrgBackup(userDataDir, oldNote, url, orgId);
      expect(await tryBackup(oldNote)).toEqual({ attempted: false, reason: 'not-due' });
      expect(pendingOrgBackups(userDataDir)).toEqual([]);
    }

    // Signed out before its notes were written.
    markPendingOrgBackup(userDataDir, oldNote, adapter.url);
    await page.evaluate(() => (window as any).stenoai.org.logout());
    expect(pendingOrgBackups(userDataDir)).toEqual([]);

    // Without a session, as when it has expired, a note stays due unless
    // auto-backup was turned off.
    const notSignedIn = { attempted: false, reason: 'not-signed-in' };
    markPendingOrgBackup(userDataDir, oldNote, adapter.url);
    expect(await tryBackup(oldNote)).toEqual(notSignedIn);
    expect(pendingOrgBackups(userDataDir)).toHaveLength(1);
    await setAutoBackup(false);
    expect(await tryBackup(oldNote)).toEqual(notSignedIn);
    expect(pendingOrgBackups(userDataDir)).toEqual([]);
    await setAutoBackup(true);
    await signIn(page, adapter.url);

    // Notes written while auto-backup is off stay private when it is on again.
    markPendingOrgBackup(userDataDir, oldNote, adapter.url);
    await setAutoBackup(false);
    expect(await tryBackup(oldNote)).toEqual({ attempted: false, reason: 'disabled' });
    await setAutoBackup(true);
    expect(await tryBackup(oldNote)).toEqual({ attempted: false, reason: 'not-due' });
  } finally {
    await adapter.close();
  }
});

test('a new recording without notes is uploaded by the run that writes them', async ({
  launchApp,
  userDataDir,
}) => {
  test.setTimeout(120_000);
  writeUserConfig(userDataDir, { ...CLOSED_PORT_ASR, privacy_notice_seen: true });
  const srcDir = path.join(userDataDir, 'import-src');
  mkdirSync(srcDir, { recursive: true });
  const wav = path.join(srcDir, 'imported.wav');
  makeWav(wav, { seconds: 2 });

  const adapter = await startMockAdapter();
  try {
    const { app, page } = await launchApp({ releaseHighlightsSeen: true });
    await skipWithoutSecureStorage(app);
    await settleSetupGate(page);
    await signIn(page, adapter.url);

    const pending = () => pendingOrgBackups(userDataDir);
    const importFile = async (file: string) => {
      const queued = await page.evaluate(
        (p) => (window as any).stenoai.recording.processFile(p, 'Imported Note'),
        file,
      );
      expect(queued.success).toBe(true);
    };
    const setAutoBackup = (on: boolean) =>
      page.evaluate((v) => (window as any).stenoai.org.setAutoBackup(v), on);

    // Recorded while auto-backup is off: never due.
    await setAutoBackup(false);
    const privateWav = path.join(srcDir, 'private.wav');
    makeWav(privateWav, { seconds: 2 });
    await importFile(privateWav);
    await setAutoBackup(true);
    expect(pending()).toEqual([]);

    await importFile(wav);
    // At once: a quit while the recording is processed must not lose it.
    expect(pending()).toHaveLength(1);
    // Switching auto-backup off for a while does not either.
    await setAutoBackup(false);
    await setAutoBackup(true);
    const [summaryFile] = pending();
    expect(path.basename(summaryFile)).toMatch(/^imported_summary\./);
    expect(adapter.s3Puts()).toBe(0);

    // "Try again" wrote the notes, but a part recorded since is missing in them.
    const note = {
      name: 'Imported Note',
      summaryMarkdown: '## Summary\n\nWe agreed on the budget.',
      transcript: 'We agreed on the budget.',
    };
    await waitForIdleQueue(page);
    writeMeetingMarkdown(userDataDir, 'imported', { ...note, frontmatter: { notes_stale: true } });
    await complete(app, page, summaryFile);
    // Regenerated, they cover all of it.
    writeMeetingMarkdown(userDataDir, 'imported', note);
    await complete(app, page, summaryFile);
    await expect.poll(() => isShared(page, summaryFile), { timeout: 30_000 }).toBe(true);
    expect(pending()).toEqual([]);
    expect(adapter.s3Puts()).toBe(1);
  } finally {
    await adapter.close();
  }
});
