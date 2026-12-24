import type { Page } from '@playwright/test';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { test, expect } from '../fixtures/electron';
import { BACKEND, runBackend } from '../fixtures/backend';
import { makeWav } from '../fixtures/make-wav';
import { realUserDataDir, fileSig } from '../fixtures/real-user-data';
import { enableDeterministicRecording, writeUserConfig, MODEL_FREE_ASR } from '../fixtures/user-config';

/**
 * T2 - notes typed while a recording is continued into an existing note. They
 * belong at the end of that note's My notes, whether or not anybody spoke.
 *
 * Model-free (see continue-recording.t2): a silent stereo wav skips the ASR
 * model, and --live-transcript stands in for speech.
 */

type StenoWindow = Window & {
  stenoai: {
    recording: {
      start: (name: string, trigger: string, appendTo: string) => Promise<{ success: boolean; error?: string }>;
      stop: () => Promise<{ success: boolean }>;
      processSystemAudio: (file: string, name: string) => Promise<{ success: boolean; error?: string }>;
      getQueue: () => Promise<{ isProcessing: boolean; queueSize: number }>;
    };
    meetings: {
      saveNotes: (name: string, notes: string) => Promise<{ success: boolean; path?: string }>;
      update: (file: string, updates: Record<string, string>) => Promise<{ success: boolean; user_notes?: string }>;
    };
  };
};

const TYPED = '## Todo\n\nCall Dana';
const SPEECH = 'Back after the break. One more decision: the pricing page copy is final.';
const NOTE = [
  '---', 'title: "Planning"', 'duration_seconds: 60', '---', '',
  '## Summary', '', 'Beta ships next week.', '',
  '## Transcript', '', 'We agreed the beta ships next week.', '',
  '## User Notes', '', 'Earlier note', '',
].join('\n');
const JSON_NOTE = {
  session_info: { name: 'Planning', duration_seconds: 60 },
  summary: 'Beta ships next week.',
  transcript: 'We agreed the beta ships next week.',
  user_notes: 'Earlier note',
};

function setUp(userDataDir: string, extension: 'md' | 'json') {
  const outputDir = path.join(userDataDir, 'output');
  const recordingsDir = path.join(userDataDir, 'recordings');
  mkdirSync(outputDir, { recursive: true });
  mkdirSync(recordingsDir, { recursive: true });
  const note = path.join(outputDir, `planning_summary.${extension}`);
  writeFileSync(note, extension === 'md' ? NOTE : JSON.stringify(JSON_NOTE), 'utf-8');
  const wav = path.join(recordingsDir, 'segment2.wav');
  makeWav(wav, { seconds: 4, amplitude: 0, channels: 2 });
  return { note, wav };
}

/** The transcript and My notes of a note on disk. */
function read(note: string): { transcript: string; notes: string } {
  const text = readFileSync(note, 'utf-8').replace(/\r\n/g, '\n');
  if (note.endsWith('.json')) {
    const data = JSON.parse(text);
    return { transcript: data.transcript, notes: data.user_notes ?? '' };
  }
  const [head, notes = ''] = text.split('\n## User Notes\n');
  return { transcript: head.split('\n## Transcript\n')[1].trim(), notes: notes.trim() };
}

/** Stop the recording at the end of a test. That queues the fake microphone
 *  audio, so point the job at a closed local port: an on-device engine would
 *  download its model for it. */
async function stopWithoutModel(userDataDir: string, page: Page) {
  writeUserConfig(userDataDir, { transcription_engine: 'openai-asr', openai_asr_api_url: 'http://127.0.0.1:9/v1' });
  await page.evaluate(() => (window as StenoWindow).stenoai.recording.stop());
}

for (const extension of ['md', 'json'] as const) {
  for (const speech of [true, false]) {
    test(`typed notes reach the continued ${extension} note ${speech ? 'with' : 'without'} speech`, async ({
      userDataDir,
    }) => {
      test.setTimeout(120_000);
      test.skip(!existsSync(BACKEND), 'backend bundle not built');
      const realDirBefore = fileSig(realUserDataDir());
      writeUserConfig(userDataDir, { ai_provider: 'local', auto_summarize_enabled: false, ...MODEL_FREE_ASR });
      const { note, wav } = setUp(userDataDir, extension);
      const typed = path.join(userDataDir, 'typed.txt');
      writeFileSync(typed, TYPED, 'utf-8');
      const args = ['process-streaming', wav, '--name', 'Planning', '--notes', typed, '--append-to', note];
      if (speech) {
        const live = path.join(userDataDir, 'live.txt');
        writeFileSync(live, SPEECH, 'utf-8');
        args.push('--live-transcript', live);
      }

      const before = read(note);
      const result = await runBackend(args, userDataDir);
      expect(result.stdout, result.stderr).toContain(speech ? `SAVED:${note}` : 'CONTINUATION_SILENT');

      const after = read(note);
      expect(after.notes).toBe(`Earlier note\n\n${TYPED}`);
      if (speech) expect(after.transcript).toContain(SPEECH);
      else expect(after.transcript).toBe(before.transcript);
      expect(fileSig(realUserDataDir())).toBe(realDirBefore);
    });
  }
}

