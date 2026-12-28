'use strict';

// IPC channels whose handler writes a note the person just edited.
const NOTE_WRITE_CHANNELS = ['update-meeting', 'update-report'];

// The note editor saves what was typed last when its window closes, so on the
// way out of the app that write reaches the main process moments before
// `will-quit`. Electron does not wait for an IPC handler that is still running,
// and these handlers await the file system before they write: with a storage
// folder that answers slowly, the app was gone before the edit was on disk.
//
// This counts the note writes in flight; quit-hold.js holds the exit until they
// have settled.
function createNoteWriteDrain() {
  const inFlight = new Set();
  let waiters = [];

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

  // Resolves once no note write is in flight, also for writes that start while
  // it waits. Has no time limit of its own.
  function whenIdle() {
    if (inFlight.size === 0) return Promise.resolve();
    return new Promise((resolve) => waiters.push(resolve));
  }

  return { track, whenIdle, pending: () => inFlight.size };
}

module.exports = { createNoteWriteDrain, NOTE_WRITE_CHANNELS };
