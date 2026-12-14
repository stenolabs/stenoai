'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { WindowsMeetingSession } = require('./windows-meeting-session');
const source = fs.readFileSync(require('node:path').join(__dirname, 'main.js'), 'utf8');
function section(start, end) { return source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start))); }
function harness() {
  const context = {
    process: { platform: 'win32' }, autoStartedSession: { windowsMeeting: true, meetingToken: 'call-a', app_id: 'a', recordingId: '1' },
    recordingRuntimeState: { startedAtMs: 1 }, recordingRequestVersion: 0, pendingRecordingStarts: 0,
    pendingCaptureStop: null, currentRecordingProcess: null, systemAudioRecordingActive: false,
    currentRecordingAppendTarget: null, micActiveApps: new Set(['a']), loadAutoDetectMeetingsEnabled: () => true,
    autoStarts: { startFailed() {} }, clearTimeout() {}, setTimeout() { throw new Error('An unrelated recording must not be paused'); },
    windowsDetector: { replacementFor: () => null, reset() {} },
  };
  context.windowsMeetings = new WindowsMeetingSession({
    platform: () => context.process.platform,
    getSession: () => context.autoStartedSession,
    getRecordingId: () => context.recordingRuntimeState.startedAtMs,
    activeApps: context.micActiveApps,
    clearRecording: () => { context.clearAutoStartedSession(); context.autoStarts.startFailed(); },
    log: message => context.sendDebugLog?.(message),
    detector: context.windowsDetector,
  });
  Object.defineProperty(context, 'windowsDetector', {
    get: () => context.windowsMeetings.detector,
    set: detector => { context.windowsMeetings.detector = detector; },
  });
  vm.createContext(context);
  vm.runInContext(section('function windowsMeetingStillActive(', '\n\n\nfunction humanizeAppName') +
    section('function clearAutoStartedSession()', '// Opt-in dev tool:') +
    section('async function handleMicEvent(', '// E2E: a spec plays') +
    section('function handleMicStop(', 'function showMeetingDetectedNotification('), context);
  // Execute the real start handler through its last awaited validation and
  // ownership gate, stopping before recording side effects.
  const prefix = section("ipcMain.handle('start-recording-ui'", '    const actualSessionName = sessionName');
  context.ipcMain = { handle(_name, callback) { context.start = callback; } };
  vm.runInContext(prefix + "return { success: true }; } catch (e) { throw e; } });", context);
  return context;
}
test('a Windows queued request expires while waiting for previous capture to close', async () => {
  const h = harness(); let finish;
  h.pendingCaptureStop = { promise: new Promise(resolve => { finish = resolve; }) };
  const started = h.start(null, 'Note', 'notification_click', undefined, 'call-a');
  h.micActiveApps.clear(); h.clearWindowsMeetingRecording(); h.pendingCaptureStop = null; finish();
  assert.equal((await started).cancelled, true);
});
test('a stale token cannot record a later occurrence of the same process', async () => {
  const h = harness(); h.autoStartedSession.meetingToken = 'call-b';
  assert.equal((await h.start(null, 'Note', 'auto_record', undefined, 'call-a')).cancelled, true);
});

test('snapshot handling uses cached detection consent and disabling it expires queued requests', async () => {
  const { WindowsMeetingDetector } = require('./windows-meeting-detect');
  const { snapshot } = require('../dev/windows-meeting/windows-meeting-simulator');
  const h = harness();
  h.loadAutoDetectMeetingsEnabled = () => { throw new Error('Snapshots must not read configuration'); };
  h.windowsDetector = new WindowsMeetingDetector();
  for (let i = 0; i < 100; i++) await h.handleMicEvent(JSON.stringify(snapshot()));
  h.windowsMeetings.setEnabled(false);
  assert.equal((await h.start(null, 'Note', 'auto_record', undefined, 'call-a')).cancelled, true);
});

test('external master-setting changes update cached consent and watching is disposed', () => {
  const h = harness(), changes = []; let listener, reads = 0, removed = false, enabled = true;
  const fs = { watchFile(_file, _options, fn) { listener = fn; }, unwatchFile(_file, fn) { removed = fn === listener; } };
  h.windowsMeetings.watchConfig(fs, 'synthetic-config', () => { reads++; return enabled; }, value => changes.push(value));
  enabled = false; listener();
  assert.equal(h.windowsMeetings.enabled, false);
  enabled = true; listener();
  assert.deepEqual(changes, [false, true]); assert.equal(reads, 2);
  h.windowsMeetings.close(); assert.equal(removed, true);
});

