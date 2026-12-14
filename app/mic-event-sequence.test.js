const { test } = require('node:test');
const assert = require('node:assert');

const { createMicEventSequence } = require('./mic-event-sequence');

test('a stop from the same source cancels a pending start', () => {
  const seq = createMicEventSequence();
  const start = seq.mark('com.google.Chrome.helper');
  assert.strictEqual(seq.isCurrent(start), true);
  seq.mark('com.google.Chrome.helper'); // stop arrives during the calendar lookup
  assert.strictEqual(seq.isCurrent(start), false);
});

test('another source does not cancel it', () => {
  const seq = createMicEventSequence();
  const start = seq.mark('com.google.Chrome.helper');
  seq.mark('us.zoom.xos');
  assert.strictEqual(seq.isCurrent(start), true);
});

test('stopping the mic monitor cancels every pending start', () => {
  const seq = createMicEventSequence();
  const start = seq.mark('com.google.Chrome.helper');
  seq.reset();
  assert.strictEqual(seq.isCurrent(start), false);
  // A key reused after the reset is a new event, not the old one.
  seq.mark('com.google.Chrome.helper');
  assert.strictEqual(seq.isCurrent(start), false);
  assert.strictEqual(seq.isCurrent(null), false);
});
