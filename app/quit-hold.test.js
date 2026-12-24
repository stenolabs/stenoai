const test = require('node:test');
const assert = require('node:assert/strict');

const { createQuitHold } = require('./quit-hold');

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

function setup(options = {}) {
  const seen = { quits: 0, prevented: 0, timers: [], turns: [], log: [] };
  const hold = createQuitHold({
    quit: () => { seen.quits += 1; },
    setTimer: (fn, ms) => { const t = { fn, ms, cleared: false }; seen.timers.push(t); return t; },
    clearTimer: (t) => { t.cleared = true; },
    nextTurn: (fn) => seen.turns.push(fn),
    log: (m) => seen.log.push(m),
    ...options,
  });
  const event = { preventDefault: () => { seen.prevented += 1; } };
  return { hold, seen, event };
}

test('an exit without work goes through and runs no task', () => {
  const { hold, seen, event } = setup();
  hold.register('writes', { hasWork: () => false, finish: () => assert.fail('finish') });
  assert.equal(hold.holdRepeatedQuit(event), false);
  assert.equal(hold.holdExit(event), false);
  assert.deepEqual([seen.prevented, seen.timers.length, seen.quits], [0, 0, 0]);
});

test('an exit waits for every task with work, then quits once', async () => {
  const { hold, seen, event } = setup();
  const writes = deferred();
  const deletes = deferred();
  hold.register('writes', { hasWork: () => true, finish: () => writes.promise });
  hold.register('deletes', { hasWork: () => true, finish: () => deletes.promise });
  hold.register('idle', { hasWork: () => false, finish: () => assert.fail('finish') });

  assert.equal(hold.holdExit(event), true);
  assert.equal(hold.isWaiting(), true);
  writes.resolve();
  await settle();
  assert.equal(seen.turns.length, 0);
  deletes.resolve();
  await settle();
  assert.equal(seen.turns.length, 1);
  assert.equal(seen.timers[0].cleared, true);
  assert.equal(seen.timers.length, 1);
  seen.turns[0]();
  assert.equal(seen.quits, 1);

  // The exit that follows goes through, once and for good.
  assert.equal(hold.holdRepeatedQuit(event), false);
  assert.equal(hold.holdExit(event), false);
  assert.equal(hold.holdExit(event), false);
  assert.equal(seen.prevented, 1);
});

test('a second quit while the first one waits is held as well and starts nothing', async () => {
  const { hold, seen, event } = setup();
  const work = deferred();
  let runs = 0;
  hold.register('writes', { hasWork: () => true, finish: () => { runs += 1; return work.promise; } });
  hold.holdExit(event);
  assert.equal(hold.holdRepeatedQuit(event), true);
  assert.equal(hold.holdExit(event), true);
  assert.deepEqual([seen.prevented, runs, seen.timers.length], [3, 1, 1]);
  work.resolve();
  await settle();
  assert.equal(seen.turns.length, 1);
});

test('work that is already settled still quits in a later turn, never in the same one', async () => {
  const order = [];
  const { hold, event } = setup({ nextTurn: setImmediate, quit: () => order.push('quit') });
  hold.register('writes', { hasWork: () => true, finish: () => {} });
  hold.holdExit(event);
  await Promise.resolve().then(() => {}).then(() => {}).then(() => {}).then(() => {});
  order.push('handler turn over');
  await settle();
  await settle();
  assert.deepEqual(order, ['handler turn over', 'quit']);
});

test('all tasks share one time limit, and a late finish does not quit again', async () => {
  const { hold, seen, event } = setup({ timeoutMs: 5000 });
  const late = deferred();
  hold.register('writes', { hasWork: () => true, finish: () => late.promise });
  hold.register('deletes', { hasWork: () => true, finish: () => {} });
  hold.holdExit(event);
  await settle();
  assert.equal(seen.timers[0].ms, 5000);
  seen.timers[0].fn();
  assert.equal(seen.turns.length, 1);
  assert.match(seen.log[0], /5000 ms.*: writes$/);
  late.resolve();
  await settle();
  assert.equal(seen.turns.length, 1);
  assert.equal(hold.holdExit(event), false);
});

test('a task that throws or rejects does not keep the app open', async () => {
  const { hold, seen, event } = setup();
  hold.register('throws', { hasWork: () => true, finish: () => { throw new Error('sync'); } });
  hold.register('rejects', { hasWork: () => true, finish: async () => { throw new Error('async'); } });
  hold.holdExit(event);
  await settle();
  assert.equal(seen.turns.length, 1);
  assert.deepEqual(seen.log, ['quit: throws failed: sync', 'quit: rejects failed: async']);
});

test('a task that cannot say whether it has work does not cost the others their time', async () => {
  const { hold, seen, event } = setup();
  const work = deferred();
  hold.register('writes', { hasWork: () => true, finish: () => work.promise });
  hold.register('broken', { hasWork: () => { throw new Error('no idea'); }, finish: () => assert.fail('not asked') });
  assert.equal(hold.holdExit(event), true);
  assert.deepEqual(seen.log, ['quit: broken could not tell whether it has work: no idea']);
  work.resolve();
  await settle();
  assert.equal(seen.turns.length, 1);
});
