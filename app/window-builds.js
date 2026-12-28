'use strict';

/**
 * Keeps the app from closing its windows while one is still being constructed.
 *
 * On macOS `new BrowserWindow()` runs a nested event loop, so a quit can arrive
 * before the constructor has returned. Electron then closes every window, the
 * half-built one included, and crashes (electron/electron#54744). Whatever
 * closes all windows therefore waits here until the constructor is done.
 */
function createWindowBuilds() {
  let building = 0;
  let scheduled = false;
  // A Set, so the same action asked for twice during one build runs once.
  const waiting = new Set();

  function schedule() {
    if (scheduled || building > 0 || waiting.size === 0) return;
    scheduled = true;
    // Not right away: the caller still has to set up the window it just got.
    setImmediate(() => {
      scheduled = false;
      // Fired inside the nested loop of another build, which schedules again.
      if (building > 0) return;
      const actions = [...waiting];
      waiting.clear();
      for (const action of actions) action();
    });
  }

  return {
    /** Runs `construct`, which must build the window synchronously. */
    build(construct) {
      building += 1;
      try {
        return construct();
      } finally {
        building -= 1;
        schedule();
      }
    },
    /** Runs `action` now, or once no window is being constructed any more. */
    whenIdle(action) {
      if (building === 0) {
        action();
        return;
      }
      waiting.add(action);
    },
    get busy() {
      return building > 0;
    },
  };
}

module.exports = { createWindowBuilds };
