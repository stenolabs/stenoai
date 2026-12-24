'use strict';

// One gate at the end of the app for work that must be on disk before the
// process goes. Electron does not wait for asynchronous work in a `will-quit`
// handler, so the exit is cancelled, the work gets a bounded time to finish,
// and the app quits again.
//
//   free     nothing asked to leave yet, or nothing was there to wait for
//   waiting  the exit was cancelled for the tasks below; every further attempt
//            to leave is cancelled too, or a second Quit from the tray would
//            cut off exactly the work the first one waits for
//   done     the work has settled or its time is up; the exit goes through
//
// All tasks share one time limit and one further quit, however many register.
function createQuitHold({
  quit,
  timeoutMs = 5000,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  nextTurn = setImmediate,
  log = () => {},
}) {
  const tasks = [];
  let state = 'free';

  // `hasWork()` says whether there is anything to wait for; `finish()` does or
  // awaits it and may return a promise.
  function register(name, { hasWork, finish }) {
    tasks.push({ name, hasWork, finish });
  }

  // A task that cannot say is not waited for, but does not take the others,
  // or the teardown after them, down with it.
  function isBusy(task) {
    try {
      return Boolean(task.hasWork());
    } catch (err) {
      log(`quit: ${task.name} could not tell whether it has work: ${err?.message || err}`);
      return false;
    }
  }

  function release() {
    state = 'done';
    // Never in the turn that cancelled the exit: with work that is already
    // settled, the promises below resolve before Electron is done with the
    // cancelled quit, and a quit asked for in there is lost.
    nextTurn(quit);
  }

  function run(busy) {
    const open = new Set(busy.map((task) => task.name));
    let released = false;
    const timer = setTimer(() => {
      if (released) return;
      released = true;
      log(`quit: not finished after ${timeoutMs} ms, leaving anyway: ${[...open].join(', ')}`);
      release();
    }, timeoutMs);
    const runs = busy.map(async (task) => {
      try {
        await task.finish();
      } catch (err) {
        log(`quit: ${task.name} failed: ${err?.message || err}`);
      }
      open.delete(task.name);
    });
    Promise.all(runs).then(() => {
      if (released) return;
      released = true;
      clearTimer(timer);
      release();
    });
  }

  // For `will-quit`. True when this exit was cancelled; the caller must then
  // leave its teardown to the exit that follows.
  function holdExit(event) {
    if (state === 'done') return false;
    if (state === 'free') {
      const busy = tasks.filter(isBusy);
      if (busy.length === 0) {
        state = 'done';
        return false;
      }
      state = 'waiting';
      event.preventDefault();
      run(busy);
      return true;
    }
    event.preventDefault();
    return true;
  }

  // For `before-quit`: while the first exit still waits, a second one stops
  // here. True when it did.
  function holdRepeatedQuit(event) {
    if (state !== 'waiting') return false;
    event.preventDefault();
    return true;
  }

  return { register, holdExit, holdRepeatedQuit, isWaiting: () => state === 'waiting' };
}

module.exports = { createQuitHold };
