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
 * end in it. `over`: there is no call, so not even one that is just without its
 * microphone. `onSilent` is called once, after SILENT_MS of a call without a sound.
 * The first sound of a call settles it: the others can be quiet as long as they like.
 */
function createSilentCallWatch({ onSilent }) {
  let settled = false;
  let silentMs = 0;
  let goneMs = END_MS; // since the call's microphone was last seen
  return {
    /** Nothing more to find out in this recording. */
    get settled() { return settled; },
    hear({ ms, inCall, heard, paused = false, over = false }) {
      if (settled) return;
      goneMs = inCall ? 0 : goneMs + (over ? END_MS : ms);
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

// How often the calendar is asked while only a browser holds the microphone.
const LOOKUP_MS = 30_000;

/**
 * Whether a browser that holds the microphone is on a call. It does so for
 * dictation too, so the calendar decides: `isInEvent` is asked every time, with
 * the events of the last lookup. Until the first answer it counts as a call: a
 * sound missed then could mean a wrong notice, a dictation taken for a call at
 * most a missing one.
 */
function createBrowserCall({ getEvents, isInEvent }) {
  let events; // undefined until the first answer
  let lookUpInMs = 0;
  let browser = 0; // an answer for an earlier one is not used
  return {
    /** For every stretch of system audio while only a browser holds the microphone. */
    isOn(ms) {
      lookUpInMs -= ms;
      if (lookUpInMs <= 0) {
        lookUpInMs = LOOKUP_MS;
        const asked = browser;
        const answer = (list) => { if (asked === browser) events = list; };
        getEvents().then((list) => answer(list || []), () => answer(events || []));
      }
      return !events || isInEvent(events);
    },
    /** The next browser is looked up anew. */
    reset() {
      browser += 1;
      events = undefined;
      lookUpInMs = 0;
    },
  };
}

module.exports = { SILENT_MS, END_MS, LOOKUP_MS, createSilentCallWatch, createBrowserCall };
