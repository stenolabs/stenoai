'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { recordingStartFromStem } = require('./meeting-start');

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);

test('reads the recording start from a sysaudio note or audio path', () => {
  const ms = Date.UTC(2026, 11, 14, 9, 30, 0);
  assert.equal(recordingStartFromStem(`sysaudio-${ms}-Weekly sync_summary.md`, NOW).getTime(), ms);
  assert.equal(recordingStartFromStem(`/data/output/sysaudio-${ms}-Note_summary.md`, NOW).getTime(), ms);
  assert.equal(recordingStartFromStem(`C:\\data\\recordings\\sysaudio-${ms}-Note.webm`, NOW).getTime(), ms);
});

test('ignores names without a plausible recording start', () => {
  assert.equal(recordingStartFromStem('Imported call_summary.md', NOW), null);
  assert.equal(recordingStartFromStem('sysaudio-123-Note_summary.md', NOW), null);
  assert.equal(recordingStartFromStem(`sysaudio-${Date.UTC(2019, 0, 1)}-Note_summary.md`, NOW), null);
  assert.equal(recordingStartFromStem(`sysaudio-${NOW + 60_000}-Note_summary.md`, NOW), null);
  assert.equal(recordingStartFromStem('', NOW), null);
  assert.equal(recordingStartFromStem(undefined, NOW), null);
});
