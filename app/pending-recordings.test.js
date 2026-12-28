'use strict';

const test = require('node:test');
const { after, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { markerPath, markPending, clearPending, settleDraft, surfaceUnprocessed } = require('./pending-recordings');

const roots = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true });
});

// writeNote for a pass that must write nothing. Recovery catches a throwing
// writeNote (it keeps the marker), so calls are counted and checked instead.
let unexpectedWrites = [];
const noWrite = (file) => { unexpectedWrites.push(file); };
afterEach(() => {
  const writes = unexpectedWrites;
  unexpectedWrites = [];
  assert.deepStrictEqual(writes, [], 'no note written');
});

function dirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pending-rec-'));
  roots.push(root);
  const recordings = path.join(root, 'recordings');
  const output = path.join(root, 'output');
  fs.mkdirSync(recordings);
  fs.mkdirSync(output);
  const summaryFileFor = (audio) =>
    path.join(output, `${path.basename(audio, path.extname(audio))}_summary.md`);
  return { recordings, output, summaryFileFor };
}

test('the marker is a dotfile beside the audio, so it never matches a note stem', () => {
  const dir = path.join(os.tmpdir(), 'recordings');
  const m = markerPath(path.join(dir, 'sysaudio-1-Call.webm'));
  assert.strictEqual(m, path.join(dir, '.sysaudio-1-Call.webm.pending'));
});

test('mark and clear round-trip, and clear of a missing marker is harmless', () => {
  const { recordings } = dirs();
  const audio = path.join(recordings, 'a.webm');
  assert.strictEqual(markPending(audio, { sessionName: 'Weekly' }), true);
  const info = JSON.parse(fs.readFileSync(markerPath(audio), 'utf-8'));
  assert.strictEqual(info.sessionName, 'Weekly');
  assert.deepStrictEqual(Object.keys(info).sort(), ['appendTo', 'markedAt', 'sessionName'], 'no typed notes in it');
  clearPending(audio);
  assert.strictEqual(fs.existsSync(markerPath(audio)), false);
  assert.doesNotThrow(() => clearPending(audio));
  assert.strictEqual(markPending(path.join(recordings, 'no-such-dir', 'b.webm')), false, 'a failed write says so');
});

test('a marker rewrite cut off half way keeps the marker it replaces', (t) => {
  const { recordings } = dirs();
  const audio = path.join(recordings, 'sysaudio-2-Weekly.webm');
  const continued = path.join(recordings, '..', 'output', 'Weekly_summary.md');
  assert.strictEqual(markPending(audio, { sessionName: 'Weekly', appendTo: continued }), true);
  // A crash or a full disk in the middle of the write: half the bytes land.
  const realWrite = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (file, data, ...rest) => {
    realWrite(file, String(data).slice(0, 10), ...rest);
    throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
  });
  assert.strictEqual(markPending(audio, { sessionName: 'Weekly', appendTo: continued }), false);
  t.mock.restoreAll();
  const info = JSON.parse(fs.readFileSync(markerPath(audio), 'utf-8'));
  assert.strictEqual(info.appendTo, continued, 'the note it continues is still known');
  assert.deepStrictEqual(fs.readdirSync(recordings), [path.basename(markerPath(audio))], 'nothing left behind');
});

test('a recording whose marker name is as long as a name can be is still marked', { skip: process.platform === 'win32' }, () => {
  const { recordings } = dirs();
  // `.` + name + `.pending` is exactly 255 bytes, the usual limit.
  const audio = path.join(recordings, `${'a'.repeat(242)}.wav`);
  assert.strictEqual(path.basename(markerPath(audio)).length, 255);
  assert.strictEqual(markPending(audio, { sessionName: 'Long' }), true);
  assert.deepStrictEqual(fs.readdirSync(recordings), [path.basename(markerPath(audio))]);
});

