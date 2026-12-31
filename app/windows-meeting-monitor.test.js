'use strict';
// Exercise the real main-process supervisor with fake children and a fake clock.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const vm = require('node:vm');
const { WindowsMeetingSession } = require('./windows-meeting-session');
function supervisor(platform = 'win32') {
  const source = fs.readFileSync(require('node:path').join(__dirname, 'main.js'), 'utf8');
  const code = source.slice(source.indexOf('function startMicMonitor() {'), source.indexOf('async function handleMicEvent('));
  const timers = new Map(), children = [], lines = [], logs = [];
  let clock = 0;
  function timer(fn, ms, repeat) { const id = { unref() {} }; timers.set(id, { fn, ms, repeat, at: clock + ms }); return id; }
  const context = {
    micMonitorProc: null, micMonitorRespawnTimer: null, micMonitorRespawnDelay: 1000,
    MIC_MONITOR_BACKOFF_BASE_MS: 1000, MIC_MONITOR_BACKOFF_MAX_MS: 30000, MIC_MONITOR_HEALTHY_RESET_MS: 30000,
    MIC_MONITOR_CLOSE_WAIT_MS: 3000,
    detectionOffTimer: null, micMonitorEndsWithMeeting: false, offeredDetection: null,
    linuxMicTracker: null, micMonitorAwaitsRenderer: false,
    ownMeeting: () => null, withdrawDetection() {},
    autoStarts: { pendingId: () => null, startRefused() {} },
    stoppedMeetingCount: 0, detectedMeetingCount: 0,
    pendingMicStarts: require('./mic-activity').createMicActivity({ isAlive: () => true }),
    browserRechecks: new Map(),
    process: { platform, pid: 999 }, performance: { now: () => clock },
    PW_DUMP_MONITOR_ARGS: require('./linux-mic-monitor').PW_DUMP_MONITOR_ARGS,
    createLinuxMicTracker: require('./linux-mic-monitor').createLinuxMicTracker,
    withoutBackendCredentials: env => env,
    windowsDetector: { suspend() { this.suspended = true; }, reset() {} },
    lastNotifiedAt: new Map(), micActiveApps: new Set(['established']),
    clearAutoStartedSession() {}, getMicMonitorPath: () => 'monitor.exe', fs: { existsSync: () => true }, sendDebugLog: message => logs.push(message),
    handleMicEvent: line => lines.push(line),
    setTimeout: (fn, ms) => timer(fn, ms, false), clearTimeout: id => timers.delete(id),
    setInterval: (fn, ms) => timer(fn, ms, true), clearInterval: id => timers.delete(id),
    spawn: (_path, args, options) => {
      const child = new EventEmitter(); child.stdout = new EventEmitter(); child.stdout.setEncoding = () => {};
      child.stderr = new EventEmitter(); child.stdin = new EventEmitter(); child.stdin.end = value => { child.shutdown = value; };
      child.kill = () => { child.killed = true; return true; }; child.exitCode = null;
      child.args = args; child.options = options; children.push(child); return child;
    },
  };
  context.windowsMeetings = new WindowsMeetingSession({
    platform: () => context.process.platform,
    detector: context.windowsDetector, now: () => clock,
    timers: context,
  });
  vm.createContext(context); vm.runInContext(code, context);
  return { context, children, lines, timers, logs, advance(ms) {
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
  assert.equal(child.killed, true);
  child.stdout.emit('data', '{"schemaVersion":1,"type":"snapshot"}\n');
  assert.equal(h.lines.length, 1, 'an oversized line tail cannot become another message');
});

test('a backlog of valid snapshots in one chunk is not an overflow', () => {
  const h = supervisor(); h.context.startMicMonitor();
  const child = h.children[0];
  const valid = JSON.stringify({ schemaVersion: 1, type: 'snapshot', healthy: true, endpoints: 2, sessions: [] }) + '\n';
  assert.ok(valid.length * 5000 > 128 * 1024);
  child.stdout.emit('data', valid.repeat(5000));
  assert.equal(h.lines.length, 5000);
  assert.equal(child.killed, undefined);
  assert.equal(h.context.micMonitorProc, child);
});

test('whitespace counts toward the message limit', () => {
  const h = supervisor(); h.context.startMicMonitor();
  const child = h.children[0];
  child.stdout.emit('data', ' '.repeat(200000) + '\n');
  assert.equal(child.killed, true);
});

test('a helper that cannot be killed after an overflow is replaced', () => {
  const h = supervisor(); h.context.startMicMonitor();
  const child = h.children[0];
  child.kill = () => false;
  child.stdout.emit('data', 'x'.repeat(200000));
  assert.equal(h.context.micMonitorProc, null);
  h.advance(1000);
  assert.equal(h.children.length, 2);
  child.stdout.emit('data', '{"schemaVersion":1,"type":"snapshot"}\n');
  assert.equal(h.lines.length, 0, 'the old helper no longer speaks');
  child.emit('close', 1, null);
  h.advance(5000);
  assert.equal(h.children.length, 2, 'its late close starts no third helper');
  assert.equal(h.children[1].killed, undefined);
});

test('a silent helper that cannot be killed is replaced by the watchdog', () => {
  const h = supervisor(); h.context.startMicMonitor();
  const child = h.children[0];
  child.kill = () => false;
  h.advance(20000);
  assert.equal(h.context.windowsDetector.suspended, true);
  assert.equal(h.context.micMonitorProc, null);
  h.advance(1000);
  assert.equal(h.children.length, 2);
});

for (const platform of ['darwin', 'linux']) test(`${platform}: spawn error only logs and preserves the original spawn path`, () => {
  const h = supervisor(platform); h.context.startMicMonitor();
  const child = h.children[0];
  const binary = platform === 'linux' ? 'pw-dump' : 'monitor.exe';
  assert.ok(h.logs.includes(`[auto-detect] spawning ${binary}`));
  child.emit('error', new Error('spawn failed'));
  assert.equal(h.context.micMonitorProc, child);
  assert.equal(h.context.micMonitorRespawnTimer, null);
  h.context.stopMicMonitor();
});

for (const platform of ['win32', 'darwin']) test(`${platform}: a missing helper is logged, with its path only off Windows`, () => {
  const h = supervisor(platform);
  h.context.fs.existsSync = () => false;
  h.context.startMicMonitor();
  assert.equal(h.children.length, 0);
  assert.ok(h.logs.includes(platform === 'win32' ? '[auto-detect] mic-monitor missing; auto-detect disabled'
    : '[auto-detect] mic-monitor missing at monitor.exe; auto-detect disabled'));
});

test('spawn error releases the watchdog and schedules only one recovery', () => {
  const h = supervisor(); h.context.startMicMonitor();
  const child = h.children[0];
  child.emit('error', new Error('spawn failed'));
  assert.equal(h.context.micMonitorProc, null);
  assert.equal([...h.timers.values()].filter(t => t.repeat).length, 0);
  child.emit('close', -1, null);
  h.advance(1000);
  assert.equal(h.children.length, 2);
});

test('restarting an observer for a recording with detection off does not re-enable new starts', () => {
  const h = supervisor();
  h.context.micMonitorEndsWithMeeting = true;
  h.context.startMicMonitor();
  assert.equal(h.context.windowsMeetings.enabled, false);
  h.children[0].emit('close', 1, null);
  h.advance(1000);
  assert.equal(h.children.length, 2);
  assert.equal(h.context.windowsMeetings.enabled, false);
});

test('browser calendar recheck survives a Windows helper outage', () => {
  const h = supervisor(), evaluated = [];
  Object.assign(h.context, {
    micSourceKey: require('./mic-activity').micSourceKey,
    BROWSER_RECHECK_MARGIN_MS: 0, autoStartedSession: null,
    windowsMeetingStillActive: () => true, humanizeAppName: () => 'Browser',
    evaluateMicStart: evt => evaluated.push(evt.app_id),
  });
  const evt = { windowsMeeting: true, app_id: 'windows:chrome.exe:family:1', pid: 42 };
  h.context.startMicMonitor();
  h.context.scheduleBrowserRecheck(evt, 1500);
  h.children[0].emit('close', 1, null);
  h.advance(1500);
  assert.deepEqual(evaluated, [evt.app_id]);
  h.context.scheduleBrowserRecheck(evt, 1500);
  h.context.windowsMeetingStillActive = () => false;
  h.advance(1500);
  assert.deepEqual(evaluated, [evt.app_id]);
});

test('cancelled quit preserves detection and confirmed quit disposes it', async () => {
  const source = fs.readFileSync(require('node:path').join(__dirname, 'main.js'), 'utf8');
  const normalized = source.replace(/\r\n/g, '\n');
  const beforeQuitStart = normalized.indexOf("  app.on('before-quit', async (event) => {");
  const beforeQuitEnd = normalized.indexOf("  app.on('open-url'", beforeQuitStart);
  const start = normalized.indexOf('function stopMeetingDetection() {');
  assert.ok(beforeQuitStart >= 0 && beforeQuitEnd > beforeQuitStart && start >= 0);
  const app = new EventEmitter(); let stopped = 0, closed = 0, confirmed = false, asked = 0, quits = 0;
  app.quit = () => { quits++; app.emit('will-quit'); };
  const context = {
    app, stopMicMonitor: () => stopped++, windowsMeetings: { close: () => closed++ },
    premeetingRescheduleTimer: null, clearPreMeetingTimers() {},
    isQuitting: false, quitFlowRunning: false,
    installingUpdate: false,
    quitHold: { holdRepeatedQuit: () => false },
    windowBuilds: { cancelAll() {} },
    workQuitWouldStop: () => true,
    confirmQuit: async () => { asked++; return confirmed; },
  };
  vm.runInNewContext(normalized.slice(beforeQuitStart, beforeQuitEnd) +
    normalized.slice(start, normalized.indexOf('\n}', start) + 2) +
    "\napp.on('will-quit', stopMeetingDetection);", context);
  let prevented = 0;
  const event = { preventDefault() { prevented++; } };
  app.emit('before-quit', event);
  assert.equal(prevented, 1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(asked, 1); assert.equal(quits, 0);
  assert.equal(context.isQuitting, false);
  assert.equal(stopped, 0); assert.equal(closed, 0);
  confirmed = true;
  app.emit('before-quit', event);
  assert.equal(prevented, 2);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(asked, 2); assert.equal(quits, 1);
  assert.equal(context.isQuitting, true);
  assert.equal(stopped, 1); assert.equal(closed, 1);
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
