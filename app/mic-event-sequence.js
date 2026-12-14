'use strict';

// Meeting detection awaits a calendar lookup between a mic "start" and acting
// on it (#262). A "stop" from the same source, or the mic monitor being
// stopped, during that wait must cancel the pending start. Each event gets a
// token; a start acts only while its token is still the newest for its source.
function createMicEventSequence() {
  let epoch = 0;
  const latest = new Map();
  return {
    mark(key) {
      const n = (latest.get(key) || 0) + 1;
      latest.set(key, n);
      return { key, n, epoch };
    },
    isCurrent(token) {
      return Boolean(token) && token.epoch === epoch && latest.get(token.key) === token.n;
    },
    reset() {
      epoch += 1;
      latest.clear();
    },
  };
}

module.exports = { createMicEventSequence };
