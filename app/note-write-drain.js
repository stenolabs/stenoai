'use strict';

// IPC channels whose handler writes a note the person just edited.
const NOTE_WRITE_CHANNELS = ['update-meeting', 'update-report'];

// The note editor saves what was typed last when its window closes, so on the
// way out of the app that write reaches the main process moments before
// `will-quit`. Electron does not wait for an IPC handler that is still running,
// and these handlers await the file system before they write: with a storage
// folder that answers slowly, the app was gone before the edit was on disk.
//
// This counts the note writes in flight and lets `will-quit` hold the exit
// until they have settled, once and for a bounded time.
function createNoteWriteDrain({ timeoutMs = 5000, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const inFlight = new Set();
  let waiters = [];
  let deferred = false;

  function settle(entry) {
    inFlight.delete(entry);
    if (inFlight.size > 0) return;
    const ready = waiters;
    waiters = [];
    for (const resolve of ready) resolve();
  }

  // Wrap an IPC handler so its run counts as a note write in flight. The
  // handler's own result or rejection is passed through unchanged.
  function track(handler) {
    return (...args) => {
      const entry = {};
      inFlight.add(entry);
      let result;
      try {
        result = Promise.resolve(handler(...args));
      } catch (err) {
        result = Promise.reject(err);
      }
      const done = () => settle(entry);
      result.then(done, done);
      return result;
    };
  }

  // Resolves once no note write is in flight, or after timeoutMs.
  function whenIdle() {
    if (inFlight.size === 0) return Promise.resolve();
    return new Promise((resolve) => {
      let timer = null;
      const finish = () => {
        if (timer !== null) clearTimer(timer);
        timer = null;
        resolve();
      };
      timer = setTimer(() => {
        timer = null;
        waiters = waiters.filter((w) => w !== finish);
        resolve();
      }, timeoutMs);
      waiters.push(finish);
    });
  }

  // For `will-quit`: when a note write is in flight, cancel this exit and call
  // `quit` once the writes have settled. Returns true when it did, and the
  // caller must then leave its teardown for the exit that follows. Holds the
  // exit only once, so a write that never settles cannot keep the app open.
  function deferQuit(event, quit) {
    if (deferred || inFlight.size === 0) return false;
    deferred = true;
    event.preventDefault();
    whenIdle().then(quit);
    return true;
  }

  return { track, whenIdle, deferQuit, pending: () => inFlight.size };
}

module.exports = { createNoteWriteDrain, NOTE_WRITE_CHANNELS };
