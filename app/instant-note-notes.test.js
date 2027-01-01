'use strict';
// Stop writes a Parakeet recording's instant note from the notes draft on
// disk before the renderer flushed the notes typed last; the handoff that
// follows (queueSystemAudioRecording) must put the flushed draft into that
// note, which the pipeline and the next launch take the notes from. The last
// tests run main.js's own queueSystemAudioRecording, extracted from the source.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const pendingRecordings = require('./pending-recordings');
const { userNotesFilePath, takeDraft } = require('./notes-file');

// As writeInstantPlaceholderNote writes it.
function instantNote(notes, { processing = true } = {}) {
  return [
    '---',
    'title: "Weekly"',
    'is_live_transcript: true',
    ...(processing ? ['processing: true'] : []),
    'notes_generated: false',
    '---',
    '',
    '## Transcript',
    '',
    'live text',
    ...(notes ? ['', '## User Notes', '', notes] : []),
  ].join('\n') + '\n';
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'instant-notes-'));
}

const sync = () => require('./instant-note-notes').syncInstantNoteNotes;

test('the flushed draft replaces the notes Stop wrote', () => {
  const dir = tempDir();
  try {
    const note = path.join(dir, 'a_summary.md');
    fs.writeFileSync(note, instantNote('Ask Dana'));
    assert.equal(sync()(note, 'Ask Dana', 'Ask Dana about the budget\n'), 'updated');
    const raw = fs.readFileSync(note, 'utf-8');
    assert.ok(raw.endsWith('## User Notes\n\nAsk Dana about the budget\n'), raw);
    assert.ok(raw.includes('processing: true\n') && raw.includes('## Transcript\n\nlive text'), raw);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('section names typed in My notes stay one level down, in what Stop wrote and in the flush', () => {
  const dir = tempDir();
  try {
    const note = path.join(dir, 'a_summary.md');
    fs.writeFileSync(note, instantNote('Ask Dana\n\n### Transcript\n\nmine'));
    const typed = 'Ask Dana\n\n## Transcript\n\nmine';
    assert.equal(sync()(note, typed, `${typed}, all\n\n## User Notes\n\nlast`), 'updated');
    const raw = fs.readFileSync(note, 'utf-8');
    assert.ok(raw.endsWith('\n## User Notes\n\nAsk Dana\n\n### Transcript\n\nmine, all\n\n### User Notes\n\nlast\n'), raw);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('notes cleared before Stop leave the note without notes', () => {
  const dir = tempDir();
  try {
    const note = path.join(dir, 'a_summary.md');
    fs.writeFileSync(note, instantNote('Ask Dana'));
    assert.equal(sync()(note, 'Ask Dana', ''), 'updated');
    const raw = fs.readFileSync(note, 'utf-8');
    assert.ok(!raw.includes('## User Notes') && raw.endsWith('live text\n'), raw);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('notes typed only at the end get a notes section', () => {
  const dir = tempDir();
  try {
    const note = path.join(dir, 'a_summary.md');
    fs.writeFileSync(note, instantNote(''));
    assert.equal(sync()(note, '', 'late'), 'updated');
    assert.ok(fs.readFileSync(note, 'utf-8').endsWith('live text\n\n## User Notes\n\nlate\n'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('notes Stop wrote with Windows line ends still count as untouched', () => {
  const dir = tempDir();
  try {
    const note = path.join(dir, 'a_summary.md');
    fs.writeFileSync(note, instantNote('one\r\ntwo'));
    assert.equal(sync()(note, 'one\r\ntwo', 'one\r\ntwo'), 'same');
    assert.equal(sync()(note, 'one\r\ntwo', 'one\r\ntwo\r\nthree'), 'updated');
    assert.ok(fs.readFileSync(note, 'utf-8').endsWith('## User Notes\n\none\ntwo\nthree\n'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a note edited since Stop, or already processed, is left alone', () => {
  const dir = tempDir();
  try {
    const note = path.join(dir, 'a_summary.md');
    const edited = instantNote('Edited on the note');
    fs.writeFileSync(note, edited);
    assert.equal(sync()(note, 'Ask Dana', 'Ask Dana about the budget'), 'edited');
    assert.equal(fs.readFileSync(note, 'utf-8'), edited);
    const done = instantNote('Ask Dana', { processing: false });
    fs.writeFileSync(note, done);
    assert.equal(sync()(note, 'Ask Dana', 'Ask Dana about the budget'), 'done');
    assert.equal(fs.readFileSync(note, 'utf-8'), done);
    assert.equal(sync()(path.join(dir, 'missing_summary.md'), 'Ask Dana', 'x'), 'missing');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ── main.js wiring ───────────────────────────────────────────────────────
const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const queueFn = (function find(node) {
  if (ts.isFunctionDeclaration(node) && node.name?.text === 'queueSystemAudioRecording') return node;
  return ts.forEachChild(node, find);
})(file);
assert.ok(queueFn, 'queueSystemAudioRecording must exist');

function handoff({ stopNotes, draft, engine = 'parakeet', syncFails = false }) {
  const dir = tempDir();
  const outputDir = path.join(dir, 'output');
  const recordingsDir = path.join(dir, 'recordings');
  fs.mkdirSync(outputDir);
  fs.mkdirSync(recordingsDir);
  const audio = path.join(recordingsDir, 'sysaudio-1-Weekly.webm');
  fs.writeFileSync(audio, 'webm');
  const note = path.join(outputDir, 'sysaudio-1-Weekly_summary.md');
  // What Stop did: the instant note from the draft as it was then.
  fs.writeFileSync(note, instantNote(stopNotes));
  // What the renderer's flush did a moment later.
  fs.writeFileSync(userNotesFilePath(outputDir, 'Weekly'), draft);
  const queued = [];
  const debugLog = [];
  const sandbox = {
    fs, path, os, pendingRecordings, userNotesFilePath, takeDraft,
    instantNoteNotes: new Map([[note, stopNotes]]),
    syncInstantNoteNotes: (...args) => {
      if (syncFails) throw new Error('disk full');
      return sync()(...args);
    },
    sendDebugLog: (m) => { debugLog.push(m); },
    trackEvent() {},
    lastClosedSysAudio: null,
    classifyErrorReason: () => "x",
    getAllowedBaseDirs: () => [dir],
    validateSafeFilePath: () => true,
    ALLOW_E2E_PATH_SEAMS: false,
    getOutputDir: () => outputDir,
    snapshotLiveTranscriptForFallback: async () => null,
    currentRecordingAppendTarget: null,
    loadTranscriptionEngine: () => engine,
    summaryFileForAudio: (a) => path.join(outputDir, `${path.basename(a, path.extname(a))}_summary.md`),
    addToProcessingQueue: (...args) => { queued.push(args); },
    result: null,
  };
  vm.runInNewContext(`${queueFn.getText(file)}; result = queueSystemAudioRecording;`, sandbox);
  return {
    run: () => sandbox.result(audio, 'Weekly'),
    note,
    queued,
    debugLog,
    cleanup: () => {
      for (const [, , jobNotes] of queued) if (jobNotes) fs.rmSync(jobNotes, { force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('the handoff puts the notes typed last into the instant note', async () => {
  const t = handoff({ stopNotes: 'Ask Dana', draft: 'Ask Dana about the budget' });
  try {
    const r = await t.run();
    assert.equal(r.success, true, `${r.error} ${t.debugLog.join(" | ")}`);
    assert.ok(fs.readFileSync(t.note, 'utf-8').endsWith('## User Notes\n\nAsk Dana about the budget\n'));
    assert.equal(t.queued.length, 1);
    const jobNotes = t.queued[0][2];
    assert.equal(fs.readFileSync(jobNotes, 'utf-8'), 'Ask Dana about the budget');
  } finally { t.cleanup(); }
});

test('notes cleared just before Stop are cleared in the instant note too', async () => {
  // A finished recording of the same name no longer resets this recording's
  // draft, so an empty flush is the user's own.
  const t = handoff({ stopNotes: 'Ask Dana', draft: '' });
  try {
    const r = await t.run();
    assert.equal(r.success, true, `${r.error} ${t.debugLog.join(" | ")}`);
    assert.ok(!fs.readFileSync(t.note, 'utf-8').includes('## User Notes'));
  } finally { t.cleanup(); }
});

test('the handoff updates the instant note after a switch away from Parakeet', async () => {
  // process-streaming prefers the instant note's notes whatever the engine.
  const t = handoff({ stopNotes: 'Ask Dana', draft: 'Ask Dana about the budget', engine: 'whisper' });
  try {
    const r = await t.run();
    assert.equal(r.success, true, `${r.error} ${t.debugLog.join(" | ")}`);
    assert.ok(fs.readFileSync(t.note, 'utf-8').endsWith('## User Notes\n\nAsk Dana about the budget\n'));
  } finally { t.cleanup(); }
});

for (const [what, options, before, expected] of [
  ['it had them from Stop', { draft: 'Ask Dana' }, null, true],
  ['the handoff put them there', {}, null, true],
  ['they were cleared between Stop and the handoff', { draft: 'Ask Dana' }, (t) => fs.writeFileSync(t.note, instantNote('')), true],
  ['the note could not take the ones typed last', { syncFails: true }, null, false],
  ['the note is gone', {}, (t) => fs.rmSync(t.note), false],
  ['the note was edited before it got the ones typed last', {}, (t) => fs.writeFileSync(t.note, instantNote('')), false],
]) {
  test(`the job knows whether the note had its notes: ${what}`, async () => {
    const t = handoff({ stopNotes: 'Ask Dana', draft: 'Ask Dana about the budget', ...options });
    try {
      before?.(t);
      const r = await t.run();
      assert.equal(r.success, true, r.error);
      assert.equal(t.queued[0][7].notesOnNote, expected);
    } finally { t.cleanup(); }
  });
}
