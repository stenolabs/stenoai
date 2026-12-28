import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { ElectronApplication } from '@playwright/test';
import { test, expect } from '../fixtures/electron';
import { enableDeterministicRecording, writeUserConfig, noParakeetModelEnv, CLOSED_PORT_ASR } from '../fixtures/user-config';
import { settleSetupGate } from '../fixtures/setup-gate';

// How the app process ended: a crash also ends it (and a recording on disk
// survives a crash too), so only exit code 0 without a signal is a quit.
const exitOf = (app: ElectronApplication) =>
  new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    app.process().once('exit', (code, signal) => resolve({ code, signal })));

/**
 * T2 - quitting while a recording runs. "Stop & quit" in the quit dialog must
 * stop the recording the way the Stop button does (the renderer finalises its
 * WebM and hands it over), and a recording the app went away from before it
 * was processed must be visible at the next launch: it gets a note, and that
 * note offers its recording for processing. Nothing is processed on its own.
 * The notes typed during it go along: after Stop & quit, after a quit right
 * after Stop, into a Parakeet instant note that Stop already wrote, into the
 * copy Try again queues, and from the draft of a recording that never reached
 * Stop, also when another recording of its name started in between.
 *
 * Model-free: the Whisper engine without a model, so the handed-over job can
 * never finish before the app is gone (where a job does run, a closed local ASR
 * port fails it instead), and the renderer-driven capture on
 * Chromium's fake devices. Skips loudly where that capture path is unsupported
 * (on Linux it needs PipeWire's pw-record).
 */

type StenoWindow = Window & {
  stenoai: {
    recording: {
      start: (name?: string) => Promise<{ success: boolean; error?: string }>;
      stop: () => Promise<{ success: boolean }>;
      getQueue: () => Promise<{ isProcessing: boolean; queueSize: number; hasRecording: boolean }>;
      getSystemAudioSupport: () => Promise<{ success: boolean; supported?: boolean }>;
      processFile: (filePath: string, name: string) => Promise<{ success: boolean; error?: string }>;
    };
    meetings: {
      saveNotes: (name: string, notes: string) => Promise<{ success: boolean; path?: string }>;
      recordingAvailable: (summaryFile: string) => Promise<{ available?: boolean }>;
      delete: (meeting: unknown) => Promise<{ success: boolean; error?: string; id?: string }>;
      undoDelete: (id: string) => Promise<{ success: boolean; error?: string }>;
      commitDelete: (id: string) => Promise<{ success: boolean; error?: string }>;
    };
    on: {
      recordingStopRequested: (cb: () => void) => void;
    };
    openaiAsr: {
      setKey: (key: string) => Promise<{ success: boolean; error?: string }>;
    };
  };
};

const recordingsOf = (dir: string) =>
  existsSync(dir) ? readdirSync(dir).filter((f) => f.startsWith('sysaudio-') && f.endsWith('.webm')) : [];

