'use strict';
// "Try again" on a failed recording runs on a copy of it. Once that run is
// done, the original follows what process-streaming did with the copy: gone
// when the copy is gone (keep_recordings off), kept when the copy was kept.
// This runs main.js's own removeRetriedOriginal and process-recording handler,
// extracted from the source.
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
const fn = (name) => file.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === name);

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'try-again-audio-'));
  const recordingsDir = path.join(dir, 'recordings');
  fs.mkdirSync(recordingsDir);
  const original = path.join(recordingsDir, 'meeting.wav');
  fs.writeFileSync(original, 'RIFF');
  const copy = path.join(recordingsDir, 'meeting-1.wav');
  return { dir, recordingsDir, original, copy, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function remover() {
  assert.ok(fn('removeRetriedOriginal'), 'removeRetriedOriginal must exist');
  const sandbox = { fs, pendingRecordings, sendDebugLog() {} };
  vm.runInNewContext(fn('removeRetriedOriginal').getText(file), sandbox);
  return sandbox.removeRetriedOriginal;
}

function handler(t, queued, { copy } = {}) {
  const handlerCall = find(file, (node) =>
    ts.isCallExpression(node) && node.expression.getText(file) === 'ipcMain.handle' &&
    node.arguments[0].text === 'process-recording');
  const sandbox = {
    fs, path, os, crypto, pendingRecordings,
    IMPORT_AUDIO_EXTENSIONS: ['wav'],
    resolveRecordingsDir: () => t.recordingsDir,
    summaryFileForAudio: (audio) => `${audio}_summary.md`,
    copyImportIntoRecordings: copy || (async (from) => { fs.copyFileSync(from, t.copy); return t.copy; }),
    addToProcessingQueue: (...args) => { queued.push(args); return true; },
    storageGate: createStorageGate(),
    sendDebugLog() {}, trackEvent() {}, classifyErrorReason: () => 'x',
    ipcMain: { handle: (_name, h) => { sandbox.handler = h; } },
  };
  vm.runInNewContext(`${fn('writePrivateTemp').getText(file)}\n${handlerCall.getText(file)};`, sandbox);
  return sandbox.handler;
}
const retryOfArg = (call) => [...(call[7]?.retryOf ?? [])].map((o) => o.path);
const LATER = Date.now() + 60_000;
const at = (p) => ({ path: p, at: LATER });

test('Try again on a failed recording queues the copy with the original it stands for', async () => {
  const t = setup();
  const queued = [];
  try {
    // A failed run leaves the recording marked as waiting.
    pendingRecordings.markPending(t.original, { sessionName: 'Weekly', notesText: null, queued: true });
    assert.equal((await handler(t, queued)({}, t.original, 'Weekly')).success, true);
    assert.equal(queued[0][0], t.copy);
    assert.deepEqual(retryOfArg(queued[0]), [fs.realpathSync(t.original)]);
  } finally { t.cleanup(); }
});

test('the retry time is taken before the copy starts', async () => {
  const t = setup();
  const queued = [];
  try {
    pendingRecordings.markPending(t.original, { sessionName: 'Weekly', notesText: null, queued: true });
    let copyStarted = 0;
    // A long copy: a file put under the original's name meanwhile is newer.
    const copy = async (from) => {
      copyStarted = Date.now();
      await new Promise((r) => setTimeout(r, 30));
      fs.copyFileSync(from, t.copy);
      return t.copy;
    };
    assert.equal((await handler(t, queued, { copy })({}, t.original, 'Weekly')).success, true);
    assert.ok(queued[0][7].retryOf[0].at <= copyStarted);
  } finally { t.cleanup(); }
});

test('Try again on a copy whose run failed again also stands for the first recording', async () => {
  const t = setup();
  const queued = [];
  try {
    const first = path.join(t.recordingsDir, 'meeting-0.wav');
    fs.writeFileSync(first, 'RIFF');
    // t.original is the copy of an earlier Try again of `first`, and failed.
    pendingRecordings.markPending(t.original, {
      sessionName: 'Weekly', notesText: null, queued: true, retryOf: [at(fs.realpathSync(first))],
    });
    assert.equal((await handler(t, queued)({}, t.original, 'Weekly')).success, true);
    assert.deepEqual(retryOfArg(queued[0]), [fs.realpathSync(t.original), fs.realpathSync(first)]);
  } finally { t.cleanup(); }
});

test('a marker that cannot be read just now holds the retry back', async () => {
  const t = setup();
  const queued = [];
  try {
    // Something there that cannot be read as a file (EISDIR here, a lock or
    // a permission elsewhere).
    fs.mkdirSync(pendingRecordings.markerPath(t.original));
    let copied = false;
    const copy = async () => { copied = true; return t.copy; };
    const result = await handler(t, queued, { copy })({}, t.original, 'Weekly');
    assert.equal(result.success, false);
    assert.equal(copied, false, 'nothing copied');
    assert.equal(queued.length, 0, 'nothing queued');
  } finally { t.cleanup(); }
});

test('a recording kept in recordings/ and imported again is no retry', async () => {
  const t = setup();
  const queued = [];
  try {
    // No marker: it was processed and kept (keep_recordings was on).
    assert.equal((await handler(t, queued)({}, t.original, 'Weekly')).success, true);
    assert.deepEqual(retryOfArg(queued[0]), []);
  } finally { t.cleanup(); }
});

test('an import from outside recordings/ names no original to remove', async () => {
  const t = setup();
  const outside = path.join(t.dir, 'interview.wav');
  fs.writeFileSync(outside, 'RIFF');
  pendingRecordings.markPending(outside, { sessionName: 'Interview', notesText: null });
  const queued = [];
  try {
    assert.equal((await handler(t, queued)({}, outside, 'Interview')).success, true);
    assert.deepEqual(retryOfArg(queued[0]), []);
  } finally { t.cleanup(); }
});

test('a re-mark keeps the originals of a Try again copy', () => {
  const t = setup();
  try {
    pendingRecordings.markPending(t.copy, { sessionName: 'Weekly', notesText: null, retryOf: [at(t.original)] });
    pendingRecordings.markPending(t.copy, { sessionName: 'Weekly', queued: true });
    assert.deepEqual(pendingRecordings.retriedOriginals(t.copy), [at(t.original)]);
  } finally { t.cleanup(); }
});

test('the original goes once the run removed the copy', () => {
  const t = setup();
  try {
    // process-streaming deleted the copy after a successful transcribe.
    assert.equal(remover()({ audioFile: t.copy, retryOf: [at(t.original)] }), 1);
    assert.equal(fs.existsSync(t.original), false);
  } finally { t.cleanup(); }
});

test('the original stays while the copy was kept', () => {
  const t = setup();
  try {
    // keep_recordings on, a live transcript, a gap, or a failed transcribe.
    fs.writeFileSync(t.copy, 'RIFF');
    assert.equal(remover()({ audioFile: t.copy, retryOf: [at(t.original)] }), 0);
    assert.equal(fs.existsSync(t.original), true);
  } finally { t.cleanup(); }
});

test('an original that still holds typed notes in its marker stays', () => {
  const t = setup();
  try {
    pendingRecordings.markPending(t.original, { sessionName: 'Weekly', notesText: 'typed' });
    assert.equal(remover()({ audioFile: t.copy, retryOf: [at(t.original)] }), 0);
    assert.equal(fs.existsSync(t.original), true);
  } finally { t.cleanup(); }
});

test('every original of the chain goes, unless its marker keeps notes', () => {
  const t = setup();
  try {
    const first = path.join(t.recordingsDir, 'meeting-0.wav');
    const notes = path.join(t.recordingsDir, 'meeting-n.wav');
    fs.writeFileSync(first, 'RIFF');
    fs.writeFileSync(notes, 'RIFF');
    pendingRecordings.markPending(notes, { sessionName: 'Weekly', notesText: 'typed' });
    assert.equal(remover()({ audioFile: t.copy, retryOf: [at(t.original), at(first), at(notes)] }), 2);
    assert.equal(fs.existsSync(t.original), false);
    assert.equal(fs.existsSync(first), false);
    assert.equal(fs.existsSync(notes), true);
  } finally { t.cleanup(); }
});

test('a recording put under the name of an original after the retry stays', () => {
  const t = setup();
  try {
    const before = fs.statSync(t.original).mtimeMs - 1000;
    assert.equal(remover()({ audioFile: t.copy, retryOf: [{ path: t.original, at: before }] }), 0);
    assert.equal(fs.existsSync(t.original), true);
  } finally { t.cleanup(); }
});

test('an older file moved under the name of an original after the retry stays', (ctx) => {
  const t = setup();
  try {
    const older = path.join(t.dir, 'older.wav');
    fs.writeFileSync(older, 'RIFF');
    const old = new Date(Date.now() - 3600_000);
    fs.utimesSync(older, old, old);
    fs.rmSync(t.original);
    const pause = () => { const until = Date.now() + 30; while (Date.now() < until) { /* wait */ } };
    pause();
    // Retried after older.wav was last changed, before it was moved.
    const retriedAt = Date.now();
    assert.ok(fs.statSync(older).ctimeMs < retriedAt);
    pause();
    fs.renameSync(older, t.original); // keeps its mtime, the change time is now
    const moved = fs.statSync(t.original);
    if (Math.max(moved.mtimeMs, moved.ctimeMs) <= retriedAt) {
      ctx.skip('the file system keeps times too coarse to tell the move apart');
      return;
    }
    assert.equal(remover()({ audioFile: t.copy, retryOf: [{ path: t.original, at: retriedAt }] }), 0);
    assert.equal(fs.existsSync(t.original), true);
  } finally { t.cleanup(); }
});

test('a link put under the name of an original after the retry stays', (ctx) => {
  const t = setup();
  try {
    const older = path.join(t.dir, 'older.wav');
    fs.writeFileSync(older, 'RIFF');
    const old = new Date(Date.now() - 3600_000);
    fs.utimesSync(older, old, old);
    fs.rmSync(t.original);
    const pause = () => { const until = Date.now() + 30; while (Date.now() < until) { /* wait */ } };
    pause();
    const retriedAt = Date.now(); // after older.wav last changed
    pause();
    try { fs.symlinkSync(older, t.original); } catch (_) { ctx.skip('no symlinks here'); return; }
    assert.equal(remover()({ audioFile: t.copy, retryOf: [{ path: t.original, at: retriedAt }] }), 0);
    assert.equal(fs.existsSync(older), true);
    assert.equal(fs.lstatSync(t.original).isSymbolicLink(), true);
  } finally { t.cleanup(); }
});

test('a job that is no retry removes nothing', () => {
  const t = setup();
  try {
    assert.equal(remover()({ audioFile: t.copy }), 0);
    assert.equal(fs.existsSync(t.original), true);
  } finally { t.cleanup(); }
});

test('a finished run applies it to its job', () => {
  const close = find(file, (node) => ts.isCallExpression(node) && node.expression.getText(file) === 'proc.on'
    && node.arguments[0]?.text === 'close' && node.arguments[1]?.getText(file).includes('Completed streaming processing'));
  assert.ok(close, 'the process-streaming close handler must exist');
  const success = find(close, (node) => ts.isIfStatement(node) && node.expression.getText(file) === 'code === 0');
  assert.match(success.thenStatement.getText(file), /removeRetriedOriginal\(currentProcessingJob\)/);
});
