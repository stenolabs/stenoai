'use strict';

// Recording starts that wait for something (the previous recording to close, a
// change of the storage location). One that is cancelled answers at once, not
// when its wait is over: until then the renderer takes it for a recording and
// ignores the next detected meeting.
function createWaitingStarts() {
  const checks = new Set();

  // Resolves with the value of `ready`, or to null as soon as `isCancelled`
  // says so. `onUnused` gets a value that arrives after that.
  function wait(ready, isCancelled, onUnused = () => {}) {
    return new Promise((resolve, reject) => {
      const check = () => {
        if (!isCancelled()) return;
        checks.delete(check);
        resolve(null);
      };
      checks.add(check);
      ready.then(
        (value) => {
          if (checks.delete(check)) resolve(value);
          else onUnused(value);
        },
        (error) => {
          checks.delete(check);
          reject(error);
        },
      );
    });
  }

  // To be called after anything that can cancel a waiting start.
  function recheck() {
    for (const check of [...checks]) check();
  }

  return { wait, recheck, pending: () => checks.size };
}

module.exports = { createWaitingStarts };