test('an unprocessed recording without a note gets one, named after the recording', () => {
  const { recordings, summaryFileFor } = dirs();
  const audio = path.join(recordings, 'sysaudio-1-Weekly.webm');
  fs.writeFileSync(audio, 'webm');
  markPending(audio, { sessionName: 'Weekly sync' });
  const written = [];
  const result = surfaceUnprocessed({
    recordingsDir: recordings,
    summaryFileFor,
    writeNote: (file, name) => { written.push({ file, name }); fs.writeFileSync(file, 'note'); },
  });
  assert.deepStrictEqual(written, [{ file: summaryFileFor(audio), name: 'Weekly sync' }]);
  assert.strictEqual(result.surfaced.length, 1);
  assert.strictEqual(fs.existsSync(markerPath(audio)), false);
  assert.strictEqual(fs.existsSync(audio), true, 'the recording itself is never touched');
});

test('typed notes kept with the marker reach the new note, and a re-mark without them keeps them', () => {
  const { recordings, summaryFileFor } = dirs();
  const audio = path.join(recordings, 'sysaudio-5-Standup.webm');
  fs.writeFileSync(audio, 'webm');
  // Stop hands the draft over (it leaves its shared file), then the queue
  // marks the recording again without it, as addToProcessingQueue does.
  markPending(audio, { sessionName: 'Standup', notesText: 'Ask Dana about the budget' });
  markPending(audio, { sessionName: 'Standup' });
  const written = [];
  surfaceUnprocessed({
    recordingsDir: recordings,
    summaryFileFor,
    writeNote: (file, name, notesText) => { written.push({ name, notesText }); fs.writeFileSync(file, 'note'); },
  });
  assert.deepStrictEqual(written, [{ name: 'Standup', notesText: 'Ask Dana about the budget' }]);
  // Without typed notes the note gets none.
  const other = path.join(recordings, 'sysaudio-6-Quiet.webm');
  fs.writeFileSync(other, 'webm');
  markPending(other, { sessionName: 'Quiet' });
  const plain = [];
  surfaceUnprocessed({
    recordingsDir: recordings,
    summaryFileFor,
    writeNote: (file, _name, notesText) => { plain.push(notesText); fs.writeFileSync(file, 'note'); },
  });
  assert.deepStrictEqual(plain, ['']);
});

test('a re-mark that cannot read the marker just now leaves it, typed notes and all', (t) => {
  const { recordings } = dirs();
  const audio = path.join(recordings, 'sysaudio-7-Standup.webm');
  markPending(audio, { sessionName: 'Standup', notesText: 'Ask Dana about the budget' });
  const before = fs.readFileSync(markerPath(audio), 'utf-8');
  const realRead = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...rest) => {
    if (file === markerPath(audio)) throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
    return realRead(file, ...rest);
  });
  assert.strictEqual(markPending(audio, { sessionName: 'Standup' }), false);
  t.mock.restoreAll();
  assert.strictEqual(fs.readFileSync(markerPath(audio), 'utf-8'), before);
});

test('a recording whose note exists (instant note) only loses its marker', () => {
  const { recordings, summaryFileFor } = dirs();
  const audio = path.join(recordings, 'sysaudio-2-Call.webm');
  fs.writeFileSync(audio, 'webm');
  fs.writeFileSync(summaryFileFor(audio), 'existing');
  markPending(audio, { sessionName: 'Call' });
  const result = surfaceUnprocessed({
    recordingsDir: recordings,
    summaryFileFor,
    writeNote: noWrite,
  });
  assert.strictEqual(result.alreadyVisible.length, 1);
  assert.strictEqual(fs.readFileSync(summaryFileFor(audio), 'utf-8'), 'existing');
  assert.strictEqual(fs.existsSync(markerPath(audio)), false);
});

test('a marker whose audio is gone is dropped without a note', () => {
  const { recordings, summaryFileFor } = dirs();
  const audio = path.join(recordings, 'gone.webm');
  markPending(audio, {});
  const result = surfaceUnprocessed({
    recordingsDir: recordings,
    summaryFileFor,
    writeNote: noWrite,
  });
  assert.deepStrictEqual(result.gone, [audio]);
  assert.strictEqual(fs.existsSync(markerPath(audio)), false);
});

test('a failed note write keeps the marker for the next launch; bad markers fall back to "Note"', () => {
  const { recordings, summaryFileFor } = dirs();
  const audio = path.join(recordings, 'c.webm');
  fs.writeFileSync(audio, 'webm');
  fs.writeFileSync(markerPath(audio), '{not json');
  const names = [];
  surfaceUnprocessed({
    recordingsDir: recordings,
    summaryFileFor,
    writeNote: (_f, name) => { names.push(name); throw new Error('disk full'); },
  });
  assert.deepStrictEqual(names, ['Note']);
  assert.strictEqual(fs.existsSync(markerPath(audio)), true);
});

