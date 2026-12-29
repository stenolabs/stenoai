'use strict';

// Notices a call of which nothing is heard, as when its sound does not reach the
// recording. The other side would be missing from the note without anyone
// noticing (#694).

// People wait alone for the others for a while, and that is not worth a notice.
const SILENT_MS = 3 * 60_000;
// Apps close their microphone for a moment during a call.
const END_MS = 10_000;

/**
 * For one recording. `hear` is called for every stretch of system audio, with
 * whether a call is on and whether there was any sound in it. The time is counted
 * by what is reported. A pause neither counts nor is listened to, but a call can
 * end in it. `onSilent` is called once, after SILENT_MS of a call without a sound.
 * The first sound of a call settles it: the others can be quiet as long as they like.
 */
function createSilentCallWatch({ onSilent }) {
  let settled = false;
  let silentMs = 0;
  let goneMs = END_MS; // since the call's microphone was last seen
  return {
    hear({ ms, inCall, heard, paused = false }) {
      if (settled) return;
      goneMs = inCall ? 0 : goneMs + ms;
      if (goneMs >= END_MS) {
        silentMs = 0;
        return;
      }
      if (paused) return;
      if (heard) {
        settled = true;
        return;
      }
      if (!inCall) return;
      silentMs += ms;
      if (silentMs < SILENT_MS) return;
      settled = true;
      onSilent();
    },
  };
}

module.exports = { SILENT_MS, END_MS, createSilentCallWatch };
