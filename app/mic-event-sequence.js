'use strict';

// Meeting detection awaits a calendar lookup between a mic "start" and acting
// on it (#262). A "stop" from the same source, or the mic monitor going away,
// during that wait must cancel the pending start. A source is one process:
// browsers run several helper processes under one bundle id, so the key
// includes the pid.
//
// Each start that is about to wait takes a token; stop() and reset() void it,
// and done() releases it once the start has been acted on, so the map only
// holds starts that are still waiting.
function micSourceKey(evt) {
  return `${(evt && evt.app_id) || ''}|${(evt && evt.pid) || ''}`;
}

function createMicEventSequence() {
  let counter = 0;
  const pending = new Map(); // source key -> token

  return {
    begin(key, data = {}) {
      counter += 1;
      const token = { key, n: counter, ...data };
      pending.set(key, token);
      return token;
    },
    isCurrent(token) {
      return Boolean(token) && pending.get(token.key) === token;
    },
    // The source stopped: returns the start it voids, if one was waiting.
    stop(key) {
      const voided = pending.get(key) || null;
      pending.delete(key);
      return voided;
    },
    done(token) {
      if (token && pending.get(token.key) === token) pending.delete(token.key);
    },
    // The mic monitor stopped or exited: returns every voided start.
    reset() {
      const voided = [...pending.values()];
      pending.clear();
      return voided;
    },
    get size() {
      return pending.size;
    },
  };
}

module.exports = { createMicEventSequence, micSourceKey };