test('no recordings folder yet is not an error, and other dotfiles are ignored', () => {
  const { recordings, summaryFileFor } = dirs();
  fs.writeFileSync(path.join(recordings, '.a.import'), '');
  const r1 = surfaceUnprocessed({ recordingsDir: recordings, summaryFileFor, writeNote: () => {} });
  assert.deepStrictEqual(r1, { surfaced: [], alreadyVisible: [], gone: [], empty: [] });
  const r2 = surfaceUnprocessed({
    recordingsDir: path.join(recordings, 'missing'), summaryFileFor, writeNote: () => {},
  });
  assert.deepStrictEqual(r2, { surfaced: [], alreadyVisible: [], gone: [], empty: [] });
});

test('a recording this launch already works on is left alone', () => {
  const { recordings, summaryFileFor } = dirs();
  const audio = path.join(recordings, 'live.webm');
  fs.writeFileSync(audio, 'webm');
  markPending(audio, { sessionName: 'Live' });
  const result = surfaceUnprocessed({
    recordingsDir: recordings,
    summaryFileFor,
    writeNote: noWrite,
    inUse: (file) => file === audio,
  });
  assert.deepStrictEqual(result, { surfaced: [], alreadyVisible: [], gone: [], empty: [] });
  assert.strictEqual(fs.existsSync(markerPath(audio)), true);
});

test('a continuation already appended to its note (Markdown or JSON) and an empty recording get no note', () => {
  const { recordings, output, summaryFileFor } = dirs();
  const segment = path.join(recordings, 'segment.webm');
  const jsonSegment = path.join(recordings, 'segment2.webm');
  const notYet = path.join(recordings, 'segment3.webm');
  const empty = path.join(recordings, 'empty.webm');
  for (const f of [segment, jsonSegment, notYet]) fs.writeFileSync(f, 'webm');
  fs.writeFileSync(empty, '');
  const mdParent = path.join(output, 'parent_summary.md');
  const jsonParent = path.join(output, 'old_summary.json');
  fs.writeFileSync(mdParent, '---\ntitle: "P"\ncontinued_recordings: ["segment"]\n---\n\n## Transcript\n\nx\n');
  fs.writeFileSync(jsonParent, JSON.stringify({ transcript: 'x', continued_recordings: ['segment2'] }));
  markPending(segment, { sessionName: 'S', appendTo: mdParent });
  markPending(jsonSegment, { sessionName: 'J', appendTo: jsonParent });
  markPending(notYet, { sessionName: 'N', appendTo: jsonParent });
  markPending(empty, { sessionName: 'E' });
  const written = [];
  const result = surfaceUnprocessed({
    recordingsDir: recordings,
    summaryFileFor,
    writeNote: (file) => { written.push(file); fs.writeFileSync(file, 'n'); },
  });
  assert.deepStrictEqual(result.alreadyVisible.sort(), [segment, jsonSegment].sort());
  assert.deepStrictEqual(written, [summaryFileFor(notYet)], 'a segment not in its note yet still gets one');
  assert.deepStrictEqual(result.empty, [empty]);
  for (const f of [segment, jsonSegment, empty]) assert.strictEqual(fs.existsSync(markerPath(f)), false);
});

test('a continuation whose note cannot be read just now keeps its marker', { skip: process.platform === 'win32' }, () => {
  const { recordings, output, summaryFileFor } = dirs();
  const segment = path.join(recordings, 'segment.webm');
  fs.writeFileSync(segment, 'webm');
  const parent = path.join(output, 'parent_summary.md');
  fs.mkdirSync(parent); // reading it fails with EISDIR, not ENOENT
  markPending(segment, { sessionName: 'S', appendTo: parent });
  const result = surfaceUnprocessed({
    recordingsDir: recordings,
    summaryFileFor,
    writeNote: noWrite,
  });
  assert.deepStrictEqual(result, { surfaced: [], alreadyVisible: [], gone: [], empty: [] });
  assert.strictEqual(fs.existsSync(markerPath(segment)), true);
});

