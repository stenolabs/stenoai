'use strict';

// Backend children whose work dies with the app: the processing pipeline
// (`process-streaming`) and the note rewrites started from a note (reprocess,
// report, title). They are spawned with a pipe to the main process, so when
// the app quits nothing reads their output any more, but the OS does not stop
// them: they are reparented and keep running. A transcription then goes on
// for minutes with the model in memory and its result is thrown away, and
// the startup recovery (sweepStuckProcessingFlags) clears a note's
// `processing` flag while that orphan may still be working on it.
//
// Each such child is tracked from spawn until it exits; quit stops those
// still running. Pure: the kill function is injected (killProcessTree in the
// app, a stub in tests).
//
// stopAll also closes the tracker: the app is going away, so a child spawned
// after it (a queued job started by the exit of the one just stopped, or any
// late spawn while the quit finishes) is stopped as soon as it is tracked
// instead of outliving the app. `closed` lets callers skip starting work.
function createChildTracker() {
  /** @type {Set<import('child_process').ChildProcess>} */
  const live = new Set();
  /** @type {((pid: number) => void) | null} */
  let closedWith = null;

  const stop = (proc, kill) => {
    if (proc.pid && proc.exitCode === null && proc.signalCode === null) {
      try {
        kill(proc.pid);
      } catch (_) {
        // A child that cannot be stopped must not keep the others alive.
      }
    }
  };

  return {
    /** Track `proc` until it exits or fails to spawn. Returns `proc`. After
     *  stopAll, stops it at once instead. */
    track(proc) {
      if (!proc || typeof proc.once !== 'function') return proc;
      if (proc.exitCode !== null || proc.signalCode !== null) return proc;
      if (closedWith) {
        stop(proc, closedWith);
        return proc;
      }
      live.add(proc);
      const forget = () => live.delete(proc);
      proc.once('exit', forget);
      proc.once('error', forget);
      return proc;
    },

    /** How many tracked children are still running. */
    get size() {
      return live.size;
    },

    /** True once stopAll has run: the app is quitting. */
    get closed() {
      return closedWith !== null;
    },

    /** Stop every tracked child that is still running, synchronously, forget
     *  them, and close the tracker (see track). Idempotent: a second call
     *  finds nothing to stop. */
    stopAll(kill) {
      if (!closedWith) closedWith = kill;
      const procs = [...live];
      live.clear();
      for (const proc of procs) stop(proc, kill);
    },
  };
}

module.exports = { createChildTracker };
