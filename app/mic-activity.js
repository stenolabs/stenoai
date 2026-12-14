'use strict';

// Which processes hold the mic, for meeting detection (#262).
//
// A source is one process: browsers run several helper processes under one
// app id, so the key is app id + pid. mic-monitor reports a start and a stop
// per source, and the app acts on a start only after an awaited calendar
// lookup, so a start takes a token that a stop of the same source, the
// source's process going away, or the monitor stopping voids.
//
// Being open and belonging to a recording are kept apart: any open meeting
// app counts for auto-open, but only the sources a recording was started or
// resumed from may keep that recording from pausing, so a browser helper
// dictating after the call does not hold it open.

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
  // source key -> { appKey, pid, meeting, token }
  const open = new Map();
  // source key -> token, for starts still waiting on their lookup
  const pending = new Map();

  function appKeyOf(evt) {
    return (evt && evt.app_id) || `pid:${(evt && evt.pid) || 'unknown'}`;
  }

  function drop(key) {
    open.delete(key);
    pending.delete(key);
  }

  return {
    // A source opened the mic.
    start(evt, { meeting = false } = {}) {
      open.set(micSourceKey(evt), { appKey: appKeyOf(evt), pid: evt && evt.pid, meeting });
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
    // Any of these sources still holds the mic.
    holdsAny(keys) {
      for (const key of keys || []) if (open.has(key)) return true;
      return false;
    },
    // Meeting apps (not processes) with the mic open.
    openMeetingAppCount() {
      const apps = new Set();
      for (const entry of open.values()) if (entry.meeting) apps.add(entry.appKey);
      return apps.size;
    },
    get pendingCount() {
      return pending.size;
    },
  };
}

module.exports = { createMicActivity, micSourceKey };