test('Stop & quit keeps the recording, and the next launch shows it with a note', async ({
  launchApp,
  userDataDir,
}) => {
  test.setTimeout(120_000);
  enableDeterministicRecording(userDataDir);
  // No privacy consent modal over the quit dialog.
  writeUserConfig(userDataDir, { privacy_notice_seen: true });
  const recordingsDir = path.join(userDataDir, 'recordings');
  const outputDir = path.join(userDataDir, 'output');

  const first = await launchApp({ fakeAudio: true });
  const support = await first.page.evaluate(() =>
    (window as StenoWindow).stenoai.recording.getSystemAudioSupport(),
  );
  if (!support?.supported) {
    // eslint-disable-next-line no-console
    console.warn('[t2] SKIPPED quit while recording: renderer-driven capture unsupported on this host.');
  }
  test.skip(!support?.supported, 'system-audio path unsupported on this runner');

  // Without a speech model the app sends a neutral route to setup once, but
  // not while it records: started before that check answers, the recording
  // would get the redirect at Stop, and setup has no host for the quit dialog.
  await settleSetupGate(first.page);
  const started = await first.page.evaluate(() =>
    (window as StenoWindow).stenoai.recording.start('Quit test'),
  );
  expect(started.success, started.error).toBe(true);
  // A few one-second slices on disk before quitting.
  const firstSize = () => {
    const [file] = recordingsOf(recordingsDir);
    return file ? statSync(path.join(recordingsDir, file)).size : 0;
  };
  await expect.poll(firstSize, { timeout: 20_000 }).toBeGreaterThan(0);
  await first.page.waitForTimeout(2_500);
  // Notes typed during the recording: the handoff moves them from their draft
  // file into the job, as Stop does, so the draft going proves the handoff ran.
  const saved = await first.page.evaluate(() =>
    (window as StenoWindow).stenoai.meetings.saveNotes('Quit test', 'Ask Dana about the budget'),
  );
  expect(saved.success).toBe(true);
  const draft = saved.path!;
  expect(existsSync(draft), 'the draft file is there before the quit').toBe(true);
  // Without a speech model the app opens on setup, which has no dialog host;
  // the quit dialog belongs to the app shell, where a user records.
  await first.page.evaluate(() => {
    window.location.hash = '#/meetings';
  });

  // Cancel keeps both the app and the recording.
  await first.app.evaluate(({ app }) => app.quit());
  await first.page.getByRole('button', { name: 'Cancel' }).click();
  await first.page.waitForTimeout(1_000);
  expect(first.app.process().exitCode).toBeNull();
  const kept = await first.page.evaluate(() => (window as StenoWindow).stenoai.recording.getQueue());
  expect(kept.hasRecording, 'Cancel kept the recording').toBe(true);

  // The quit must stop the recording the way the Stop button does: the
  // renderer is asked to stop (and then finalises and hands the file over).
  // Before, a call to a function that no longer existed failed unseen and the
  // app went with the recorder still running.
  const pageLog: string[] = [];
  first.page.on('console', (msg) => pageLog.push(msg.text()));
  await first.page.evaluate(() => {
    (window as StenoWindow).stenoai.on.recordingStopRequested(() => console.log('e2e: recording stop requested'));
  });

  const exited = exitOf(first.app);
  await first.app.evaluate(({ app }) => app.quit());
  await first.page.getByRole('button', { name: 'Stop & quit' }).click();
  expect(await exited, 'a clean quit, not a crash').toEqual({ code: 0, signal: null });
  expect(pageLog, 'quit asked the renderer to stop the recording').toContain('e2e: recording stop requested');

  const files = recordingsOf(recordingsDir);
  expect(files, 'exactly one recording on disk').toHaveLength(1);
  const audio = path.join(recordingsDir, files[0]);
  const stem = files[0].replace(/\.webm$/, '');
  // A WebM/Matroska file starts with the EBML magic.
  expect(readFileSync(audio).subarray(0, 4).toString('hex')).toBe('1a45dfa3');
  expect(statSync(audio).size).toBeGreaterThan(1_000);
  expect(existsSync(draft), 'the typed notes went to the job, as with Stop').toBe(false);
  // Never processed: the app went before any run could write its note.
  expect(existsSync(path.join(outputDir, `${stem}_summary.md`))).toBe(false);

  const second = await launchApp();
  const note = path.join(outputDir, `${stem}_summary.md`);
  await expect.poll(() => existsSync(note), { timeout: 15_000 }).toBe(true);
  const text = readFileSync(note, 'utf-8');
  expect(text).toContain('title: "Quit test"');
  expect(text).not.toContain('processing: true');
  // The typed notes left their draft file with the job the quit stopped; the
  // marker kept them, so the note has them (main left the draft file behind).
  expect(text).toContain('## User Notes');
  expect(text).toContain('Ask Dana about the budget');
  expect(existsSync(path.join(recordingsDir, `.${files[0]}.pending`)), 'marker consumed').toBe(false);
  expect(existsSync(audio), 'the recording itself is kept').toBe(true);
  // The note offers its recording for processing (Re-transcribe).
  const available = await second.page.evaluate(
    (file) => (window as StenoWindow).stenoai.meetings.recordingAvailable(file),
    note,
  );
  expect(available.available).toBe(true);
  // Nothing was started on its own.
  const queue = await second.page.evaluate(() => (window as StenoWindow).stenoai.recording.getQueue());
  expect(queue.isProcessing).toBe(false);
  expect(queue.queueSize).toBe(0);
});