test('only a missing recording drops its marker; another stat error keeps it', { skip: process.platform === 'win32' }, () => {
  const { recordings, summaryFileFor } = dirs();
  const looped = path.join(recordings, 'loop.webm');
  fs.symlinkSync(looped, looped); // stat fails with ELOOP, not ENOENT
  markPending(looped, { sessionName: 'L' });
  const result = surfaceUnprocessed({
    recordingsDir: recordings,
    summaryFileFor,
    writeNote: noWrite,
  });
  assert.deepStrictEqual(result.gone, []);
  assert.strictEqual(fs.existsSync(markerPath(looped)), true);
});

test('a marker that cannot be read just now is kept', () => {
  const { recordings, summaryFileFor } = dirs();
  const audio = path.join(recordings, 'unreadable.webm');
  fs.writeFileSync(audio, 'webm');
  fs.mkdirSync(markerPath(audio)); // reading it fails with EISDIR, not ENOENT
  const result = surfaceUnprocessed({
    recordingsDir: recordings,
    summaryFileFor,
    writeNote: noWrite,
  });
  assert.deepStrictEqual(result, { surfaced: [], alreadyVisible: [], gone: [], empty: [] });
  assert.strictEqual(fs.existsSync(markerPath(audio)), true);
});

test('a file name with a backslash is a name on POSIX, not a path', { skip: process.platform === 'win32' }, () => {
  const { recordings, summaryFileFor } = dirs();
  const audio = path.join(recordings, 'client\\meeting.wav');
  fs.writeFileSync(audio, 'wav');
  markPending(audio, { sessionName: 'Client' });
  const result = surfaceUnprocessed({
    recordingsDir: recordings,
    summaryFileFor,
    writeNote: (file) => fs.writeFileSync(file, 'n'),
  });
  assert.strictEqual(result.surfaced.length, 1);
});

// A recording that never reached Stop: its notes are still in the shared draft
// of its name, not in the marker.
function draftStore(texts) {
  const dropped = [];
  return {
    dropped,
    draft: {
      read: (name) => (name in texts ? texts[name] : null),
      drop: (name) => { dropped.push(name); delete texts[name]; },
    },
  };
}

function marker(audio, info) {
  fs.writeFileSync(audio, 'webm');
  fs.writeFileSync(markerPath(audio), JSON.stringify(info));
}

test('a recording that never reached Stop gets the draft of its name, which then goes', () => {
  const { recordings, summaryFileFor } = dirs();
  const audio = path.join(recordings, 'sysaudio-1-Weekly.webm');
  marker(audio, { sessionName: 'Weekly', appendTo: null, markedAt: '2026-12-22T10:00:00.000Z' });
  const store = draftStore({ Weekly: 'typed before the crash' });
  const written = [];
  surfaceUnprocessed({
    recordingsDir: recordings,
    summaryFileFor,
    writeNote: (file, name, notes) => { written.push(notes); fs.writeFileSync(file, 'note'); },
    draft: store.draft,
  });
  assert.deepStrictEqual(written, ['typed before the crash']);
  assert.deepStrictEqual(store.dropped, ['Weekly']);
});

test('the draft stays when the note could not be written', () => {
  const { recordings, summaryFileFor } = dirs();
  const audio = path.join(recordings, 'sysaudio-1-Weekly.webm');
  marker(audio, { sessionName: 'Weekly', appendTo: null, markedAt: '2026-12-22T10:00:00.000Z' });
  const store = draftStore({ Weekly: 'typed' });
  surfaceUnprocessed({
    recordingsDir: recordings,
    summaryFileFor,
    writeNote: () => { throw new Error('EIO'); },
    draft: store.draft,
  });
  assert.deepStrictEqual(store.dropped, []);
  assert.strictEqual(fs.existsSync(markerPath(audio)), true);
});

