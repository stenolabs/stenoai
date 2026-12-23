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

// A parent with a helper in its own session, like the diarize sidecar:
// `detached` starts a new session on every POSIX platform (macOS has no
// setsid command). Returns the parent and the helper's pid.
async function parentWithSessionHelper() {
  const cp = require('node:child_process');
  const script = "const c = require('child_process').spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });"
    + " process.stdout.write(String(c.pid) + '\\n'); setInterval(() => {}, 1000);";
  const parent = cp.spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
  const helper = await new Promise((resolve, reject) => {
    parent.stdout.once('data', (d) => resolve(Number(String(d).trim())));
    parent.once('error', reject);
  });
  return { parent, helper };
}

const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch (_) { return false; } };
// Polled: a killed helper is reparented and reaped by init a moment later,
// and until then it is a zombie that kill(pid, 0) still reports.
async function gone(pid, ms = 3000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) {
    if (!isAlive(pid)) return true;
  }
  return !isAlive(pid);
}
const reap = (pids) => { for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch (_) {} } };

test('killProcessTreeNow stops a process and the helpers it started, at once', { skip: process.platform === 'win32' }, async () => {
  const { killProcessTreeNow } = require('./backend-cli');
  const { parent, helper } = await parentWithSessionHelper();
  try {
    assert.ok(helper > 0 && isAlive(helper), 'the parent started its helper');
    killProcessTreeNow(parent.pid);
    assert.strictEqual(await gone(helper), true, `helper ${helper} outlived the kill`);
  } finally {
    reap([helper, parent.pid]);
  }
});

test('a real process spawned after quit does not outlive it', { skip: process.platform === 'win32' }, async () => {
  const { killProcessTreeNow } = require('./backend-cli');
  const tracker = createChildTracker();
  tracker.stopAll(killProcessTreeNow);
  const late = tracker.track(require('node:child_process').spawn('sleep', ['30'], { stdio: 'ignore' }));
  try {
    const exited = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), 3000);
      late.once('exit', (code, signal) => { clearTimeout(timer); resolve(signal); });
    });
    assert.strictEqual(exited, 'SIGKILL');
  } finally {
    reap([late.pid]);
  }
});

// Live processes whose command line carries `marker`, read from ps (pid list).
function pidsWithMarker(marker) {
  const out = require('node:child_process').execFileSync('ps', ['-A', '-o', 'pid=,args='], { encoding: 'utf8' });
  return out.split('\n').filter((line) => line.includes(marker) && !line.includes('ps -A'))
    .map((line) => Number(line.trim().split(/\s+/)[0])).filter((n) => n > 0);
}

test('a helper started while the tree is being stopped does not survive it', { skip: process.platform === 'win32' }, async () => {
  const { killProcessTreeNow } = require('./backend-cli');
  // A parent that keeps starting helpers, like a job between two ffmpeg runs.
  // Read the tree, then kill it, and every helper started in between is
  // reparented and runs on. The fraction marks the helpers for the check.
  const marker = `30.${process.pid}${Date.now() % 100000}`;
  const parent = require('node:child_process').spawn('sh', ['-c', `while :; do sleep ${marker} & sleep 0.005; done`], { stdio: 'ignore' });
  try {
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.ok(pidsWithMarker(marker).length > 5, 'the parent started its helpers');
    killProcessTreeNow(parent.pid);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.deepStrictEqual(pidsWithMarker(marker), [], 'a helper outlived the kill');
  } finally {
    try { parent.kill('SIGKILL'); } catch (_) {}
    for (const pid of pidsWithMarker(marker)) { try { process.kill(pid, 'SIGKILL'); } catch (_) {} }
  }
});

test('the tree is still stopped where pgrep and ps are missing (Linux, e.g. Flatpak)', { skip: process.platform !== 'linux' }, async () => {
  const { killProcessTreeNow } = require('./backend-cli');
  const { parent, helper } = await parentWithSessionHelper();
  const savedPath = process.env.PATH;
  try {
    assert.ok(helper > 0 && isAlive(helper), 'the parent started its helper');
    process.env.PATH = '/nonexistent';
    try {
      killProcessTreeNow(parent.pid);
    } finally {
      process.env.PATH = savedPath;
    }
    assert.strictEqual(await gone(helper), true, `helper ${helper} outlived the kill`);
  } finally {
    reap([helper, parent.pid]);
  }
});

