'use strict';
// "Try again" on a failed recording re-queues a copy of it. The typed notes
// its marker keeps go along with the copy, and the original's marker goes only
// once the copy's marker holds those notes: otherwise the original keeps them.
// This runs main.js's own process-recording handler, extracted from the source.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const vm = require('node:vm');
const ts = require('typescript');
const pendingRecordings = require('./pending-recordings');
const { createStorageGate } = require('./storage-gate');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

function find(node, match) {
  if (match(node)) return node;
  return ts.forEachChild(node, (child) => find(child, match));
}

const writePrivateTemp = file.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === 'writePrivateTemp');
const handlerCall = find(file, (node) =>
  ts.isCallExpression(node) && node.expression.getText(file) === 'ipcMain.handle' &&
  node.arguments[0].text === 'process-recording');
assert.ok(handlerCall, 'the process-recording handler must exist');

function load({ queue, unreadable = false }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'try-again-'));
  const recordingsDir = path.join(dir, 'recordings');
  fs.mkdirSync(recordingsDir);
  const original = path.join(recordingsDir, 'meeting.wav');
  fs.writeFileSync(original, 'RIFF');
  const copy = path.join(recordingsDir, 'meeting-copy.wav');
  const queued = [];
  const sandbox = {
    fs, path, os, crypto,
    // A marker that cannot be read just now reads as undefined (not null).
    pendingRecordings: unreadable
      ? { ...pendingRecordings, pendingNotes: (f) => (unreadable === 'both' || f === original ? undefined : pendingRecordings.pendingNotes(f)) }
      : pendingRecordings,
    IMPORT_AUDIO_EXTENSIONS: ['wav'],
    resolveRecordingsDir: () => recordingsDir,
    summaryFileForAudio: () => path.join(dir, 'meeting_summary.md'),
    copyImportIntoRecordings: async (from) => { fs.copyFileSync(from, copy); return copy; },
    addToProcessingQueue: (audioFile, sessionName, notesFile) => {
      queued.push({ audioFile, sessionName, notesFile });
      return queue(audioFile, sessionName, notesFile);
    },
    storageGate: createStorageGate(),
    sendDebugLog() {},
    trackEvent() {},
    classifyErrorReason: () => 'x',
    ipcMain: { handle: (_name, fn) => { sandbox.handler = fn; } },
  };
  vm.runInNewContext(`${writePrivateTemp.getText(file)}\n${handlerCall.getText(file)};`, sandbox);
  return { sandbox, original, copy, queued, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('the notes go with the copy and the original marker goes', async () => {
  // As addToProcessingQueue does: the copy's marker takes the job's notes.
  const t = load({
    queue: (audioFile, sessionName, notesFile) => pendingRecordings.markPending(audioFile, {
      sessionName, notesText: fs.readFileSync(notesFile, 'utf-8'),
    }),
  });
  try {
    pendingRecordings.markPending(t.original, { sessionName: 'Weekly', notesText: 'typed' });
    assert.equal((await t.sandbox.handler({}, t.original, 'Weekly')).success, true);
    assert.equal(pendingRecordings.pendingNotes(t.copy), 'typed');
    assert.equal(fs.existsSync(pendingRecordings.markerPath(t.original)), false);
  } finally { t.cleanup(); }
});

test('the notes snapshot for the copy is private', async () => {
  let mode;
  const t = load({
    queue: (audioFile, sessionName, notesFile) => {
      mode = fs.statSync(notesFile).mode & 0o777;
      fs.rmSync(notesFile);
      return pendingRecordings.markPending(audioFile, { sessionName });
    },
  });
  try {
    pendingRecordings.markPending(t.original, { sessionName: 'Weekly', notesText: 'typed' });
    assert.equal((await t.sandbox.handler({}, t.original, 'Weekly')).success, true);
    if (process.platform !== 'win32') assert.equal(mode, 0o600);
  } finally { t.cleanup(); }
});

test('when the copy was marked without the notes the original keeps them', async () => {
  // The copy's marker was written, but its notes could not be read back.
  const t = load({
    queue: (audioFile, sessionName) => pendingRecordings.markPending(audioFile, { sessionName }),
  });
  try {
    pendingRecordings.markPending(t.original, { sessionName: 'Weekly', notesText: 'typed' });
    assert.equal((await t.sandbox.handler({}, t.original, 'Weekly')).success, true);
    assert.equal(pendingRecordings.pendingNotes(t.original), 'typed');
  } finally { t.cleanup(); }
});

test('without notes the original marker goes once the copy is marked', async () => {
  const t = load({
    queue: (audioFile, sessionName) => pendingRecordings.markPending(audioFile, { sessionName }),
  });
  try {
    pendingRecordings.markPending(t.original, { sessionName: 'Weekly' });
    assert.equal((await t.sandbox.handler({}, t.original, 'Weekly')).success, true);
    assert.equal(fs.existsSync(pendingRecordings.markerPath(t.original)), false);
  } finally { t.cleanup(); }
});

test('when the original marker cannot be read it is kept', async () => {
  const t = load({
    unreadable: true,
    queue: (audioFile, sessionName) => pendingRecordings.markPending(audioFile, { sessionName }),
  });
  try {
    pendingRecordings.markPending(t.original, { sessionName: 'Weekly', notesText: 'typed' });
    assert.equal((await t.sandbox.handler({}, t.original, 'Weekly')).success, true);
    assert.equal(pendingRecordings.pendingNotes(t.original), 'typed');
  } finally { t.cleanup(); }
});

test('when neither marker can be read the original is kept', async () => {
  const t = load({
    unreadable: 'both',
    queue: (audioFile, sessionName) => pendingRecordings.markPending(audioFile, { sessionName }),
  });
  try {
    pendingRecordings.markPending(t.original, { sessionName: 'Weekly', notesText: 'typed' });
    assert.equal((await t.sandbox.handler({}, t.original, 'Weekly')).success, true);
    assert.equal(fs.existsSync(pendingRecordings.markerPath(t.original)), true);
  } finally { t.cleanup(); }
});

for (const [what, { notesOnNote = true, note }, kept] of [
  ['notes cleared on the note of the failed recording do not come back', { note: '---\ntitle: "Weekly"\n---\n\n## Transcript\n\nlive\n' }, null],
  ['notes still on the note go along', { note: '---\ntitle: "Weekly"\n---\n\n## User Notes\n\ntyped\n' }, 'typed'],
  ['a note that never had the notes does not drop them', { notesOnNote: false, note: '---\ntitle: "Weekly"\n---\n\n## Transcript\n\nlive\n' }, 'typed'],
  ['a missing note does not drop the notes', {}, 'typed'],
  ['a note that is not whole does not drop the notes', { note: '' }, 'typed'],
]) {
  test(what, async () => {
    const t = load({
      queue: (audioFile, sessionName, notesFile) => pendingRecordings.markPending(audioFile, {
        sessionName, notesText: notesFile ? fs.readFileSync(notesFile, 'utf-8') : undefined,
      }),
    });
    try {
      pendingRecordings.markPending(t.original, { sessionName: 'Weekly', notesText: 'typed', notesOnNote });
      if (note !== undefined) fs.writeFileSync(t.sandbox.summaryFileForAudio(), note);
      assert.equal((await t.sandbox.handler({}, t.original, 'Weekly')).success, true);
      assert.equal(pendingRecordings.pendingNotes(t.copy), kept);
      assert.equal(fs.existsSync(pendingRecordings.markerPath(t.original)), false);
    } finally { t.cleanup(); }
  });
}