test('the draft goes to no marker that has notes or is not the newest of its name', () => {
  const { recordings, summaryFileFor, output } = dirs();
  // Older recording of the name, then a newer one whose Stop kept the notes.
  marker(path.join(recordings, 'sysaudio-1-Weekly.webm'),
    { sessionName: 'Weekly', appendTo: null, markedAt: '2026-12-22T09:00:00.000Z' });
  marker(path.join(recordings, 'sysaudio-2-Weekly.webm'),
    { sessionName: 'Weekly', appendTo: null, notesText: 'kept at Stop', markedAt: '2026-12-22T10:00:00.000Z' });
  // A newer continuation of a note of the same name beats an older recording.
  marker(path.join(recordings, 'sysaudio-3-Call.webm'),
    { sessionName: 'Call', appendTo: null, markedAt: '2026-12-22T09:00:00.000Z' });
  marker(path.join(recordings, 'sysaudio-4-Call.webm'),
    { sessionName: 'Call', appendTo: path.join(output, 'Call_summary.md'), markedAt: '2026-12-22T10:00:00.000Z' });
  const store = draftStore({ Weekly: 'stale', Call: 'typed in the continuation' });
  const written = {};
  surfaceUnprocessed({
    recordingsDir: recordings,
    summaryFileFor,
    writeNote: (file, name, notes) => { written[path.basename(file)] = notes; fs.writeFileSync(file, 'note'); },
    draft: store.draft,
  });
  assert.deepStrictEqual(written, {
    'sysaudio-1-Weekly_summary.md': '',
    'sysaudio-2-Weekly_summary.md': 'kept at Stop',
    'sysaudio-3-Call_summary.md': '',
    'sysaudio-4-Call_summary.md': 'typed in the continuation',
  });
  assert.deepStrictEqual(store.dropped, ['Call']);
});

test('an import or a Try again copy neither gets the draft nor keeps it from its recording', () => {
  const { recordings, summaryFileFor } = dirs();
  marker(path.join(recordings, 'sysaudio-1-Weekly.webm'), { sessionName: 'Weekly', appendTo: null });
  // Queued later under the same name, so their markers are newer.
  marker(path.join(recordings, 'Weekly.wav'), { sessionName: 'Weekly', appendTo: null });
  marker(path.join(recordings, 'sysaudio-1-Weekly-1.webm'), { sessionName: 'Weekly', appendTo: null });
  const store = draftStore({ Weekly: 'typed in the recording' });
  const written = {};
  surfaceUnprocessed({
    recordingsDir: recordings,
    summaryFileFor,
    writeNote: (file, name, notes) => { written[path.basename(file)] = notes; fs.writeFileSync(file, 'note'); },
    draft: store.draft,
  });
  assert.deepStrictEqual(written, {
    'sysaudio-1-Weekly_summary.md': 'typed in the recording',
    'Weekly_summary.md': '',
    'sysaudio-1-Weekly-1_summary.md': '',
  });
});

test('names that share a draft file share it by start time, and an unreadable newer marker still counts', () => {
  const { recordings, summaryFileFor } = dirs();
  // "A B" and "A_B" both keep their draft in A_B_notes.txt.
  marker(path.join(recordings, 'sysaudio-1-A_B.webm'), { sessionName: 'A B', appendTo: null });
  marker(path.join(recordings, 'sysaudio-2-A_B.webm'), { sessionName: 'A_B', appendTo: null });
  const texts = { 'A B': 'shared', A_B: 'shared' };
  const read = [];
  surfaceUnprocessed({
    recordingsDir: recordings,
    summaryFileFor,
    writeNote: (file) => fs.writeFileSync(file, 'note'),
    draft: { read: (name) => { read.push(name); return texts[name]; }, drop: () => {} },
  });
  assert.deepStrictEqual(read, ['A_B'], 'only the recording started last reads it');

  const other = dirs();
  marker(path.join(other.recordings, 'sysaudio-1-Weekly.webm'), { sessionName: 'Weekly', appendTo: null });
  const newer = path.join(other.recordings, 'sysaudio-2-Weekly.webm');
  fs.writeFileSync(newer, 'webm');
  fs.mkdirSync(markerPath(newer)); // reads fail with EISDIR
  const store = draftStore({ Weekly: 'typed in the newer one' });
  surfaceUnprocessed({
    recordingsDir: other.recordings,
    summaryFileFor: other.summaryFileFor,
    writeNote: (file) => fs.writeFileSync(file, 'note'),
    draft: store.draft,
  });
  assert.deepStrictEqual(store.dropped, [], 'the older recording does not take it');
});

