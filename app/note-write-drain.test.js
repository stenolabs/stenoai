const test = require('node:test');
const assert = require('node:assert/strict');

const { createNoteWriteDrain, NOTE_WRITE_CHANNELS } = require('./note-write-drain');

function deferredPromise() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function fakeTimers() {
  const timers = [];
  return {
    timers,
    setTimer: (fn, ms) => { const t = { fn, ms, cleared: false }; timers.push(t); return t; },
    clearTimer: (t) => { t.cleared = true; },
  };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test('covers the two note editor channels', () => {
  assert.deepEqual(NOTE_WRITE_CHANNELS, ['update-meeting', 'update-report']);
});

test('a tracked handler passes its arguments, result and rejection through', async () => {
  const drain = createNoteWriteDrain();
  const ok = drain.track(async (a, b) => ({ sum: a + b }));
  assert.deepEqual(await ok(1, 2), { sum: 3 });
  const failing = drain.track(async () => { throw new Error('disk full'); });
  await assert.rejects(failing(), /disk full/);
  const throwing = drain.track(() => { throw new Error('sync'); });
  await assert.rejects(throwing(), /sync/);
  await tick();
  assert.equal(drain.pending(), 0);
});

test('an exit with no note write in flight is not held', () => {
  const drain = createNoteWriteDrain();
  let prevented = false;
  const held = drain.deferQuit({ preventDefault: () => { prevented = true; } }, () => assert.fail('quit'));
  assert.equal(held, false);
  assert.equal(prevented, false);
});

test('an exit waits for every note write in flight, then quits once', async () => {
  const drain = createNoteWriteDrain();
  const first = deferredPromise();
  const second = deferredPromise();
  const write = drain.track((p) => p);
  write(first.promise);
  write(second.promise).catch(() => {});
  let prevented = 0;
  let quits = 0;
  const event = { preventDefault: () => { prevented += 1; } };

  assert.equal(drain.deferQuit(event, () => { quits += 1; }), true);
  assert.equal(prevented, 1);
  first.resolve();
  await tick();
  assert.equal(quits, 0);
  second.reject(new Error('failed write'));
  await tick();
  assert.equal(quits, 1);

  // The exit that follows goes through, also when a new write has started.
  write(deferredPromise().promise);
  assert.equal(drain.deferQuit(event, () => { quits += 1; }), false);
  assert.equal(prevented, 1);
  assert.equal(quits, 1);
});

test('a note write that never settles holds the exit only for the timeout', async () => {
  const clock = fakeTimers();
  const drain = createNoteWriteDrain({ timeoutMs: 5000, ...clock });
  drain.track((p) => p)(deferredPromise().promise);
  let quits = 0;
  drain.deferQuit({ preventDefault() {} }, () => { quits += 1; });
  await tick();
  assert.equal(quits, 0);
  assert.equal(clock.timers[0].ms, 5000);
  clock.timers[0].fn();
  await tick();
  assert.equal(quits, 1);
});

test('the timeout is cleared when the writes settle first', async () => {
  const clock = fakeTimers();
  const drain = createNoteWriteDrain(clock);
  const pending = deferredPromise();
  drain.track((p) => p)(pending.promise);
  const idle = drain.whenIdle();
  pending.resolve();
  await idle;
  assert.equal(clock.timers[0].cleared, true);
});
