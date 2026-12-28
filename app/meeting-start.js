'use strict';

// Renderer-driven recordings are written as `sysaudio-<epoch ms>-<name>.webm`
// (see the capture open() in main.js), so a note's stem carries the moment the
// recording started. Mirrors simple_recorder._meeting_start_iso (#596): a note's
// `date:` is when its meeting started, not when processing finished.
const RECORDING_START_STEM = /^sysaudio-(\d{13})-/;
const EARLIEST = Date.UTC(2020, 0, 1);

function recordingStartFromStem(fileOrStem, now = Date.now()) {
  const base = String(fileOrStem || '').split(/[\\/]/).pop();
  const match = RECORDING_START_STEM.exec(base);
  if (!match) return null;
  const ms = Number(match[1]);
  if (!Number.isSafeInteger(ms) || ms < EARLIEST || ms > now) return null;
  return new Date(ms);
}

module.exports = { recordingStartFromStem };
