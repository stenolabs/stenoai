'use strict';

// Notices a call of which nothing is heard on Linux (see silent-call.js), as when
// it plays on a device Steno does not record, or its sound is turned off.

const { findCallStreams } = require('./linux-call-microphone');
const { isMeetingApp } = require('./meeting-detect');
const { createSilentCallWatch } = require('./silent-call');

// Of 32767. What nothing plays on is recorded as exact zeros.
const HEARD = 16;

/**
 * For one capture. `update` takes the graph whenever it changed, `hear` what is
 * captured (s16le). `onSilent` is called once at most.
 */
function watchForSilentCall({ isOwn, sampleRate, channels, isPaused = () => false, onSilent }) {
  const bytesPerMs = (sampleRate * channels * 2) / 1000;
  const call = createSilentCallWatch({ onSilent });
  let inCall = false;
  let stopped = false;
  return {
    update(graph) {
      if (stopped || call.settled) return;
      const { meetings, others } = findCallStreams(graph, isOwn);
      // Not of an app that is not known for calls, a recorder for example.
      inCall = [...meetings, ...others].some(({ app }) => isMeetingApp(app));
    },
    hear(chunk) {
      if (stopped || call.settled) return;
      call.hear({ ms: chunk.length / bytesPerMs, inCall, heard: hasSound(chunk), paused: isPaused() });
    },
    stop() {
      stopped = true;
    },
  };
}

function hasSound(chunk) {
  for (let at = 0; at < chunk.length; at += 2) {
    if (Math.abs(chunk.readInt16LE(at)) > HEARD) return true;
  }
  return false;
}

module.exports = { watchForSilentCall };