test('Stop & quit with Parakeet keeps the notes flushed after the instant note was written', async ({
  launchApp,
  userDataDir,
}) => {
  test.setTimeout(120_000);
  // Parakeet writes the instant note at Stop, from the draft on disk; without
  // its model the live sidecar just fails, the recording itself goes on.
  writeUserConfig(userDataDir, {
    system_audio_enabled: true, transcription_engine: 'parakeet', privacy_notice_seen: true,
  });
  const recordingsDir = path.join(userDataDir, 'recordings');
  const outputDir = path.join(userDataDir, 'output');

  const first = await launchApp({ fakeAudio: true, env: noParakeetModelEnv(userDataDir) });
  const support = await first.page.evaluate(() =>
    (window as StenoWindow).stenoai.recording.getSystemAudioSupport(),
  );
  test.skip(!support?.supported, 'system-audio path unsupported on this runner');
  await settleSetupGate(first.page);
  const started = await first.page.evaluate(() =>
    (window as StenoWindow).stenoai.recording.start('Late notes'),
  );
  expect(started.success, started.error).toBe(true);
  const size = () => {
    const [f] = recordingsOf(recordingsDir);
    return f ? statSync(path.join(recordingsDir, f)).size : 0;
  };
  await expect.poll(size, { timeout: 20_000 }).toBeGreaterThan(0);
  // The autosaved draft Stop reads for the instant note.
  await first.page.evaluate(() =>
    (window as StenoWindow).stenoai.meetings.saveNotes('Late notes', 'Ask Dana'),
  );
  // The renderer's flush of the notes typed last, which lands after Stop
  // wrote the instant note and before the recording is handed over.
  await first.page.evaluate(() => {
    const w = window as StenoWindow;
    w.stenoai.on.recordingStopRequested(() => {
      void w.stenoai.meetings.saveNotes('Late notes', 'Ask Dana about the budget');
    });
    window.location.hash = '#/meetings';
  });

  const exited = exitOf(first.app);
  await first.app.evaluate(({ app }) => app.quit());
  await first.page.getByRole('button', { name: 'Stop & quit' }).click();
  expect(await exited, 'a clean quit, not a crash').toEqual({ code: 0, signal: null });

  const [file] = recordingsOf(recordingsDir);
  const note = path.join(outputDir, `${file.replace(/\.webm$/, '')}_summary.md`);
  expect(existsSync(note), 'Stop wrote the instant note').toBe(true);
  const notesOf = () => readFileSync(note, 'utf-8').split('\n## User Notes\n')[1]?.trim();
  expect(notesOf(), 'the instant note has the notes typed last').toBe('Ask Dana about the budget');

  // The next launch shows that note and drops the marker: the notes stay.
  await launchApp({ env: noParakeetModelEnv(userDataDir) });
  await expect.poll(() => existsSync(path.join(recordingsDir, `.${file}.pending`)), { timeout: 15_000 }).toBe(false);
  expect(notesOf()).toBe('Ask Dana about the budget');
});

// A marker as pending-recordings.js writes it: `.<audio file name>.pending`.
const markerOf = (audio: string) => path.join(path.dirname(audio), `.${path.basename(audio)}.pending`);
const writeMarker = (audio: string, info: Record<string, unknown>) =>
  writeFileSync(markerOf(audio), JSON.stringify({ appendTo: null, markedAt: new Date().toISOString(), ...info }));

// The launch looks for unprocessed recordings after the window is ready. A
// marker seeded before the launch gets its note once that pass ran, so a
// marker a test writes after this is not taken by it.
const seedRecoveryProbe = (userDataDir: string) => {
  const recordingsDir = path.join(userDataDir, 'recordings');
  mkdirSync(recordingsDir, { recursive: true });
  const audio = path.join(recordingsDir, 'sysaudio-1600000000000-Probe.webm');
  writeFileSync(audio, Buffer.alloc(4096, 1));
  writeMarker(audio, { sessionName: 'Probe' });
  return () =>
    expect
      .poll(() => existsSync(path.join(userDataDir, 'output', 'sysaudio-1600000000000-Probe_summary.md')), {
        timeout: 15_000,
      })
      .toBe(true);
};

