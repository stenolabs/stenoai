'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createStorageGate, STORAGE_CHANGING_ERROR } = require('./storage-gate');

const tick = () => new Promise((resolve) => setImmediate(resolve));

// A change that runs until `finish` is called.
function heldChange(gate) {
  let finish;
  const result = gate.change(() => new Promise((resolve) => { finish = resolve; }));
  return { result, finish: (v) => finish(v) };
}

test('work counts as busy from its first step until it ends, also when it fails', async () => {
  const gate = createStorageGate();
  let end;
  const running = gate.work(() => new Promise((resolve) => { end = resolve; }))();
  assert.equal(gate.busy(), true);
  await tick();
  end('done');
  assert.equal(await running, 'done');
  assert.equal(gate.busy(), false);
  await assert.rejects(gate.work(async () => { throw new Error('x'); })(), /x/);
  assert.equal(gate.busy(), false);
});

test('leaving twice counts once', async () => {
  const gate = createStorageGate();
  const first = await gate.enter();
  await gate.enter();
  first();
  first();
  assert.equal(gate.busy(), true);
});

test('work asked for during a change runs after it, with its arguments', async () => {
  const gate = createStorageGate();
  const order = [];
  const change = heldChange(gate);
  const work = gate.work(async (name) => { order.push(name); return name; })('import');
  await tick();
  assert.deepEqual(order, []);
  order.push('changed');
  change.finish('moved');
  assert.equal(await change.result, 'moved');
  assert.equal(await work, 'import');
  assert.deepEqual(order, ['changed', 'import']);
});

test('tryEnter does not wait: refused during a change, and holds the next one off after it', async () => {
  const gate = createStorageGate();
  const change = heldChange(gate);
  assert.equal(gate.tryEnter(), null);
  assert.equal(gate.busy(), false);
  change.finish();
  await change.result;
  const leave = gate.tryEnter();
  assert.equal(gate.busy(), true);
  leave();
  assert.equal(gate.busy(), false);
});

test('work is let in after a change that failed', async () => {
  const gate = createStorageGate();
  const change = gate.change(async () => { throw new Error('refused'); });
  const work = gate.work(async () => 'ran')();
  await assert.rejects(change, /refused/);
  assert.equal(await work, 'ran');
});

test('work is refused with a reason when the change hangs, and does not run later', async () => {
  let timeUp;
  const gate = createStorageGate({ setTimer: (fn) => { timeUp = fn; } });
  const change = heldChange(gate);
  let ran = false;
  const work = gate.work(async () => { ran = true; })();
  timeUp();
  assert.deepEqual(await work, { success: false, error: STORAGE_CHANGING_ERROR });
  assert.equal(gate.busy(), false);
  change.finish();
  await change.result;
  await tick();
  assert.equal(ran, false);
});

test('changes run one after the other, and work waits for both', async () => {
  const gate = createStorageGate();
  const order = [];
  const first = heldChange(gate);
  const second = gate.change(async () => { await tick(); order.push('second'); });
  const work = gate.work(async () => { order.push('work'); })();
  await tick();
  assert.deepEqual(order, []);
  order.push('first');
  first.finish();
  await Promise.all([second, work]);
  assert.deepEqual(order, ['first', 'second', 'work']);
});

test('main.js lets every handler that starts work in the storage folder through the gate', () => {
  const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
  for (const channel of ['process-recording', 'reprocess-meeting', 'generate-report-meeting',
    'regen-meeting-title', 'delete-meeting']) {
    assert.ok(source.includes(`ipcMain.handle('${channel}', storageGate.work(`), channel);
  }
  assert.match(source, /enterStorage: storageGate\.enter/);
  assert.match(source, /changeStorage: storageGate\.change/);
});
