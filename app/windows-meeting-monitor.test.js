'use strict';
// Exercise the real main-process supervisor with fake children and a fake clock.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const vm = require('node:vm');
const { WindowsMeetingSession } = require('./windows-meeting-session');
function supervisor() {
  const source = fs.readFileSync(require('node:path').join(__dirname, 'main.js'), 'utf8');
  const code = source.slice(source.indexOf('function startMicMonitor() {'), source.indexOf('async function handleMicEvent('));
  const timers = new Map(), children = [], lines = [];
  let clock = 0;
  function timer(fn, ms, repeat) { const id = { unref() {} }; timers.set(id, { fn, ms, repeat, at: clock + ms }); return id; }
  const context = {
    micMonitorProc: null, micMonitorRespawnTimer: null, micMonitorRespawnDelay: 1000,
    MIC_MONITOR_BACKOFF_BASE_MS: 1000, MIC_MONITOR_BACKOFF_MAX_MS: 30000, MIC_MONITOR_HEALTHY_RESET_MS: 30000,
    MIC_MONITOR_CLOSE_WAIT_MS: 3000,
    pendingMicStarts: require('./mic-activity').createMicActivity({ isAlive: () => true }),
    browserRechecks: new Map(),
    process: { platform: 'win32', pid: 999 }, performance: { now: () => clock },
    windowsDetector: { suspend() { this.suspended = true; }, reset() {} },
    lastNotifiedAt: new Map(), micActiveApps: new Set(['established']),
    clearAutoStartedSession() {}, getMicMonitorPath: () => 'monitor.exe', fs: { existsSync: () => true }, sendDebugLog() {},
    handleMicEvent: line => lines.push(line),
    setTimeout: (fn, ms) => timer(fn, ms, false), clearTimeout: id => timers.delete(id),
    setInterval: (fn, ms) => timer(fn, ms, true), clearInterval: id => timers.delete(id),
    spawn: (_path, args, options) => {
      const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stdout.setEncoding = () => {};
      child.stderr = new EventEmitter(); child.stdin = new EventEmitter(); child.stdin.end = value => { child.shutdown = value; };
      child.kill = () => { child.killed = true; }; child.exitCode = null;
      child.args = args; child.options = options; children.push(child); return child;
    },
  };
  context.windowsMeetings = new WindowsMeetingSession({
    platform: () => context.process.platform,
    detector: context.windowsDetector, now: () => clock,
    timers: context,
  });
  vm.createContext(context); vm.runInContext(code, context);
  return { context, children, lines, timers, advance(ms) {
    const until = clock + ms;
    while (true) {
      const pending = [...timers].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!pending) break;
      const [id, t] = pending; clock = t.at;
      if (t.repeat) t.at += t.ms; else timers.delete(id);
      t.fn();
    }
    clock = until;
  } };
}
test('supervisor launches once, frames split lines, and hides the Windows child', () => {
  const h = supervisor(); h.context.startMicMonitor(); h.context.startMicMonitor();
  assert.equal(h.children.length, 1); const child = h.children[0];
  assert.equal(child.options.windowsHide, true); assert.equal(child.args.join(' '), '--parent 999');
  child.stdout.emit('data', '{"schemaVersion":1,'); child.stdout.emit('data', '"type":"snapshot"}\n');
  assert.equal(h.lines.length, 1);
  child.stdout.emit('data', 'x'.repeat(200000));
  assert.equal(h.context.windowsDetector.suspended, true);
});
test('crashes back off, preserve established meeting presence, and stop cancels restart', () => {
  const h = supervisor(); h.context.startMicMonitor(); h.children[0].emit('close', 1, null);
  assert.equal(h.context.micActiveApps.has('established'), true);
  h.advance(999); assert.equal(h.children.length, 1); h.advance(1); assert.equal(h.children.length, 2);
  h.children[1].emit('close', 1, null); h.advance(1999); assert.equal(h.children.length, 2);
  h.context.stopMicMonitor(); h.advance(100000); assert.equal(h.children.length, 2);
});
test('heartbeat timeout kills a stuck helper and shutdown uses the graceful protocol', () => {
  const h = supervisor(); h.context.startMicMonitor(); h.advance(20000);
  assert.equal(h.children[0].killed, true);
  h.context.stopMicMonitor(); assert.equal(h.children[0].shutdown, 'stop\n');
});
test('late close from a replaced helper cannot erase new Windows state', () => {
  const h = supervisor(); h.context.startMicMonitor(); const old = h.children[0];
  h.context.stopMicMonitor(); h.context.startMicMonitor(); h.context.micActiveApps.add('new');
  old.emit('close', 0, null);
  assert.equal(h.children.length, 2); assert.equal(h.context.micMonitorProc, h.children[1]);
  assert.equal(h.context.micActiveApps.has('new'), true);
});

test('stale helper output and watchdog cannot affect its replacement', () => {
  const h = supervisor(); h.context.startMicMonitor(); const old = h.children[0];
  h.context.stopMicMonitor(); h.context.startMicMonitor();
  h.context.windowsDetector.suspended = false;
  old.stdout.emit('data', 'x'.repeat(200000));
  assert.equal(h.context.windowsDetector.suspended, false);
  old.stdout.emit('data', '{}\n');
  assert.equal(h.lines.length, 0);
  // Feed only the current helper so its heartbeat stays healthy.
  for (let i = 0; i < 5; i++) {
    h.children[1].stdout.emit('data', JSON.stringify({ schemaVersion: 1, type: 'snapshot', healthy: true, endpoints: 2, sessions: [] }) + '\n');
    h.advance(4000);
  }
  assert.equal(h.context.windowsDetector.suspended, false);
});