test('a recording that never reached Stop gets the notes still in its draft', async ({ launchApp, userDataDir }) => {
  // The app went before Stop handed the recording over (a crash, or a quit
  // whose Stop never finished): the marker has no notes, the draft file of its
  // name still has them.
  const recordingsDir = path.join(userDataDir, 'recordings');
  const outputDir = path.join(userDataDir, 'output');
  mkdirSync(recordingsDir, { recursive: true });
  mkdirSync(outputDir, { recursive: true });
  const stem = 'sysaudio-1700000000002-Crash_test';
  const audio = path.join(recordingsDir, `${stem}.webm`);
  writeFileSync(audio, Buffer.alloc(4096, 1));
  writeMarker(audio, { sessionName: 'Crash test' });
  const draft = path.join(outputDir, 'Crash_test_notes.txt');
  writeFileSync(draft, 'Call the venue');

  await launchApp();
  const note = path.join(outputDir, `${stem}_summary.md`);
  await expect.poll(() => existsSync(note), { timeout: 15_000 }).toBe(true);
  const text = readFileSync(note, 'utf-8');
  expect(text).toContain('## User Notes');
  expect(text).toContain('Call the venue');
  expect(existsSync(draft), 'the note has them now, so the draft goes').toBe(false);
  expect(existsSync(markerOf(audio))).toBe(false);
});

for (const startedName of ['Crash test', 'Another meeting']) {
  test(`a recording started as "${startedName}" right after launch does not cost a crashed one its notes`, async ({
    launchApp,
    userDataDir,
  }) => {
    enableDeterministicRecording(userDataDir);
    writeUserConfig(userDataDir, { privacy_notice_seen: true });
    const recordingsDir = path.join(userDataDir, 'recordings');
    const outputDir = path.join(userDataDir, 'output');
    mkdirSync(recordingsDir, { recursive: true });
    mkdirSync(outputDir, { recursive: true });
    const stem = 'sysaudio-1700000000003-Crash_test';
    const audio = path.join(recordingsDir, `${stem}.webm`);
    writeFileSync(audio, Buffer.alloc(4096, 1));
    writeMarker(audio, { sessionName: 'Crash test' });
    writeFileSync(path.join(outputDir, 'Crash_test_notes.txt'), 'Call the venue');

    const { page } = await launchApp({ fakeAudio: true });
    const note = path.join(outputDir, `${stem}_summary.md`);
    const [started, saved] = await page.evaluate(
      async (name) => {
        const { recording, meetings } = (window as StenoWindow).stenoai;
        return [await recording.start(name), await meetings.saveNotes(name, 'New topic')] as const;
      },
      startedName,
    );
    expect(started.success, started.error).toBe(true);
    expect(saved.success).toBe(true);

    const text = readFileSync(note, 'utf-8');
    expect(text).toContain('Call the venue');
    expect(text).not.toContain('New topic');
    const draft = path.join(outputDir, `${startedName.replace(' ', '_')}_notes.txt`);
    expect(readFileSync(draft, 'utf-8'), 'the new recording keeps its own notes').toBe('New topic');
  });
}

test('a recording of the same name does not cost an earlier one the notes still in its draft', async ({
  launchApp,
  userDataDir,
}) => {
  enableDeterministicRecording(userDataDir);
  // No model: a job that runs here fails at once instead of downloading one.
  writeUserConfig(userDataDir, CLOSED_PORT_ASR);
  writeUserConfig(userDataDir, { privacy_notice_seen: true });
  const recordingsDir = path.join(userDataDir, 'recordings');
  const outputDir = path.join(userDataDir, 'output');
  mkdirSync(recordingsDir, { recursive: true });
  mkdirSync(outputDir, { recursive: true });
  const first = await launchApp({ fakeAudio: true });
  // As the app is left when the window goes away while recording, or when the
  // launch could not write the note of a crashed one: the marker and the draft
  // are still there. Put there after the launch, which would clear them.
  const stem = 'sysaudio-1700000000004-Note';
  const audio = path.join(recordingsDir, `${stem}.webm`);
  writeFileSync(audio, Buffer.alloc(4096, 1));
  writeMarker(audio, { sessionName: 'Note' });
  const draft = path.join(outputDir, 'Note_notes.txt');
  writeFileSync(draft, 'Call the venue');

  const started = await first.page.evaluate(() => (window as StenoWindow).stenoai.recording.start('Note'));
  expect(started.success, started.error).toBe(true);
  expect(existsSync(draft), 'the new recording starts without them').toBe(false);
  // Ended without a quit, so without Stop, as after a crash. Not killed: on
  // Windows its helper processes can outlive it and break the next launch.
  const exited = exitOf(first.app);
  await first.app.evaluate(({ app }) => app.exit(0)).catch(() => {});
  await exited;

  await launchApp();
  const note = path.join(outputDir, `${stem}_summary.md`);
  await expect.poll(() => existsSync(note), { timeout: 15_000 }).toBe(true);
  expect(readFileSync(note, 'utf-8')).toContain('Call the venue');
});

