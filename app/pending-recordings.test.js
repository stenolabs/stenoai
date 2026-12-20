'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  markerPath, markPending, clearPending, surfaceUnprocessed,
} = require('./pending-recordings');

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
  const m = markerPath('/x/recordings/sysaudio-1-Call.webm');
  assert.strictEqual(m, '/x/recordings/.sysaudio-1-Call.webm.pending');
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
  assert.deepStrictEqual(r1, { surfaced: [], alreadyVisible: [], gone: [] });
  const r2 = surfaceUnprocessed({
    recordingsDir: path.join(recordings, 'missing'), summaryFileFor, writeNote: () => {},
  });
  assert.deepStrictEqual(r2, { surfaced: [], alreadyVisible: [], gone: [] });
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
  assert.deepStrictEqual(result, { surfaced: [], alreadyVisible: [], gone: [] });
  assert.strictEqual(fs.existsSync(markerPath(audio)), true);
});
