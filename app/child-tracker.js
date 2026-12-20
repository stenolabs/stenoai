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
function createChildTracker() {
  /** @type {Set<import('child_process').ChildProcess>} */
  const live = new Set();

  return {
    /** Track `proc` until it exits or fails to spawn. Returns `proc`. */
    track(proc) {
      if (!proc || typeof proc.once !== 'function') return proc;
      if (proc.exitCode !== null || proc.signalCode !== null) return proc;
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

    /** Stop every tracked child that is still running, synchronously, and
     *  forget them. Idempotent: a second call finds nothing to stop. */
    stopAll(kill) {
      const procs = [...live];
      live.clear();
      for (const proc of procs) {
        if (proc.pid && proc.exitCode === null && proc.signalCode === null) {
          try {
            kill(proc.pid);
          } catch (_) {
            // A child that cannot be stopped must not keep the others alive.
          }
        }
      }
    },
  };
}

module.exports = { createChildTracker };