test('Try again on a failed recording moves its marker to the new run', async ({ launchApp, userDataDir }) => {
  enableDeterministicRecording(userDataDir);
  // No model: a job that runs here fails at once instead of downloading one.
  writeUserConfig(userDataDir, CLOSED_PORT_ASR);
  const recordingsDir = path.join(userDataDir, 'recordings');
  const recoveryDone = seedRecoveryProbe(userDataDir);
  const { page } = await launchApp();
  await recoveryDone();
  // A recording whose run failed: it has no note, its marker is still there.
  const audio = path.join(recordingsDir, 'sysaudio-1700000000000-Retry.webm');
  writeFileSync(audio, Buffer.alloc(4096, 1));
  // Its job's notes snapshot went with the failed run; the marker kept them.
  writeMarker(audio, { sessionName: 'Retry', notesText: 'Bring the slides' });

  const res = await page.evaluate(
    (file) => (window as StenoWindow).stenoai.recording.processFile(file, 'Retry'),
    audio,
  );
  expect(res.success, res.error).toBe(true);
  expect(existsSync(markerOf(audio)), 'the copy carries the work, the original is not marked').toBe(false);
  // The re-imported copy is marked, so a quit before its run ends still shows it.
  const markers = readdirSync(recordingsDir).filter((f) => f.startsWith('.') && f.endsWith('.pending'));
  expect(markers).toHaveLength(1);
  expect(markers[0]).not.toBe(path.basename(markerOf(audio)));
  const info = JSON.parse(readFileSync(path.join(recordingsDir, markers[0]), 'utf-8'));
  expect(info.sessionName).toBe('Retry');
  expect(info.notesText, 'the copy keeps the typed notes').toBe('Bring the slides');
});

test('a deleted note keeps its recording marker until the delete is committed', async ({
  launchApp,
  userDataDir,
}) => {
  const recordingsDir = path.join(userDataDir, 'recordings');
  const outputDir = path.join(userDataDir, 'output');
  const recoveryDone = seedRecoveryProbe(userDataDir);
  const { page } = await launchApp();
  await recoveryDone();
  const stem = 'sysaudio-1700000000001-Undo';
  const audio = path.join(recordingsDir, `${stem}.webm`);
  const summaryFile = path.join(outputDir, `${stem}_summary.md`);
  writeFileSync(audio, Buffer.alloc(4096, 1));
  writeFileSync(summaryFile, '---\ntitle: "Undo"\n---\n\n## Transcript\n\nhello\n');
  writeMarker(audio, { sessionName: 'Undo' });
  const meeting = { session_info: { name: 'Undo', summary_file: summaryFile } };
  const del = (m: unknown) => page.evaluate((x) => (window as StenoWindow).stenoai.meetings.delete(x), m);

  // Delete, then Undo: the note comes back with everything it had.
  const first = await del(meeting);
  expect(first.success, first.error).toBe(true);
  expect(existsSync(markerOf(audio)), 'the undo window keeps the marker').toBe(true);
  const undone = await page.evaluate((id) => (window as StenoWindow).stenoai.meetings.undoDelete(id), first.id!);
  expect(undone.success, undone.error).toBe(true);
  expect(existsSync(markerOf(audio)), 'an undone delete keeps the marker').toBe(true);

  // A committed delete takes the marker with the recording, so the note does
  // not come back at the next launch.
  const second = await del(meeting);
  expect(second.success, second.error).toBe(true);
  const committed = await page.evaluate((id) => (window as StenoWindow).stenoai.meetings.commitDelete(id), second.id!);
  expect(committed.success, committed.error).toBe(true);
  expect(existsSync(audio)).toBe(false);
  expect(existsSync(markerOf(audio)), 'the committed delete removed the marker').toBe(false);
});

