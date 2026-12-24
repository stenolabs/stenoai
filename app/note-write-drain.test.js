const test = require('node:test');
const assert = require('node:assert/strict');

const { createNoteWriteDrain, NOTE_WRITE_CHANNELS } = require('./note-write-drain');

function deferredPromise() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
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

test('idle waits for every note write in flight, failed and later ones included', async () => {
  const drain = createNoteWriteDrain();
  await drain.whenIdle();
  const first = deferredPromise();
  const second = deferredPromise();
  const write = drain.track((p) => p);
  write(first.promise);
  let idle = false;
  drain.whenIdle().then(() => { idle = true; });
  write(second.promise).catch(() => {});
  assert.equal(drain.pending(), 2);
  first.resolve();
  await tick();
  assert.equal(idle, false);
  second.reject(new Error('failed write'));
  await tick();
  assert.equal(idle, true);
  assert.equal(drain.pending(), 0);
});