test('names whose file names differ but share a draft file share it by start time', () => {
  const { safeSessionStem } = require('./notes-file');
  const { recordings, summaryFileFor } = dirs();
  // "A😀B" (file name part A__B) and "A B" (A_B) both keep their draft in
  // A_B_notes.txt; "A B" was started last, so the draft is its own.
  marker(path.join(recordings, 'sysaudio-1-A__B.webm'), { sessionName: 'A\u{1F600}B', appendTo: null });
  marker(path.join(recordings, 'sysaudio-2-A_B.webm'), { sessionName: 'A B', appendTo: null });
  const texts = { A_B: 'typed in A B' };
  const read = [];
  const written = {};
  surfaceUnprocessed({
    recordingsDir: recordings,
    summaryFileFor,
    writeNote: (file, name, notes) => { written[path.basename(file)] = notes; fs.writeFileSync(file, 'note'); },
    draft: {
      read: (name) => { read.push(name); return texts[safeSessionStem(name)] ?? null; },
      drop: (name) => { delete texts[safeSessionStem(name)]; },
    },
  });
  assert.deepStrictEqual(read, ['A B'], 'only the recording started last reads it');
  assert.deepStrictEqual(written, {
    'sysaudio-1-A__B_summary.md': '',
    'sysaudio-2-A_B_summary.md': 'typed in A B',
  });
});

test('a Try again copy does not count as the newest recording of its file name', () => {
  const { recordings, summaryFileFor } = dirs();
  // A recording named "Weekly-1" that never reached Stop, then a Try again
  // copy of a later failed "Weekly" recording, named ...-Weekly-1.webm too.
  marker(path.join(recordings, 'sysaudio-1-Weekly-1.webm'), { sessionName: 'Weekly-1', appendTo: null });
  const copy = path.join(recordings, 'sysaudio-2-Weekly-1.webm');
  fs.writeFileSync(copy, 'webm');
  markPending(copy, { sessionName: 'Weekly', queued: true });
  const store = draftStore({ 'Weekly-1': 'typed in Weekly-1' });
  const written = {};
  surfaceUnprocessed({
    recordingsDir: recordings,
    summaryFileFor,
    writeNote: (file, name, notes) => { written[path.basename(file)] = notes; fs.writeFileSync(file, 'note'); },
    draft: store.draft,
  });
  assert.deepStrictEqual(written, {
    'sysaudio-1-Weekly-1_summary.md': 'typed in Weekly-1',
    'sysaudio-2-Weekly-1_summary.md': '',
  });
});

test('a draft that cannot be read just now keeps the marker', () => {
  const { recordings, summaryFileFor } = dirs();
  const audio = path.join(recordings, 'sysaudio-1-Weekly.webm');
  marker(audio, { sessionName: 'Weekly', appendTo: null });
  surfaceUnprocessed({
    recordingsDir: recordings,
    summaryFileFor,
    writeNote: noWrite,
    draft: { read: () => { throw Object.assign(new Error('EIO'), { code: 'EIO' }); }, drop: () => {} },
  });
  assert.strictEqual(fs.existsSync(markerPath(audio)), true);
});

test('a recording that reached the queue does not get a later draft of its name', () => {
  const { recordings, summaryFileFor } = dirs();
  // Stop handed it over without notes, and its run failed. A later recording
  // of the name typed notes, then never wrote a byte (its marker went).
  const audio = path.join(recordings, 'sysaudio-1-Note.webm');
  fs.writeFileSync(audio, 'webm');
  markPending(audio, { sessionName: 'Note', queued: true });
  const store = draftStore({ Note: 'typed in the later one' });
  const written = [];
  surfaceUnprocessed({
    recordingsDir: recordings,
    summaryFileFor,
    writeNote: (file, name, notes) => { written.push(notes); fs.writeFileSync(file, 'note'); },
    draft: store.draft,
  });
  assert.deepStrictEqual(written, ['']);
  assert.deepStrictEqual(store.dropped, []);
});