test('persisted consent is rechecked at queued start and notification decision boundaries', async () => {
  const h = harness(); h.loadAutoDetectMeetingsEnabled = () => false;
  assert.equal(h.windowsMeetingStillActive({ app_id: 'a' }), false);
  assert.equal((await h.start(null, 'Note', 'auto_record', undefined, 'call-a')).cancelled, true);
  h.STENO_BUNDLE_ID = 'steno'; h.callerId = null; h.lastNotifiedAt = new Map();
  h.autoStartedSession.paused = true;
  await h.handleMicEvent(JSON.stringify({ event: 'start', app_id: 'b', meetingKey: 'native:42', windowsMeeting: true }), true);
  assert.equal(h.autoStartedSession.paused, true);
  assert.equal(h.autoStartedSession.app_id, 'a');
});
test('manual start clears the old Windows association; its end cannot pause the new recording', async () => {
  const h = harness();
  assert.equal((await h.start(null, 'Manual note', 'manual')).success, true);
  assert.equal(h.autoStartedSession, null);
  h.systemAudioRecordingActive = true; h.recordingRuntimeState.startedAtMs = 2;
  h.handleMicStop({ app_id: 'a', pid: 42 });
  assert.equal(h.systemAudioRecordingActive, true);
  assert.equal(h.autoStartedSession, null);
});
test('an old call end cannot cancel a newer pending Windows request', () => {
  const h = harness(); h.autoStartedSession = { windowsMeeting: true, meetingToken: 'call-b', app_id: 'b' };
  h.handleMicStop({ app_id: 'a', pid: 42 });
  assert.equal(h.autoStartedSession.meetingToken, 'call-b');
});
test('a call end cannot stop a recording with a different runtime identity', () => {
  const h = harness(); h.systemAudioRecordingActive = true; h.recordingRuntimeState.startedAtMs = 2;
  h.handleMicStop({ app_id: 'a', pid: 42 });
  assert.equal(h.autoStartedSession, null);
  assert.equal(h.systemAudioRecordingActive, true);
});
test('macOS and ordinary recording requests preserve the existing start path', async () => {
  const h = harness(); h.process.platform = 'darwin';
  assert.equal((await h.start(null, 'Note', 'auto_record')).success, true);
  assert.equal(h.autoStartedSession.meetingToken, 'call-a');
});

for (const pid of [42, 43]) test(`Windows resumes during grace with a new occurrence and PID ${pid}`, async () => {
  const h = harness(), sent = [], cancelled = [];
  h.STENO_BUNDLE_ID = 'steno'; h.callerId = null; h.sendDebugLog = () => {};
  h.lastNotifiedAt = new Map(); h.clearTimeout = timer => cancelled.push(timer);
  h.mainWindow = { isDestroyed: () => false, webContents: { send: channel => sent.push(channel) } };
  h.autoStartedSession = { windowsMeeting: true, app_id: 'old', meetingKey: 'ms-teams.exe:42', recordingId: '1',
    paused: true, pauseTimer: 'pause', autoStopTimer: 'stop' };
  if (pid !== 42) h.windowsDetector.replacementFor = () => ({ app_id: 'new' });
  await h.handleMicEvent(JSON.stringify({ event: 'start', windowsMeeting: true, detectionKind: 'native', app_id: 'new', meetingKey: `ms-teams.exe:${pid}`, pid }), true);
  assert.equal(h.autoStartedSession.app_id, 'new');
  assert.equal(h.autoStartedSession.paused, false);
  assert.equal(h.autoStartedSession.meetingKey, `ms-teams.exe:${pid}`);
  assert.deepEqual(cancelled, ['pause', 'stop']);
  assert.deepEqual(sent, ['auto-resume-requested']);
});

test('native PID handoff preserves the owned recording until the replacement also ends', async () => {
  const { WindowsMeetingDetector } = require('./windows-meeting-detect');
  const { snapshot, duplex } = require('../dev/windows-meeting/windows-meeting-simulator');
  const h = harness(), requests = [], timers = [], pending = []; let at = 0;
  h.STENO_BUNDLE_ID = 'steno'; h.callerId = null; h.lastNotifiedAt = new Map(); h.sendDebugLog = () => {};
  h.systemAudioRecordingActive = true;
  h.MEETING_END_AUTOSTOP_GRACE_MS = 10000;
  h.autoStartedSession = { windowsMeeting: true, app_id: 'windows:ms-teams.exe:100:1', meetingKey: 'ms-teams.exe:100', pid: 100, recordingId: '1' };
  h.mainWindow = { isDestroyed: () => false, webContents: { send: channel => requests.push(channel) } };
  h.setTimeout = (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; };
  h.windowsDetector = new WindowsMeetingDetector({ now: () => at, onEvent: evt => pending.push(h.handleMicEvent(JSON.stringify(evt), true)) });
  async function send(time, rows) { at = time; h.windowsDetector.accept(snapshot(rows)); await Promise.all(pending.splice(0)); }
  await send(0, duplex('ms-teams.exe', 100)); await send(4000, duplex('ms-teams.exe', 100));
  for (let time = 6000; time <= 70000; time += 2000) await send(time, duplex('ms-teams.exe', 200));
  assert.equal(h.autoStartedSession.pid, 200); assert.equal(h.autoStartedSession.recordingId, '1');
  assert.equal(h.systemAudioRecordingActive, true); assert.equal(timers.length, 0); assert.deepEqual(requests, []);
  for (let time = 72000; time <= 132000; time += 2000) await send(time, []);
  assert.equal(timers.length, 1); assert.equal(timers[0].ms, 0);
  timers[0].fn();
  assert.deepEqual(requests, ['auto-pause-requested']);
  assert.equal(timers[1].ms, 10000);
});
