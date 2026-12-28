import { test, expect } from '../fixtures/electron';
import type { ElectronApplication, Page } from '@playwright/test';

/**
 * T1 -- renderer-only, mock IPC. The live draft (custom title typed during a
 * recording) is keyed by session name, and back-to-back recordings both use
 * the default name 'Note'. When recording A finishes processing while B (also
 * 'Note', retitled by the user) is already stopped, A's processing-complete
 * must neither take B's title nor drop B's draft. Each processing-complete
 * carries the recordingId of its job; the draft remembers the recording it
 * was typed in.
 */

type UpdateMeetingCall = { summaryFile: string; patch: Record<string, unknown> };

function emit(app: ElectronApplication, channel: string, payload: unknown) {
  return app.evaluate(
    ({ BrowserWindow }, arg) => {
      BrowserWindow.getAllWindows()[0].webContents.send(arg.channel, arg.payload);
    },
    { channel, payload },
  );
}

function renameCalls(app: ElectronApplication) {
  return app.evaluate(() =>
    (
      (global as unknown as { __stenoaiE2eUpdateMeetingCalls: UpdateMeetingCall[] })
        .__stenoaiE2eUpdateMeetingCalls ?? []
    ).filter((c) => c.patch && 'name' in c.patch),
  );
}

async function start(page: Page): Promise<string> {
  const res = await page.evaluate(() => window.stenoai.recording.start('Note'));
  if (!res.success || !res.recordingId) throw new Error('mock start failed');
  return res.recordingId;
}

function completion(recordingId: string, summaryFile: string) {
  return {
    success: true,
    sessionName: 'Note',
    recordingId,
    summaryFile,
    message: 'Processing completed successfully',
    notesGenerated: true,
    meetingData: {
      session_info: { name: 'Note', summary_file: summaryFile, processed_at: '2026-01-01T00:00:00Z' },
      summary: '',
      participants: [],
      key_points: [],
      action_items: [],
    },
  };
}

test('an earlier recording finishing does not take or drop a later same-named recording\'s title', async ({ launchApp }) => {
  const { app, page } = await launchApp({ mockIpc: true, fakeAudio: true });

  // A: recorded and stopped, now processing as 'Note' (no custom title).
  const pill = page.getByTestId('transcription-pill');
  const idA = await start(page);
  await expect(pill).toBeVisible();
  await page.evaluate(() => window.stenoai.recording.stop());
  await expect(pill).toBeHidden();

  // B: also 'Note', retitled live by the user, then stopped.
  const idB = await start(page);
  expect(idB).not.toBe(idA);
  await expect(pill).toBeVisible();
  await page.evaluate(() => {
    window.location.hash = '/recording';
  });
  const title = page.getByLabel('Note title');
  await expect(title).toHaveValue('Note');
  await title.fill('Budget review');
  await page.evaluate(() => window.stenoai.recording.stop());

  await page.evaluate(() => {
    window.location.hash = '/meetings/processing';
  });
  await expect(page.getByTestId('processing-stage-label')).toBeVisible();

  // A completes first. Its note must keep its own name.
  await emit(app, 'processing-complete', completion(idA, '/mock/output/a_summary.md'));
  await page.waitForTimeout(300);
  expect(await renameCalls(app)).toEqual([]);

  // B completes next and still gets the title the user typed, although A's
  // completion has moved the window to A's note.
  await expect.poll(() => page.evaluate(() => window.location.hash)).toContain('a_summary');
  await emit(app, 'processing-complete', completion(idB, '/mock/output/b_summary.md'));
  await expect.poll(() => renameCalls(app)).toEqual([
    { summaryFile: '/mock/output/b_summary.md', patch: { name: 'Budget review' } },
  ]);
});

test('the live title goes to the file the job saved, not a same-named note the lookup found', async ({ launchApp }) => {
  const { app, page } = await launchApp({ mockIpc: true, fakeAudio: true });
  const pill = page.getByTestId('transcription-pill');
  const id = await start(page);
  await expect(pill).toBeVisible();
  await page.evaluate(() => {
    window.location.hash = '/recording';
  });
  await page.getByLabel('Note title').fill('Budget review');
  await page.evaluate(() => window.stenoai.recording.stop());

  // main's list-meetings lookup falls back to any note named 'Note' when the
  // saved file is not listed yet; the event's own summaryFile is authoritative.
  const event = completion(id, '/mock/output/saved_summary.md');
  event.meetingData.session_info.summary_file = '/mock/output/older_note_summary.md';
  await emit(app, 'processing-complete', event);
  await expect.poll(() => renameCalls(app)).toEqual([
    { summaryFile: '/mock/output/saved_summary.md', patch: { name: 'Budget review' } },
  ]);
});

test('a rename made on the note page before processing finishes is not overwritten by the live title', async ({ launchApp }) => {
  const { app, page } = await launchApp({ mockIpc: true, fakeAudio: true, env: { STENOAI_E2E_SEED_MEETING: '1' } });
  const pill = page.getByTestId('transcription-pill');
  const id = await start(page);
  await expect(pill).toBeVisible();
  await page.evaluate(() => {
    window.location.hash = '/recording';
  });
  await page.getByLabel('Note title').fill('Budget review');
  await page.evaluate(() => window.stenoai.recording.stop());

  // Instant stop: the user is on the (early) note and renames it there.
  await page.evaluate(() => {
    window.location.hash = `/meetings/${encodeURIComponent('epsilon_summary.json')}`;
  });
  await page.getByText('Epsilon Planning', { exact: true }).first().click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.type('Final name');
  await page.keyboard.press('Enter');
  await expect.poll(() => renameCalls(app)).toEqual([
    { summaryFile: 'epsilon_summary.json', patch: { name: 'Final name' } },
  ]);

  await emit(app, 'processing-complete', completion(id, 'epsilon_summary.json'));
  await page.waitForTimeout(500);
  expect(await renameCalls(app)).toEqual([
    { summaryFile: 'epsilon_summary.json', patch: { name: 'Final name' } },
  ]);
});

test('a title typed in a recording still processing survives the next New note', async ({ launchApp }) => {
  const { app, page } = await launchApp({ mockIpc: true, fakeAudio: true });
  const pill = page.getByTestId('transcription-pill');

  // A: titled live, stopped, still processing.
  const idA = await start(page);
  await expect(pill).toBeVisible();
  await page.evaluate(() => {
    window.location.hash = '/recording';
  });
  await page.getByLabel('Note title').fill('Budget review');
  await page.evaluate(() => window.stenoai.recording.stop());
  await expect(pill).toBeHidden();

  // B: started from the toolbar under the same default name, which clears
  // the 'Note' draft.
  await page.evaluate(() => {
    window.location.hash = '/';
  });
  await page.locator('.record-btn').click();
  await expect(pill).toBeVisible();
  await expect(page.getByLabel('Note title')).toHaveValue('Note');

  // A finishes after B started and still gets its title.
  await emit(app, 'processing-complete', completion(idA, '/mock/output/a_summary.md'));
  await expect.poll(() => renameCalls(app)).toEqual([
    { summaryFile: '/mock/output/a_summary.md', patch: { name: 'Budget review' } },
  ]);
});