test('notes left in the draft of a name reach the recording they were typed in, not the next one', () => {
  const { recordings, summaryFileFor } = dirs();
  const older = path.join(recordings, 'sysaudio-1-Note.webm');
  const crashed = path.join(recordings, 'sysaudio-2-Note.webm');
  const next = path.join(recordings, 'sysaudio-3-Note.webm');
  marker(older, { sessionName: 'Note', appendTo: null });
  marker(crashed, { sessionName: 'Note', appendTo: '/gone_summary.md' });
  const args = { recordingsDir: recordings, sessionName: 'Note', summaryFileFor };
  assert.strictEqual(settleDraft({ ...args, text: 'typed before the crash' }), true);
  // It has its notes now, so a second draft of the name is not its own.
  assert.strictEqual(settleDraft({ ...args, text: 'typed later' }), false);
  marker(next, { sessionName: 'Note', appendTo: null });
  const written = {};
  surfaceUnprocessed({
    recordingsDir: recordings,
    summaryFileFor,
    writeNote: (file, name, notes) => { written[path.basename(file)] = notes; },
    draft: draftStore({}).draft,
  });
  assert.deepStrictEqual(written, {
    'sysaudio-1-Note_summary.md': '',
    'sysaudio-2-Note_summary.md': 'typed before the crash',
    'sysaudio-3-Note_summary.md': '',
  });
});

test('a draft is left to the caller when no note of its recording would show it', () => {
  const cases = {
    'no recording': () => {},
    'another name': (audio) => marker(audio, { sessionName: 'Weekly' }),
    'reached the queue': (audio) => marker(audio, { sessionName: 'Note', queued: true }),
    'audio gone': (audio) => { marker(audio, { sessionName: 'Note' }); fs.rmSync(audio); },
    'audio is a folder': (audio) => { marker(audio, { sessionName: 'Note' }); fs.rmSync(audio); fs.mkdirSync(audio); fs.writeFileSync(path.join(audio, 'x'), 'x'); },
    'audio empty': (audio) => { marker(audio, { sessionName: 'Note' }); fs.writeFileSync(audio, ''); },
    'has a note': (audio, summary) => { marker(audio, { sessionName: 'Note' }); fs.writeFileSync(summary, 'note'); },
    'already appended': (audio, summary, output) => {
      const appendTo = path.join(output, 'Weekly_summary.json');
      fs.writeFileSync(appendTo, JSON.stringify({ continued_recordings: ['sysaudio-1-Note'] }));
      marker(audio, { sessionName: 'Note', appendTo });
    },
    'a newer unreadable marker': (audio, _summary, output) => {
      marker(audio, { sessionName: 'Note' });
      fs.mkdirSync(path.join(output, '..', 'recordings', '.sysaudio-2-Note.webm.pending'));
    },
  };
  for (const [name, prepare] of Object.entries(cases)) {
    const { recordings, output, summaryFileFor } = dirs();
    const audio = path.join(recordings, 'sysaudio-1-Note.webm');
    prepare(audio, summaryFileFor(audio), output);
    const before = fs.existsSync(markerPath(audio)) && fs.readFileSync(markerPath(audio), 'utf-8');
    assert.strictEqual(settleDraft({ recordingsDir: recordings, sessionName: 'Note', text: 'typed', summaryFileFor }), false, name);
    if (before) assert.strictEqual(fs.readFileSync(markerPath(audio), 'utf-8'), before, name);
  }
});

test('a marker that cannot be rewritten leaves the draft to the caller', (t) => {
  const { recordings, summaryFileFor } = dirs();
  marker(path.join(recordings, 'sysaudio-1-Note.webm'), { sessionName: 'Note' });
  t.mock.method(fs, 'writeFileSync', () => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); });
  assert.strictEqual(settleDraft({ recordingsDir: recordings, sessionName: 'Note', text: 'typed', summaryFileFor }), false);
});

test('notes typed in a recording without audio go to no earlier one', () => {
  const { recordings, summaryFileFor } = dirs();
  const audio = path.join(recordings, 'sysaudio-1-Note.webm');
  marker(audio, { sessionName: 'Note', appendTo: null });
  const start = (text) => settleDraft({ recordingsDir: recordings, sessionName: 'Note', text, summaryFileFor });
  start(''); // the next one starts, and never writes a byte
  assert.strictEqual(start('typed in the next one'), false);
  const written = [];
  surfaceUnprocessed({
    recordingsDir: recordings,
    summaryFileFor,
    writeNote: (_file, _name, notes) => written.push(notes),
    draft: draftStore({ Note: 'typed in the next one' }).draft,
  });
  assert.deepStrictEqual(written, ['']);
});