test('the process table read is bounded in time and says once when it cannot look', () => {
  const { readProcessTable } = require('./backend-cli');
  const calls = [];
  const warnings = [];
  const exec = (cmd, args, opts) => {
    calls.push({ cmd, opts });
    const err = new Error(`spawnSync ${cmd} ETIMEDOUT`);
    err.code = 'ETIMEDOUT';
    throw err;
  };
  const deps = { platform: 'darwin', exec, warn: (msg) => warnings.push(msg), state: {} };
  assert.strictEqual(readProcessTable(deps), null, 'no table: the caller kills the root only');
  assert.strictEqual(readProcessTable(deps), null);
  assert.ok(calls.length >= 1);
  for (const { opts } of calls) assert.ok(opts && opts.timeout > 0 && opts.timeout <= 5000, 'every exec has a timeout');
  assert.strictEqual(warnings.length, 1, 'the degraded read is logged once');
});

test('the process table is read from ps output where there is no /proc', () => {
  const { readProcessTable } = require('./backend-cli');
  const exec = () => '  10     1 Ss\n  11    10 T\n  12    11 R+\n garbage\n';
  const table = readProcessTable({ platform: 'darwin', exec, warn() {}, state: {} });
  assert.deepStrictEqual([...table.entries()], [[10, { ppid: 1, state: 'S' }], [11, { ppid: 10, state: 'T' }], [12, { ppid: 11, state: 'R' }]]);
});

// A scripted process table: each read returns the next snapshot (the last one
// repeats), as pid -> { ppid, state }.
function scriptedTable(snapshots) {
  let i = 0;
  return () => new Map(Object.entries(snapshots[Math.min(i++, snapshots.length - 1)]).map(([pid, v]) => [Number(pid), v]));
}

test('the tree is only complete once every process in it has stopped', { skip: process.platform === 'win32' }, () => {
  const { killProcessTreeNow } = require('./backend-cli');
  // SIGSTOP is asynchronous: the root may still finish a fork after it was
  // sent. A pass that finds nothing new while the root still runs is not the
  // last one.
  const readTable = scriptedTable([
    { 10: { ppid: 1, state: 'R' } },
    { 10: { ppid: 1, state: 'T' }, 11: { ppid: 10, state: 'R' } },
    { 10: { ppid: 1, state: 'T' }, 11: { ppid: 10, state: 'T' } },
  ]);
  const sent = [];
  killProcessTreeNow(10, { readTable, kill: (pid, sig) => sent.push([pid, sig]), pause() {} });
  assert.deepStrictEqual(sent.filter(([, sig]) => sig === 'SIGKILL').map(([pid]) => pid).sort(), [10, 11]);
});

test('a child that could not be stopped is not killed later (its pid may be reused)', { skip: process.platform === 'win32' }, () => {
  const { killProcessTreeNow } = require('./backend-cli');
  const readTable = scriptedTable([{ 10: { ppid: 1, state: 'T' }, 11: { ppid: 10, state: 'T' } }]);
  const sent = [];
  const kill = (pid, sig) => {
    if (pid === 11) throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
    sent.push([pid, sig]);
  };
  killProcessTreeNow(10, { readTable, kill, pause() {} });
  assert.deepStrictEqual(sent, [[10, 'SIGSTOP'], [10, 'SIGKILL']]);
});

test('a fork that lands after the table read is caught by one more pass', { skip: process.platform === 'win32' }, () => {
  const { killProcessTreeNow } = require('./backend-cli');
  // The table is read process by process: the root can fork after its child
  // list was read and then show as stopped in the same read.
  const readTable = scriptedTable([
    { 10: { ppid: 1, state: 'T' } },
    { 10: { ppid: 1, state: 'T' }, 11: { ppid: 10, state: 'T' } },
  ]);
  const sent = [];
  killProcessTreeNow(10, { readTable, kill: (pid, sig) => sent.push([pid, sig]), pause() {} });
  assert.deepStrictEqual(sent.filter(([, sig]) => sig === 'SIGKILL').map(([pid]) => pid).sort(), [10, 11]);
});