test('quit right after Stop waits for the handoff, then asks about the queued recording', async ({
  launchApp,
  userDataDir,
}) => {
  test.setTimeout(120_000);
  enableDeterministicRecording(userDataDir);
  // No model, and the handed-over job must still be running when the quit
  // asks about it: a local ASR endpoint that accepts and never answers keeps
  // it waiting until the app is gone (a closed port would fail it at once).
  // openai-asr refuses to connect without a key, so the test sets one below.
  const held = new Set<net.Socket>();
  let asrConnections = 0;
  const silentAsr = net.createServer((socket) => {
    asrConnections += 1;
    held.add(socket);
    // The quit kills the job mid-request; a reset must not fail the test.
    socket.on('error', () => {});
    socket.on('close', () => held.delete(socket));
  });
  await new Promise<void>((resolve) => silentAsr.listen(0, '127.0.0.1', resolve));
  silentAsr.unref();
  writeUserConfig(userDataDir, {
    transcription_engine: 'openai-asr',
    openai_asr_api_url: `http://127.0.0.1:${(silentAsr.address() as net.AddressInfo).port}/v1`,
    privacy_notice_seen: true,
  });
  const recordingsDir = path.join(userDataDir, 'recordings');
  try {

    // No What's new panel over the quit dialog.
    const { app, page } = await launchApp({ fakeAudio: true, releaseHighlightsSeen: true });
    const support = await page.evaluate(() => (window as StenoWindow).stenoai.recording.getSystemAudioSupport());
    if (!support?.supported) {
      // eslint-disable-next-line no-console
      console.warn('[t2] SKIPPED quit right after Stop: renderer-driven capture unsupported on this host.');
    }
    test.skip(!support?.supported, 'system-audio path unsupported on this runner');
    // The setup redirect comes before the recording, not at its Stop (as above).
    await settleSetupGate(page);

    // The key is bound to the endpoint above and kept with safeStorage. Without
    // a usable keyring the job fails at once for want of a key, and the test
    // falls back to racing that failure, as it did before.
    const keyStored = await app.evaluate(({ safeStorage }) => safeStorage.isEncryptionAvailable());
    if (keyStored) {
      const set = await page.evaluate(
        () => (window as StenoWindow).stenoai.openaiAsr.setKey('e2e-synthetic-asr-key'),
      );
      expect(set.success, set.error).toBe(true);
    } else {
      // eslint-disable-next-line no-console
      console.warn('[t2] quit right after Stop: safeStorage unavailable, the ASR job will fail fast.');
    }

    const started = await page.evaluate(() => (window as StenoWindow).stenoai.recording.start('Stop test'));
    expect(started.success, started.error).toBe(true);
    await expect
      .poll(() => recordingsOf(recordingsDir).map((f) => statSync(path.join(recordingsDir, f)).size)[0] ?? 0, {
        timeout: 20_000,
      })
      .toBeGreaterThan(0);
    await page.waitForTimeout(1_500);
    const saved = await page.evaluate(() =>
      (window as StenoWindow).stenoai.meetings.saveNotes('Stop test', 'Call the venue'),
    );
    expect(saved.success).toBe(true);
    const draft = saved.path!;
    expect(existsSync(draft), 'the draft file is there before the quit').toBe(true);
    await page.evaluate(() => {
      window.location.hash = '#/meetings';
    });

    // Hold the renderer's handoff of the stopped recording for a moment, so the
    // quit below surely comes while the recording is stopped but not handed
    // over yet (test-only: wraps the registered IPC handler).
    await app.evaluate(({ ipcMain }) => {
      const handlers = (ipcMain as unknown as { _invokeHandlers: Map<string, (...a: unknown[]) => unknown> })
        ._invokeHandlers;
      const handoff = handlers.get('process-system-audio-recording')!;
      handlers.set('process-system-audio-recording', async (...args: unknown[]) => {
        await new Promise((resolve) => setTimeout(resolve, 5_000));
        return handoff(...args);
      });
    });
    const pageLog: string[] = [];
    page.on('console', (msg) => pageLog.push(msg.text()));
    await page.evaluate(() => {
      (window as StenoWindow).stenoai.on.recordingStopRequested(() => console.log('e2e: recording stop requested'));
      void (window as StenoWindow).stenoai.recording.stop();
    });
    await expect.poll(() => pageLog).toContain('e2e: recording stop requested');

    const exited = exitOf(app);
    await app.evaluate(({ app: electronApp }) => electronApp.quit());
    // Before, the app went at once, before the recording was handed over. Now
    // the quit waits for the handoff and then asks about the queued job.
    const quitAnyway = page.getByRole('button', { name: 'Quit anyway' });
    await expect(quitAnyway).toBeVisible({ timeout: 15_000 });
    // With a key, the job is waiting on the silent endpoint while the dialog is up.
    if (keyStored) {
      await expect
        .poll(() => asrConnections, { timeout: 20_000, message: 'the job reached the silent endpoint' })
        .toBeGreaterThan(0);
    }
    await quitAnyway.click();
    expect(await exited, 'a clean quit, not a crash').toEqual({ code: 0, signal: null });
    expect(existsSync(draft), 'the handoff ran: the typed notes went to the job').toBe(false);
    const files = recordingsOf(recordingsDir);
    expect(files).toHaveLength(1);

    // Whether the quit stopped that job before it wrote a note or not (without a
    // model it can fail fast and write one), the next launch shows the recording
    // with the notes typed during it.
    await launchApp();
    const note = path.join(userDataDir, 'output', `${files[0].replace(/\.webm$/, '')}_summary.md`);
    await expect.poll(() => existsSync(note), { timeout: 15_000 }).toBe(true);
    expect(readFileSync(note, 'utf-8')).toContain('Call the venue');
  } finally {
    for (const socket of held) socket.destroy();
    silentAsr.close();
  }
});

