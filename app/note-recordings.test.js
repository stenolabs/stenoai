const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { noteRecordings } = require('./note-recordings');

test('which recordings of a note are still there', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steno-recordings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const recordings = path.join(dir, 'recordings');
  const single = path.join(dir, 'first_summary.md');
  const continued = path.join(dir, 'again_summary.md');
  const legacy = path.join(dir, 'again_summary.json');
  fs.writeFileSync(single, '---\ntitle: "A"\n---\n');
  fs.writeFileSync(continued, '---\ntitle: "A"\ncontinued_recordings: ["second"]\n---\n');
  fs.writeFileSync(legacy, JSON.stringify({ continued_recordings: ['second'] }));

  assert.deepStrictEqual(noteRecordings(recordings, single), { available: false, kept: 'none' });
  fs.mkdirSync(path.join(recordings, 'first.wav'), { recursive: true }); // a folder is no recording
  assert.deepStrictEqual(noteRecordings(recordings, single), { available: false, kept: 'none' });
  fs.writeFileSync(path.join(recordings, 'first.webm'), 'x');
  assert.deepStrictEqual(noteRecordings(recordings, single), { available: true, kept: 'all' });

  fs.writeFileSync(path.join(recordings, 'second.webm'), 'x');
  for (const note of [continued, legacy]) {
    assert.deepStrictEqual(noteRecordings(recordings, note), { available: false, kept: 'some' });
  }
  fs.writeFileSync(path.join(recordings, 'again.wav'), 'x');
  for (const note of [continued, legacy]) {
    assert.deepStrictEqual(noteRecordings(recordings, note), { available: true, kept: 'all' });
  }
  fs.rmSync(path.join(recordings, 'second.webm'));
  assert.deepStrictEqual(noteRecordings(recordings, continued), { available: true, kept: 'some' });

  // Re-transcribe refuses both: two files of one name, and a part without a name.
  fs.writeFileSync(path.join(recordings, 'first.wav.m4a'), 'x');
  assert.deepStrictEqual(noteRecordings(recordings, single), { available: true, kept: 'all' });
  fs.writeFileSync(path.join(recordings, 'first.m4a'), 'x');
  assert.deepStrictEqual(noteRecordings(recordings, single), { available: true, kept: 'some' });
  fs.writeFileSync(legacy, JSON.stringify({ transcript: 'one\n\n--- Resumed 10:00 ---\n\ntwo' }));
  assert.deepStrictEqual(noteRecordings(recordings, legacy), { available: true, kept: 'some' });
});