test('the app keeps notes typed during a silent continuation, with My notes open', async ({
  launchApp,
  userDataDir,
}) => {
  test.setTimeout(120_000);
  test.skip(!existsSync(BACKEND), 'backend bundle not built');
  enableDeterministicRecording(userDataDir);
  writeUserConfig(userDataDir, { privacy_notice_seen: true });
  const { note, wav } = setUp(userDataDir, 'md');
  const { page } = await launchApp({ fakeAudio: true });

  // Left behind by a recording that was never processed: not for this note.
  const stale = await page.evaluate(
    () => (window as StenoWindow).stenoai.meetings.saveNotes('Planning', 'From another meeting'));
  expect(existsSync(stale.path!)).toBe(true);
  const started = await page.evaluate(
    (file) => (window as StenoWindow).stenoai.recording.start('Planning', 'manual', file), note);
  expect(started).toMatchObject({ success: true });
  expect(existsSync(stale.path!)).toBe(false);
  const outputDir = path.dirname(note);
  const aside = readdirSync(outputDir).filter((name) => /^Planning_notes-\d+\.txt$/.test(name));
  expect(aside.map((name) => readFileSync(path.join(outputDir, name), 'utf-8'))).toEqual(['From another meeting']);
  const draft = await page.evaluate(async ({ file, typed }) => {
    const saved = await (window as StenoWindow).stenoai.meetings.saveNotes('Planning', typed);
    window.location.hash = `#/meetings/${encodeURIComponent(file)}`;
    return saved.path!;
  }, { file: note, typed: TYPED });
  await page.getByTestId('tab-notes').click();
  const input = page.getByTestId('my-notes-input');
  await expect(input).toHaveValue('Earlier note');
  await input.focus();

  // The silent file stands in for what the recorder would have written. The
  // recording ran on Whisper so that no live sidecar started; its processing
  // must not load that model.
  writeUserConfig(userDataDir, MODEL_FREE_ASR);
  const queued = await page.evaluate(
    (audio) => (window as StenoWindow).stenoai.recording.processSystemAudio(audio, 'Planning'), wav);
  expect(queued).toMatchObject({ success: true });
  expect(existsSync(draft), 'the job took the draft').toBe(false);
  await expect
    .poll(async () => (await page.evaluate(() => (window as StenoWindow).stenoai.recording.getQueue())).isProcessing,
      { timeout: 60_000 })
    .toBe(false);
  expect(existsSync(path.join(path.dirname(wav), `.${path.basename(wav)}.pending`))).toBe(false);
  expect(read(note).notes).toBe(`Earlier note\n\n${TYPED}`);

  // The open editor, which had the focus meanwhile, does not save them away...
  await input.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(el.value.length, el.value.length));
  await input.pressSequentially(' today');
  await expect.poll(() => read(note).notes).toBe(`Earlier note today\n\n${TYPED}`);
  // ...and shows them once nobody types.
  await input.blur();
  await expect(input).toHaveValue(`Earlier note today\n\n${TYPED}`);
  await input.fill('Only this');
  await input.blur();
  await expect.poll(() => read(note).notes).toBe('Only this');

  // An older note can hold a section name as it was typed.
  writeFileSync(note, `${NOTE.trimEnd()}\n\n## Transcript\n\npasted\n\nadded\n`, 'utf-8');
  const typedBefore = 'Earlier note\n\n## Transcript\n\npasted';
  expect(await page.evaluate(
    ({ file, base }) => (window as StenoWindow).stenoai.meetings.update(file, { user_notes: `${base}!`, base_user_notes: base }),
    { file: note, base: typedBefore },
  )).toMatchObject({ success: true, user_notes: 'Earlier note\n\n### Transcript\n\npasted!\n\nadded' });

  // An indented name is no heading; the next save still finds what was added.
  const save = (next: string, base: string) => page.evaluate(
    ({ file, notes, seen }) => (window as StenoWindow).stenoai.meetings.update(file, { user_notes: notes, base_user_notes: seen }),
    { file: note, notes: next, seen: base },
  );
  await save('  ## Transcript\nOld', 'Earlier note\n\n### Transcript\n\npasted!');
  await save('  ## Transcript\nOld!', '  ## Transcript\nOld');
  expect(read(note).notes).toMatch(/## Transcript\nOld!\n\nadded$/);
  await stopWithoutModel(userDataDir, page);
});

test('a note that cannot be written keeps the typed notes for the next launch', async ({ launchApp, userDataDir }) => {
  test.setTimeout(120_000);
  test.skip(!existsSync(BACKEND), 'backend bundle not built');
  enableDeterministicRecording(userDataDir);
  writeUserConfig(userDataDir, { privacy_notice_seen: true });
  const { note, wav } = setUp(userDataDir, 'md');
  const { page } = await launchApp({ fakeAudio: true });

  await page.evaluate(async ({ file, typed }) => {
    const { recording, meetings } = (window as StenoWindow).stenoai;
    const started = await recording.start('Planning', 'manual', file);
    if (!started.success) throw new Error(started.error);
    await meetings.saveNotes('Planning', typed);
  }, { file: note, typed: TYPED });
  // Frontmatter that never closes: every writer refuses such a note.
  const broken = NOTE.replace('duration_seconds: 60\n---', 'duration_seconds: 60');
  writeFileSync(note, broken, 'utf-8');
  writeUserConfig(userDataDir, MODEL_FREE_ASR);
  await page.evaluate(
    (audio) => (window as StenoWindow).stenoai.recording.processSystemAudio(audio, 'Planning'), wav);
  await expect
    .poll(async () => (await page.evaluate(() => (window as StenoWindow).stenoai.recording.getQueue())).isProcessing,
      { timeout: 60_000 })
    .toBe(false);
  expect(readFileSync(note, 'utf-8')).toBe(broken);
  const marker = path.join(path.dirname(wav), `.${path.basename(wav)}.pending`);
  expect(JSON.parse(readFileSync(marker, 'utf-8'))).toMatchObject({
    notesText: TYPED,
    appendTo: expect.stringContaining(path.basename(note)),
  });
  await stopWithoutModel(userDataDir, page);
});