test('a page that hangs right after Stop is asked about before the app quits', async ({
  launchApp,
  userDataDir,
}) => {
  test.setTimeout(120_000);
  enableDeterministicRecording(userDataDir);
  writeUserConfig(userDataDir, { privacy_notice_seen: true });
  const recordingsDir = path.join(userDataDir, 'recordings');

  const { app, page } = await launchApp({ fakeAudio: true, releaseHighlightsSeen: true });
  const support = await page.evaluate(() => (window as StenoWindow).stenoai.recording.getSystemAudioSupport());
  if (!support?.supported) {
    // eslint-disable-next-line no-console
    console.warn('[t2] SKIPPED page hangs after Stop: renderer-driven capture unsupported on this host.');
  }
  test.skip(!support?.supported, 'system-audio path unsupported on this runner');

  type Boxes = { quitBoxes?: string[]; quitBoxAnswer?: number };
  await app.evaluate(({ dialog }) => {
    const boxes: string[] = ((globalThis as Boxes).quitBoxes = []);
    dialog.showMessageBox = (async (...args: unknown[]) => {
      boxes.push((args.at(-1) as { message: string }).message);
      return { response: (globalThis as Boxes).quitBoxAnswer ?? 0, checkboxChecked: false };
    }) as typeof dialog.showMessageBox;
  });
  const boxes = () => app.evaluate(() => (globalThis as Boxes).quitBoxes);

  await settleSetupGate(page);
  const started = await page.evaluate(() => (window as StenoWindow).stenoai.recording.start('Hang test'));
  expect(started.success, started.error).toBe(true);
  await expect
    .poll(() => recordingsOf(recordingsDir).map((f) => statSync(path.join(recordingsDir, f)).size)[0] ?? 0, {
      timeout: 20_000,
    })
    .toBeGreaterThan(0);

  // The page gets the Stop and hangs before it can hand the recording over.
  const pageLog: string[] = [];
  page.on('console', (msg) => pageLog.push(msg.text()));
  await page.evaluate(() => {
    (window as StenoWindow).stenoai.on.recordingStopRequested(() => {
      console.log('e2e: page hangs');
      for (;;);
    });
    void (window as StenoWindow).stenoai.recording.stop();
  });
  await expect.poll(() => pageLog).toContain('e2e: page hangs');

  // 8 s for the handover, then 5 s for the page to draw the question.
  await app.evaluate(({ app: electronApp }) => electronApp.quit());
  await expect.poll(boxes, { timeout: 25_000 }).toEqual(['Recording in progress']);
  expect(app.process().exitCode, 'Cancel keeps the app running').toBeNull();

  await app.evaluate(() => { (globalThis as Boxes).quitBoxAnswer = 1; });
  const exited = exitOf(app);
  await app.evaluate(({ app: electronApp }) => electronApp.quit());
  expect(await exited, 'a clean quit, not a crash').toEqual({ code: 0, signal: null });
  expect(recordingsOf(recordingsDir), 'the audio is kept').toHaveLength(1);
});
