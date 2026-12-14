const { test } = require('node:test');
const assert = require('node:assert');

const { createMicActivity, micSourceKey } = require('./mic-activity');

const CHROME_A = { app_id: 'com.google.Chrome.helper', pid: 101 };
const CHROME_B = { app_id: 'com.google.Chrome.helper', pid: 202 };
const ZOOM = { app_id: 'us.zoom.xos', pid: 303 };

function activity(alive = new Set([101, 202, 303])) {
  return createMicActivity({ isAlive: (pid) => alive.has(pid) });
}

test('a stop from the same process voids a waiting start', () => {
  const mic = activity();
  mic.start(CHROME_A, { meeting: true });
  const token = mic.begin(CHROME_A);
  mic.stop(CHROME_A);
  assert.strictEqual(mic.isCurrent(token), false);
  assert.strictEqual(mic.isOpen(micSourceKey(CHROME_A)), false);
});

test('start, stop, start: only the second start applies', () => {
  const mic = activity();
  mic.start(CHROME_A);
  const first = mic.begin(CHROME_A);
  mic.stop(CHROME_A);
  mic.start(CHROME_A);
  const second = mic.begin(CHROME_A);
  assert.strictEqual(mic.isCurrent(first), false);
  assert.strictEqual(mic.isCurrent(second), true);
});

test('start A, start B, stop A: B still applies and is still open', () => {
  const mic = activity();
  mic.start(CHROME_A, { meeting: true });
  const a = mic.begin(CHROME_A);
  mic.start(CHROME_B, { meeting: true });
  const b = mic.begin(CHROME_B);
  mic.stop(CHROME_A);
  assert.strictEqual(mic.isCurrent(a), false);
  assert.strictEqual(mic.isCurrent(b), true);
  assert.strictEqual(mic.openMeetingAppCount(), 1);
});

test('a process that died without a stop is pruned and its start voided', () => {
  const alive = new Set([101, 202]);
  const mic = activity(alive);
  mic.start(CHROME_A);
  mic.start(CHROME_B);
  const b = mic.begin(CHROME_B);
  alive.delete(202);
  assert.deepStrictEqual(mic.prune(), [micSourceKey(CHROME_B)]);
  assert.strictEqual(mic.isCurrent(b), false);
  assert.strictEqual(mic.isOpen(micSourceKey(CHROME_A)), true);
});

test('a source without a pid is never pruned, only stopped', () => {
  const mic = activity(new Set());
  const device = { app_id: '', pid: undefined };
  mic.start(device, { meeting: true });
  assert.deepStrictEqual(mic.prune(), []);
  assert.strictEqual(mic.openMeetingAppCount(), 1);
  mic.stop(device);
  assert.strictEqual(mic.openMeetingAppCount(), 0);
});

test('only the given sources hold a recording open', () => {
  const mic = activity();
  mic.start(CHROME_A, { meeting: true });
  mic.start(CHROME_B, { meeting: true }); // dictation in another helper
  const session = new Set([micSourceKey(CHROME_A)]);
  mic.stop(CHROME_A);
  assert.strictEqual(mic.holdsAny(session), false);
  assert.strictEqual(mic.openMeetingAppCount(), 1);
});

test('meeting apps are counted per app, not per process', () => {
  const mic = activity();
  mic.start(CHROME_A, { meeting: true });
  mic.start(CHROME_B, { meeting: true });
  mic.start(ZOOM, { meeting: true });
  mic.start({ app_id: 'com.apple.dictation', pid: 404 });
  assert.strictEqual(mic.openMeetingAppCount(), 2);
});

test('reset voids everything and done releases a token', () => {
  const mic = activity();
  mic.start(ZOOM);
  const token = mic.begin(ZOOM);
  mic.done(token);
  assert.strictEqual(mic.isCurrent(token), false);
  assert.strictEqual(mic.pendingCount, 0);
  const again = mic.begin(ZOOM);
  mic.reset();
  assert.strictEqual(mic.isCurrent(again), false);
  assert.strictEqual(mic.isOpen(micSourceKey(ZOOM)), false);
});
