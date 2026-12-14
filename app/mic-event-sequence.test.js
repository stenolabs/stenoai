const { test } = require('node:test');
const assert = require('node:assert');

const { createMicEventSequence, micSourceKey } = require('./mic-event-sequence');

const CHROME_A = { app_id: 'com.google.Chrome.helper', pid: 101 };
const CHROME_B = { app_id: 'com.google.Chrome.helper', pid: 202 };

test('a stop from the same process voids a waiting start and hands it back', () => {
  const seq = createMicEventSequence();
  const start = seq.begin(micSourceKey(CHROME_A), { claim: 1 });
  assert.strictEqual(seq.isCurrent(start), true);
  assert.strictEqual(seq.stop(micSourceKey(CHROME_A)), start);
  assert.strictEqual(seq.isCurrent(start), false);
});

test('start, stop, start: the second start is the live one', () => {
  const seq = createMicEventSequence();
  const first = seq.begin(micSourceKey(CHROME_A));
  seq.stop(micSourceKey(CHROME_A));
  const second = seq.begin(micSourceKey(CHROME_A));
  assert.strictEqual(seq.isCurrent(first), false);
  assert.strictEqual(seq.isCurrent(second), true);
});

test('another helper process of the same browser does not void it', () => {
  const seq = createMicEventSequence();
  const start = seq.begin(micSourceKey(CHROME_A));
  assert.strictEqual(seq.stop(micSourceKey(CHROME_B)), null);
  assert.strictEqual(seq.isCurrent(start), true);
});

test('reset voids every waiting start; done keeps the map small', () => {
  const seq = createMicEventSequence();
  const a = seq.begin(micSourceKey(CHROME_A));
  const b = seq.begin(micSourceKey(CHROME_B));
  seq.done(b);
  assert.strictEqual(seq.size, 1);
  assert.deepStrictEqual(seq.reset(), [a]);
  assert.strictEqual(seq.isCurrent(a), false);
  assert.strictEqual(seq.size, 0);
  assert.strictEqual(seq.isCurrent(null), false);
});
