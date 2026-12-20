'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { createChildTracker } = require('./child-tracker');

function fakeProc(pid) {
  const proc = new EventEmitter();
  proc.pid = pid;
  proc.exitCode = null;
  proc.signalCode = null;
  return proc;
}

test('quit stops every tracked child that is still running', () => {
  const tracker = createChildTracker();
  const a = tracker.track(fakeProc(11));
  tracker.track(fakeProc(12));
  assert.strictEqual(a.pid, 11);
  const killed = [];
  tracker.stopAll((pid) => killed.push(pid));
  assert.deepStrictEqual(killed.sort(), [11, 12]);
  assert.strictEqual(tracker.size, 0);
});

test('a child that exited normally is forgotten and not stopped at quit', () => {
  const tracker = createChildTracker();
  const done = tracker.track(fakeProc(21));
  tracker.track(fakeProc(22));
  done.exitCode = 0;
  done.emit('exit', 0, null);
  const killed = [];
  tracker.stopAll((pid) => killed.push(pid));
  assert.deepStrictEqual(killed, [22]);
});

test('a child that failed to spawn is forgotten', () => {
  const tracker = createChildTracker();
  const failed = tracker.track(fakeProc(undefined));
  failed.emit('error', new Error('ENOENT'));
  assert.strictEqual(tracker.size, 0);
});

test('nothing tracked: quit does nothing, and a second quit is a no-op', () => {
  const tracker = createChildTracker();
  const killed = [];
  tracker.stopAll((pid) => killed.push(pid));
  tracker.track(fakeProc(31));
  tracker.stopAll((pid) => killed.push(pid));
  tracker.stopAll((pid) => killed.push(pid));
  assert.deepStrictEqual(killed, [31]);
});

test('a kill that throws does not keep the other children alive', () => {
  const tracker = createChildTracker();
  tracker.track(fakeProc(41));
  tracker.track(fakeProc(42));
  const killed = [];
  tracker.stopAll((pid) => {
    if (pid === 41) throw new Error('EPERM');
    killed.push(pid);
  });
  assert.deepStrictEqual(killed, [42]);
});

test('a child already gone when tracked is not kept', () => {
  const tracker = createChildTracker();
  const gone = fakeProc(51);
  gone.exitCode = 1;
  tracker.track(gone);
  assert.strictEqual(tracker.size, 0);
});

test('killProcessTreeNow stops a process and the helpers it started, at once', { skip: process.platform === 'win32' }, async () => {
  const { killProcessTreeNow } = require('./backend-cli');
  // A parent with a helper in its own session, like the diarize sidecar.
  const parent = require('node:child_process').spawn('sh', ['-c', 'setsid sleep 30 & sleep 30'], { stdio: 'ignore' });
  await new Promise((resolve) => setTimeout(resolve, 300));
  const helpers = require('node:child_process')
    .execFileSync('pgrep', ['-P', String(parent.pid)], { encoding: 'utf8' })
    .split('\n').map(Number).filter((n) => n > 0);
  assert.ok(helpers.length >= 1, 'the parent started its helpers');
  killProcessTreeNow(parent.pid);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (_) { return false; } };
  for (const pid of helpers) assert.strictEqual(alive(pid), false, `helper ${pid} outlived the kill`);
});
