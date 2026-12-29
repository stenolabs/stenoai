'use strict';

// Which processes hold the mic, for meeting detection (#262).
//
// A source is one process: browsers run several helper processes under one
// app id, so the key is app id + pid. mic-monitor reports a start and a stop
// per source, and the app acts on a start only after an awaited calendar
// lookup, so a start takes a token that a stop of the same source, the
// source's process going away, or the monitor stopping voids.
//
// Which processes count as a recording's own (several browser helpers) is
// not decided here; pause and auto-stop match by pid or app id as before.

function micSourceKey(evt) {
  return `${(evt && evt.app_id) || ''}|${(evt && evt.pid) || ''}`;
}

function defaultIsAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function createMicActivity({ isAlive = defaultIsAlive } = {}) {
  let counter = 0;
  // source key -> { pid }
  const open = new Map();
  // source key -> token, for starts still waiting on their lookup
  const pending = new Map();

  function drop(key) {
    open.delete(key);
    pending.delete(key);
  }

  return {
    // A source opened the mic.
    start(evt) {
      open.set(micSourceKey(evt), { pid: evt && evt.pid });
    },
    // A start of this source is about to wait on a lookup: returns the token
    // that says, afterwards, whether it still applies. A later begin() for the
    // same source supersedes it.
    begin(evt) {
      const key = micSourceKey(evt);
      counter += 1;
      const token = { key, n: counter };
      pending.set(key, token);
      return token;
    },
    // A source closed the mic: it is no longer open, and a start of it still
    // waiting is void.
    stop(evt) {
      drop(micSourceKey(evt));
    },
    isCurrent(token) {
      return Boolean(token) && pending.get(token.key) === token;
    },
    // The start was acted on; the source stays open.
    done(token) {
      if (token && pending.get(token.key) === token) pending.delete(token.key);
    },
    // Forget sources whose process is gone without a stop. A source without
    // a numeric pid cannot be checked and stays until its own stop.
    prune() {
      const gone = [];
      for (const [key, entry] of open) {
        const pid = Number(entry.pid);
        if (!Number.isInteger(pid) || pid <= 0) continue;
        if (!isAlive(pid)) gone.push(key);
      }
      for (const key of gone) drop(key);
      return gone;
    },
    // The monitor stopped or exited: nothing is known to be open.
    reset() {
      open.clear();
      pending.clear();
    },
    isOpen(key) {
      return open.has(key);
    },
    // App ids holding the mic, by whichever of their processes.
    openAppIds() {
      return [...open.keys()].map((key) => key.slice(0, key.lastIndexOf('|')));
    },
    // App ids whose start still waits on its lookup.
    pendingAppIds() {
      return [...pending.keys()].map((key) => key.slice(0, key.lastIndexOf('|')));
    },
    get pendingCount() {
      return pending.size;
    },
  };
}

module.exports = { createMicActivity, micSourceKey };
