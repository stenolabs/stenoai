'use strict';

// Keeps a change of the storage location and the work in it apart. Both take
// several steps, and each step looks up the folders again: overlapping, they
// split a recording or an import between the old location and the new one, and
// an import whose name was only checked in the old one overwrites a note of
// that name in the new one.
//
// Work that begins while a change runs waits for it, for a moment: a change
// normally takes well under a second. Only a recording is refused at once
// (tryEnter): it has its own ways to be cancelled. A change does not wait for
// work, which can take an hour; it is refused (see `busy` and storageInUse in
// main.js).
const STORAGE_CHANGING_ERROR =
  'Steno is still changing the storage location. Try again in a moment.';

function createStorageGate({ waitMs = 10_000, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let working = 0;
  // Settles with the change under way; null while there is none.
  let changing = null;

  // Returns a function that ends the work, or null while a change runs.
  function tryEnter() {
    if (changing) return null;
    working += 1;
    let left = false;
    return () => {
      if (left) return;
      left = true;
      working -= 1;
    };
  }

  // Resolves to a function that ends the work, or to null if the change did not
  // end in time. From here to that call no change can begin.
  async function enter() {
    if (changing) {
      let timer;
      const timeUp = new Promise((resolve) => { timer = setTimer(resolve, waitMs); });
      const deadline = timeUp.then(() => 'late');
      // Again after each one: another change can begin before this goes on.
      while (changing) {
        if (await Promise.race([changing, deadline]) === 'late') return null;
      }
      clearTimer(timer);
    }
    return tryEnter();
  }

  // Wraps an IPC handler whose work must not see the location change.
  function work(handler) {
    return async (...args) => {
      const leave = await enter();
      if (!leave) return { success: false, error: STORAGE_CHANGING_ERROR };
      try {
        return await handler(...args);
      } finally {
        leave();
      }
    };
  }

  // Runs `change`, one at a time. Its result or rejection is passed through.
  async function change(run) {
    while (changing) await changing;
    let done;
    changing = new Promise((resolve) => { done = resolve; });
    try {
      return await run();
    } finally {
      changing = null;
      done();
    }
  }

  return { enter, tryEnter, work, change, busy: () => working > 0 };
}

module.exports = { createStorageGate, STORAGE_CHANGING_ERROR };