test('a recording in use gets no notes, and its own copy never vouches for the draft', () => {
  const { recordings, summaryFileFor } = dirs();
  const audio = path.join(recordings, 'sysaudio-1-Note.webm');
  const args = { recordingsDir: recordings, sessionName: 'Note', text: 'typed', summaryFileFor };
  marker(audio, { sessionName: 'Note' });
  assert.strictEqual(settleDraft({ ...args, inUse: (file) => file === audio }), false);
  marker(audio, { sessionName: 'Note', notesText: 'typed', queued: true });
  assert.strictEqual(settleDraft(args), false, 'its marker may go before a note has them');
});

test('names that differ only in case share a draft where the disk ignores case', (t) => {
  for (const ignores of [false, true]) {
    const { recordings, summaryFileFor } = dirs();
    const first = path.join(recordings, 'sysaudio-1-Call.webm');
    const second = path.join(recordings, 'sysaudio-2-call.webm');
    marker(first, { sessionName: 'Call' });
    marker(second, { sessionName: 'call' });
    // Stand-in for such a disk, or for one that keeps case, whatever this one does.
    const mock = t.mock.method(fs, 'existsSync', (file) =>
      fs.readdirSync(path.dirname(file)).some((name) => (ignores
        ? name.toLowerCase() === path.basename(file).toLowerCase() : name === path.basename(file))));
    const kept = settleDraft({ recordingsDir: recordings, sessionName: 'Call', text: 'typed', summaryFileFor });
    mock.mock.restore();
    assert.strictEqual(kept, true);
    const notesOf = (audio) => JSON.parse(fs.readFileSync(markerPath(audio), 'utf-8')).notesText;
    assert.strictEqual(notesOf(ignores ? second : first), 'typed');
    assert.strictEqual(notesOf(ignores ? first : second), undefined);
  }
});

test('a newer marker of another draft does not cost a recording its notes', (t) => {
  const long = 'x'.repeat(70);
  const cases = {
    // Recordings A__B and a__b, drafts A_B_notes.txt and a__b_notes.txt.
    'on a disk that ignores case': ['A\u{1F600}B', 'a__b'],
    // One file name, cut at 64 characters, and a draft each.
    'with names cut to one file name': [`${long}1`, `${long}2`],
  };
  for (const [name, [first, second]] of Object.entries(cases)) {
    const { recordings, summaryFileFor } = dirs();
    const stem = (n) => n.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
    marker(path.join(recordings, `sysaudio-1-${stem(first)}.webm`), { sessionName: first });
    marker(path.join(recordings, `sysaudio-2-${stem(second)}.webm`), { sessionName: second });
    const mock = t.mock.method(fs, 'existsSync', (file) => fs.readdirSync(path.dirname(file))
      .some((n) => n.toLowerCase() === path.basename(file).toLowerCase()));
    const written = {};
    surfaceUnprocessed({
      recordingsDir: recordings,
      summaryFileFor,
      writeNote: (_file, sessionName, notes) => { written[sessionName] = notes; },
      draft: draftStore({ [first]: 'first', [second]: 'second' }).draft,
    });
    mock.mock.restore();
    assert.deepStrictEqual(written, { [first]: 'first', [second]: 'second' }, name);
  }
});

test('a newer marker that tells no name blocks its file name, in any case the disk ignores', (t) => {
  const { recordings, summaryFileFor } = dirs();
  marker(path.join(recordings, 'sysaudio-1-Call.webm'), { sessionName: 'Call' });
  fs.writeFileSync(path.join(recordings, '.sysaudio-2-call.webm.pending'), 'garbled');
  t.mock.method(fs, 'existsSync', (file) => fs.readdirSync(path.dirname(file))
    .some((n) => n.toLowerCase() === path.basename(file).toLowerCase()));
  assert.strictEqual(settleDraft({ recordingsDir: recordings, sessionName: 'Call', text: 'typed', summaryFileFor }), false);
});
