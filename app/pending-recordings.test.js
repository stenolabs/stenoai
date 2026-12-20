'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  markerPath, markPending, clearPending, readPending, surfaceUnprocessed,
} = require('./pending-recordings');
const { parseMeetingMarkdown } = require('./meeting-markdown');

function dirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pending-rec-'));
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
  markPending(audio, { sessionName: 'Weekly' });
  const info = JSON.parse(fs.readFileSync(markerPath(audio), 'utf-8'));
  assert.strictEqual(info.sessionName, 'Weekly');
  clearPending(audio);
  assert.strictEqual(fs.existsSync(markerPath(audio)), false);
  assert.doesNotThrow(() => clearPending(audio));
  assert.doesNotThrow(() => markPending(path.join(recordings, 'no-such-dir', 'b.webm')));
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

test('a recording whose note exists (instant note) only loses its marker', () => {
  const { recordings, summaryFileFor } = dirs();
  const audio = path.join(recordings, 'sysaudio-2-Call.webm');
  fs.writeFileSync(audio, 'webm');
  fs.writeFileSync(summaryFileFor(audio), 'existing');
  markPending(audio, { sessionName: 'Call' });
  const result = surfaceUnprocessed({
    recordingsDir: recordings,
    summaryFileFor,
    writeNote: () => { throw new Error('must not write'); },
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
    writeNote: () => { throw new Error('must not write'); },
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
    writeNote: () => { throw new Error('must not write'); },
    inUse: (file) => file === audio,
  });
  assert.deepStrictEqual(result, { surfaced: [], alreadyVisible: [], gone: [], empty: [] });
  assert.strictEqual(fs.existsSync(markerPath(audio)), true);
});

function instantNote(file, notes) {
  const lines = ['---', 'title: "Call"', '---', '', '## Transcript', '', 'hello there'];
  if (notes !== undefined) lines.push('', '## User Notes', '', notes);
  fs.writeFileSync(file, lines.join('\n') + '\n');
}

test('typed notes from the marker reach the new note, or an own note without My notes', () => {
  const { recordings, summaryFileFor } = dirs();
  const fresh = path.join(recordings, 'fresh.webm');
  const known = path.join(recordings, 'known.webm');
  fs.writeFileSync(fresh, 'webm');
  fs.writeFileSync(known, 'webm');
  instantNote(summaryFileFor(known));
  markPending(fresh, { sessionName: 'A', notesText: 'typed A' });
  markPending(known, { sessionName: 'B', notesText: 'typed B' });
  const infos = [];
  const result = surfaceUnprocessed({
    recordingsDir: recordings,
    summaryFileFor,
    writeNote: (file, _name, info) => { infos.push(info.notesText); fs.writeFileSync(file, 'n'); },
  });
  assert.deepStrictEqual(infos, ['typed A']);
  assert.deepStrictEqual(result.alreadyVisible, [known]);
  const note = parseMeetingMarkdown(fs.readFileSync(summaryFileFor(known), 'utf-8'), summaryFileFor(known));
  assert.strictEqual(note.user_notes, 'typed B');
  assert.strictEqual(note.transcript, 'hello there');
  assert.strictEqual(fs.existsSync(markerPath(known)), false);
});

test('My notes already on the note are never shadowed by older typed notes from the marker', () => {
  const { recordings, summaryFileFor } = dirs();
  const edited = path.join(recordings, 'edited.webm');
  const same = path.join(recordings, 'same.webm');
  for (const f of [edited, same]) fs.writeFileSync(f, 'webm');
  // Edited on the instant note after the recording was queued.
  instantNote(summaryFileFor(edited), 'typed, then edited on the note');
  instantNote(summaryFileFor(same), 'agenda');
  markPending(edited, { sessionName: 'E', notesText: 'typed' });
  markPending(same, { sessionName: 'S', notesText: 'agenda' });
  const before = fs.readFileSync(summaryFileFor(edited), 'utf-8');
  const result = surfaceUnprocessed({
    recordingsDir: recordings,
    summaryFileFor,
    writeNote: () => { throw new Error('must not write'); },
  });
  // My notes on the note win, as they do when processing rewrites it.
  assert.strictEqual(fs.readFileSync(summaryFileFor(edited), 'utf-8'), before, 'the edited note is untouched');
  assert.deepStrictEqual(result.alreadyVisible.sort(), [edited, same].sort());
  for (const f of [edited, same]) assert.strictEqual(fs.existsSync(markerPath(f)), false);
});

test('typed notes that also occur in the transcript still reach a note without My notes', () => {
  const { recordings, summaryFileFor } = dirs();
  const audio = path.join(recordings, 'echo.webm');
  fs.writeFileSync(audio, 'webm');
  instantNote(summaryFileFor(audio));
  markPending(audio, { sessionName: 'Echo', notesText: 'hello' });
  surfaceUnprocessed({ recordingsDir: recordings, summaryFileFor, writeNote: () => {} });
  const note = parseMeetingMarkdown(fs.readFileSync(summaryFileFor(audio), 'utf-8'), summaryFileFor(audio));
  assert.strictEqual(note.user_notes, 'hello');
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

test('only a missing recording drops its marker; another stat error keeps it', { skip: process.platform === 'win32' }, () => {
  const { recordings, summaryFileFor } = dirs();
  const looped = path.join(recordings, 'loop.webm');
  fs.symlinkSync(looped, looped); // stat fails with ELOOP, not ENOENT
  markPending(looped, { sessionName: 'L', notesText: 'typed' });
  const result = surfaceUnprocessed({
    recordingsDir: recordings,
    summaryFileFor,
    writeNote: () => { throw new Error('must not write'); },
  });
  assert.deepStrictEqual(result.gone, []);
  assert.strictEqual(fs.existsSync(markerPath(looped)), true);
});

test('readPending returns what the marker holds, or {} without one', () => {
  const { recordings } = dirs();
  const audio = path.join(recordings, 'r.webm');
  assert.deepStrictEqual(readPending(audio), {});
  markPending(audio, { sessionName: 'R', notesText: 'typed' });
  assert.strictEqual(readPending(audio).notesText, 'typed');
});

test('a marker that cannot be read just now is kept, not taken for one without notes', () => {
  const { recordings, summaryFileFor } = dirs();
  const audio = path.join(recordings, 'unreadable.webm');
  fs.writeFileSync(audio, 'webm');
  fs.mkdirSync(markerPath(audio)); // reading it fails with EISDIR, not ENOENT
  assert.throws(() => readPending(audio));
  const result = surfaceUnprocessed({
    recordingsDir: recordings,
    summaryFileFor,
    writeNote: () => { throw new Error('must not write'); },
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
