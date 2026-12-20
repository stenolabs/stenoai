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
  assert.deepStrictEqual(killed, []);
  tracker.stopAll((pid) => killed.push(pid));
  assert.deepStrictEqual(killed, []);
});

test('the tracker is open until quit stops its children', () => {
  const tracker = createChildTracker();
  assert.strictEqual(tracker.closed, false);
  tracker.track(fakeProc(35));
  assert.strictEqual(tracker.closed, false);
  tracker.stopAll(() => {});
  assert.strictEqual(tracker.closed, true);
});

test('a child spawned after quit is stopped at once, with the quit kill', () => {
  const tracker = createChildTracker();
  const killed = [];
  tracker.stopAll((pid) => killed.push(pid));
  const late = tracker.track(fakeProc(36));
  assert.strictEqual(late.pid, 36, 'track still returns the process');
  assert.deepStrictEqual(killed, [36]);
  assert.strictEqual(tracker.size, 0, 'a stopped late child is not kept');
  tracker.stopAll((pid) => killed.push(pid));
  assert.deepStrictEqual(killed, [36], 'and is not stopped twice');
});

test('after quit, a child already gone is left alone and a throwing kill is contained', () => {
  const tracker = createChildTracker();
  const attempted = [];
  tracker.stopAll((pid) => {
    attempted.push(pid);
    if (pid === 38) throw new Error('ESRCH');
  });
  const gone = fakeProc(37);
  gone.exitCode = 0;
  tracker.track(gone);
  assert.doesNotThrow(() => tracker.track(fakeProc(38)));
  assert.deepStrictEqual(attempted, [38], 'the late child was stopped; the one already gone was not');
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

test('a real process spawned after quit does not outlive it', { skip: process.platform === 'win32' }, async () => {
  const { killProcessTreeNow } = require('./backend-cli');
  const tracker = createChildTracker();
  tracker.stopAll(killProcessTreeNow);
  const late = tracker.track(require('node:child_process').spawn('sleep', ['30'], { stdio: 'ignore' }));
  const exited = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), 3000);
    late.once('exit', (code, signal) => { clearTimeout(timer); resolve(signal); });
  });
  assert.strictEqual(exited, 'SIGKILL');
});
