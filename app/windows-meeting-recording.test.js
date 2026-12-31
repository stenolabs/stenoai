'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const { WindowsMeetingSession } = require('./windows-meeting-session');
const source = fs.readFileSync(require('node:path').join(__dirname, 'main.js'), 'utf8').replace(/\r\n/g, '\n');
function section(start, end) { return source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start))); }
function harness() {
  const context = {
    process: { platform: 'win32' }, autoStartedSession: { windowsMeeting: true, meetingToken: 'call-a', app_id: 'a', recordingId: '1', recording: true, id: 1 },
    recordingRuntimeState: { startedAtMs: 1 }, recordingRequestVersion: 0, pendingRecordingStarts: 0,
    recordingStartCount: 1,
    micMonitorEndsWithMeeting: false, offeredDetection: null, stoppedMeetingCount: 0,
    isQuitting: false, backendJobs: { quitting: false },
    storageGate: { tryEnter: () => () => {} },
    pendingMicStarts: require('./mic-activity').createMicActivity({ isAlive: () => true }),
    micSourceKey: require('./mic-activity').micSourceKey,
    browserRechecks: new Map(), isBrowserApp: require('./meeting-detect').isBrowserApp,
    pendingCaptureStop: null, currentRecordingProcess: null, systemAudioRecordingActive: false,
    currentRecordingAppendTarget: null, micActiveApps: new Set(['a']), loadAutoDetectMeetingsEnabled: () => true,
    loadAutoRecordMeetingsEnabled: () => true, configJsonPath: () => 'synthetic-config',
    autoStarts: { startFailed() {}, pendingId: () => null, startRefused() {} }, clearTimeout() {}, setTimeout() { throw new Error('An unrelated recording must not be paused'); },
    windowsDetector: { replacementFor: () => null, reset() {} },
  };
  context.MEETING_START_WAIT_MS = 10000;
  context.withdrawDetection = () => { context.offeredDetection = null; };
  context.markRecordingPaused = () => {};
  context.resumePausedRecording = () => { context.resumes = (context.resumes || 0) + 1; };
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
  vm.runInContext(section('function waitingMeeting()', 'function clearAutoStartedSession()'), context);
  vm.runInContext(section('function windowsMeetingStillActive(', '\n\n\nfunction humanizeAppName') +
    section('function clearAutoStartedSession()', '// Opt-in dev tool:') +
    section('function clearBrowserRecheck(', '// E2E: a spec plays') +
    section('function handleMicStop(', 'function showMeetingDetectedNotification(') +
    section('function showMeetingDetectedNotification(', '// Starts a recording for a detected meeting'), context);
  // Execute the real start handler through its last awaited validation and
  // ownership gate, stopping before recording side effects.
  const prefix = section("ipcMain.handle('start-recording-ui'", '    const actualSessionName = sessionName');
  context.ipcMain = { handle(_name, callback) { context.start = callback; } };
  vm.runInContext(prefix + "return { success: true }; } catch (e) { throw e; } finally { pendingRecordingStarts--; leaveStorage?.(); } });", context);
  return context;
}
test('a Windows queued request expires while waiting for previous capture to close', async () => {
  const h = harness(); let finish;
  h.pendingCaptureStop = { promise: new Promise(resolve => { finish = resolve; }) };
  const started = h.start(null, 'Note', 'notification_click', undefined, 'call-a');
  h.micActiveApps.clear(); h.clearWindowsMeetingRecording(); h.pendingCaptureStop = null; finish();
  assert.equal((await started).cancelled, true);
});
test('an unattended start needs auto-record still on, a click does not', () => {
  const h = harness();
  h.autoStartedSession.recording = false;
  assert.equal(h.windowsRecordingRequestActive('call-a', 'auto_record'), true);
  h.loadAutoRecordMeetingsEnabled = () => false;
  assert.equal(h.windowsRecordingRequestActive('call-a', 'auto_record'), false);
  assert.equal(h.windowsRecordingRequestActive('call-a', 'notification_click'), true);
  h.loadAutoDetectMeetingsEnabled = () => false;
  assert.equal(h.windowsRecordingRequestActive('call-a', 'notification_click'), false);
});
test('turning auto-record off while an unattended start waits cancels it', async () => {
  const h = harness(); let finish, autoRecord = true;
  h.autoStartedSession.recording = false;
  h.loadAutoRecordMeetingsEnabled = () => autoRecord;
  h.pendingCaptureStop = { promise: new Promise(resolve => { finish = resolve; }) };
  const started = h.start(null, 'Note', 'auto_record', undefined, 'call-a');
  autoRecord = false; h.pendingCaptureStop = null; finish();
  assert.equal((await started).cancelled, true);
});
test('a stale token cannot record a later occurrence of the same process', async () => {
  const h = harness(); h.autoStartedSession.meetingToken = 'call-b';
  h.autoStartedSession.id = 2;
  h.autoStartedSession.recording = false;
  const refused = [];
  h.autoStarts.pendingId = () => 7;
  h.autoStarts.startRefused = id => { if (id === 7) refused.push(id); };
  assert.equal((await h.start(null, 'Note', 'auto_record', undefined, 'call-a')).cancelled, true);
  assert.equal(h.autoStartedSession.meetingToken, 'call-b');
  assert.deepEqual(refused, [], 'a stale occurrence cannot discard the newer start toast');
});

test('an expired owned Windows start immediately releases pending auto-record state', async () => {
  const h = harness(); let failed = 0;
  h.autoStartedSession.recording = false;
  h.autoStarts.startFailed = () => failed++;
  h.micActiveApps.clear();
  assert.equal((await h.start(null, 'Note', 'auto_record', undefined, 'call-a')).cancelled, true);
  assert.equal(h.autoStartedSession, null); assert.equal(failed, 1);
});

test('a refused duplicate start preserves the running Windows meeting and its end handling', async () => {
  const h = harness(), timers = [];
  h.sendDebugLog = () => {};
  h.mainWindow = null;
  h.MEETING_END_AUTOSTOP_GRACE_MS = 10000;
  h.systemAudioRecordingActive = true;
  h.setTimeout = (fn, ms) => { timers.push({ fn, ms }); return timers.length; };
  const session = h.autoStartedSession;
  const answer = await h.start(null, 'Duplicate', 'auto_record', undefined, 'call-a');
  assert.equal(answer.success, false);
  assert.equal(answer.error, 'Recording already in progress');
  assert.equal(h.autoStartedSession, session);
  h.handleMicStop({ app_id: 'a', windowsMeeting: true });
  assert.equal(timers.length, 1, 'the preserved meeting still schedules its end');
  assert.equal(timers[0].ms, 0);
  timers[0].fn();
  assert.equal(h.autoStartedSession.paused, true);
  assert.equal(timers[1].ms, 10000, 'auto-stop remains armed after the pause');
});

test('an expired non-recording Windows session cannot consume a new same-app detection', async () => {
  const h = harness(), evaluated = [];
  h.autoStartedSession = { windowsMeeting: true, app_id: 'a', recording: false,
    requestedAt: 0, meetingKey: 'ms-teams.exe:42', paused: true };
  Object.assign(h, { STENO_BUNDLE_ID: 'steno', callerId: null, lastNotifiedAt: new Map(),
    evaluateMicStart: evt => evaluated.push(evt.app_id) });
  await h.handleMicEvent(JSON.stringify({ event: 'start', app_id: 'a', windowsMeeting: true,
    meetingKey: 'ms-teams.exe:42', pid: 42 }), true);
  assert.deepEqual(evaluated, ['a']);
  assert.equal(h.resumes, undefined);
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

test('persisted consent is rechecked at queued start and resume decision boundaries', async () => {
  const h = harness(); let reads = 0;
  h.loadAutoDetectMeetingsEnabled = () => { reads++; return false; };
  assert.equal(h.windowsMeetingStillActive({ app_id: 'a' }), false);
  assert.equal((await h.start(null, 'Note', 'auto_record', undefined, 'call-a')).cancelled, true);
  h.STENO_BUNDLE_ID = 'steno'; h.callerId = null; h.lastNotifiedAt = new Map();
  h.autoStartedSession = { windowsMeeting: true, app_id: 'a', paused: true };
  await h.handleMicEvent(JSON.stringify({ event: 'start', app_id: 'b', meetingKey: 'native:42', windowsMeeting: true }), true);
  assert.equal(h.micActiveApps.has('b'), true);
  assert.equal(reads, 3);
  assert.equal(h.autoStartedSession.paused, true);
  assert.equal(h.autoStartedSession.app_id, 'a');
});

test('notification action and body click recheck persisted consent for an active meeting', () => {
  const h = harness(), notifications = [], requests = [];
  let enabled = true, reads = 0;
  h.Notification = class extends EventEmitter { constructor() { super(); notifications.push(this); } show() {} };
  h.trackNotificationLifecycle = () => {};
  h.requestAutoRecord = (...args) => requests.push(args);
  h.loadAutoDetectMeetingsEnabled = () => { reads++; return enabled; };
  const evt = { app_id: 'a', windowsMeeting: true, confidence: 'high' };
  h.showMeetingDetectedNotification('Synthetic meeting app', evt, null);
  assert.equal(h.windowsMeetings.enabled, true); assert.equal(h.micActiveApps.has('a'), true);
  enabled = false; // External consent change while the displayed toast is stale.
  notifications[0].emit('action'); notifications[0].emit('click');
  assert.equal(reads, 2); assert.equal(requests.length, 0);
  enabled = true;
  notifications[0].emit('action'); notifications[0].emit('click');
  assert.equal(reads, 4); assert.equal(requests.length, 2);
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
    recording: true, recordingAtPause: 1, paused: true, pauseTimer: 'pause', autoStopTimer: 'stop' };
  if (pid !== 42) h.windowsDetector.replacementFor = () => ({ app_id: 'new' });
  await h.handleMicEvent(JSON.stringify({ event: 'start', windowsMeeting: true, detectionKind: 'native', app_id: 'new', meetingKey: `ms-teams.exe:${pid}`, pid }), true);
  assert.equal(h.autoStartedSession.app_id, 'new');
  assert.equal(h.autoStartedSession.paused, false);
  assert.equal(h.autoStartedSession.meetingKey, `ms-teams.exe:${pid}`);
  assert.deepEqual(cancelled, ['pause', 'stop']);
  assert.equal(h.resumes, 1);
  assert.deepEqual(sent, []);
});

for (const process of ['chrome', 'msedge', 'firefox', 'brave', 'vivaldi', 'opera']) {
  for (const inEvent of [false, true]) test(`${process} prompts only during a calendar event`, async () => {
    const h = harness(), actions = [];
    const app_id = `windows:${process}.exe:family:1`;
    h.micActiveApps.add(app_id);
    Object.assign(h, {
      lastNotifiedAt: new Map(), MIC_NOTIFICATION_DEBOUNCE_MS: 1000,
      sendDebugLog() {}, humanizeAppName: () => 'Browser',
      configJsonPath: () => 'synthetic-config', loadAutoRecordMeetingsEnabled: () => true,
      getCalendarEventForNow: async () => inEvent ? { start: new Date(Date.now() - 1000).toISOString(), end: new Date(Date.now() + 60000).toISOString() } : null,
      isCalendarEventInProgress: require('./calendar-now').isCalendarEventInProgress,
      msUntilEventStart: require('./calendar-now').msUntilEventStart,
      showMeetingDetectedNotification: () => actions.push('prompt'),
    });
    await h.evaluateMicStart({ app_id, windowsMeeting: true, detectionKind: 'browser', confidence: 'medium' });
    assert.deepEqual(actions, inEvent ? ['prompt'] : []);
  });
}

test('a new browser tab occurrence cannot resume a paused recording', async () => {
  const h = harness(), sent = [];
  Object.assign(h, { STENO_BUNDLE_ID: 'steno', callerId: null, lastNotifiedAt: new Map(),
    systemAudioRecordingActive: true, sendDebugLog() {},
    mainWindow: { isDestroyed: () => false, webContents: { send: message => sent.push(message) } },
  });
  h.autoStartedSession = { windowsMeeting: true, app_id: 'windows:chrome.exe:family:1',
    meetingKey: 'chrome.exe:family', recording: true, paused: true, recordingAtPause: 1 };
  await h.handleMicEvent(JSON.stringify({ event: 'start', windowsMeeting: true, detectionKind: 'browser',
    app_id: 'windows:chrome.exe:family:2', meetingKey: 'chrome.exe:family', pid: 200 }), true);
  assert.equal(h.autoStartedSession.paused, true);
  assert.equal(h.autoStartedSession.app_id, 'windows:chrome.exe:family:1');
  assert.deepEqual(sent, []);
});

for (const scenario of ['native', 'ambiguous', 'ended-during-lookup']) {
  test(`merged calendar lookup preserves Windows ${scenario} recording policy`, async () => {
    const h = harness(), actions = [];
    h.lastNotifiedAt = new Map(); h.MIC_NOTIFICATION_DEBOUNCE_MS = 1000;
    h.sendDebugLog = () => {}; h.humanizeAppName = () => 'Meeting';
    h.configJsonPath = () => 'synthetic-config'; h.loadAutoRecordMeetingsEnabled = () => true;
    h.autoStarts.begin = () => 'request';
    h.requestAutoRecord = () => { actions.push('record'); return true; };
    h.showMeetingDetectedNotification = () => actions.push('prompt');
    h.getCalendarEventForNow = async () => {
      // A helper outage invalidates raw mic lookups, but established Windows
      // presence remains until healthy snapshots confirm the meeting ended.
      h.pendingMicStarts.reset();
      if (scenario === 'ended-during-lookup') h.micActiveApps.clear();
      return null;
    };
    await h.evaluateMicStart({ app_id: 'a', windowsMeeting: true,
      confidence: scenario === 'ambiguous' ? 'medium' : 'high' });
    assert.deepEqual(actions, scenario === 'native' ? ['record'] : scenario === 'ambiguous' ? ['prompt'] : []);
  });
}

test('native PID handoff preserves the owned recording until the replacement also ends', async () => {
  const { WindowsMeetingDetector } = require('./windows-meeting-detect');
  const { snapshot, duplex } = require('../dev/windows-meeting/windows-meeting-simulator');
  const h = harness(), requests = [], timers = [], pending = []; let at = 0;
  h.STENO_BUNDLE_ID = 'steno'; h.callerId = null; h.lastNotifiedAt = new Map(); h.sendDebugLog = () => {};
  h.systemAudioRecordingActive = true;
  h.MEETING_END_AUTOSTOP_GRACE_MS = 10000;
  h.autoStartedSession = { windowsMeeting: true, app_id: 'windows:ms-teams.exe:100:1', meetingKey: 'ms-teams.exe:100', pid: 100, recordingId: '1', recording: true };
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
  assert.deepEqual(requests, ['auto-paused']);
  assert.equal(timers[1].ms, 10000);
});

test('re-enabling detection freshly confirms a group that became active while disabled', () => {
  const { snapshot, duplex } = require('../dev/windows-meeting/windows-meeting-simulator');
  let at = 0;
  const events = [];
  const session = new WindowsMeetingSession({ platform: () => 'win32', now: () => at,
    getSession: () => ({ windowsMeeting: true }), onEvent: evt => events.push(evt) });
  function send(time, rows) { at = time; session.accept(snapshot(rows)); }
  const owned = duplex('hdxrtcengine.exe', 100);
  send(0, owned); send(4000, owned);
  // An unconfirmed group also must not finish confirmation while disabled.
  send(6000, [...owned, ...duplex('zoom.exe', 200)]);
  session.setEnabled(false);
  send(10000, [...owned, ...duplex('zoom.exe', 200), ...duplex('hdxrtcengine.exe', 300)]);
  assert.equal(session.detector.groups.size, 1);
  assert.deepEqual(events.map(evt => evt.app_name), ['Citrix conferencing']);
  session.setEnabled(true);
  send(12000, [...owned, ...duplex('zoom.exe', 200)]);
  assert.equal(events.length, 1);
  send(16000, [...owned, ...duplex('zoom.exe', 200)]);
  assert.deepEqual(events.map(evt => evt.app_name), ['Citrix conferencing', 'Zoom']);
});

const SETUP_END = '// The mic monitor and the pre-meeting timers stop in will-quit';
test('config-file: turning detection on again starts the monitor without a second watcher', () => {
  const h = harness();
  let enabled = true, watcher, watches = 0, starts = 0, stops = 0;
  Object.assign(h, {
    IS_E2E: false, app: { isPackaged: true }, AUTO_DETECT_ENV: 'STENOAI_AUTO_DETECT', rendererShortcutReady: true,
    sendDebugLog() {}, loadAutoDetectMeetingsEnabled: () => enabled, isAutoDetectSupported: () => true,
    configJsonPath: () => 'synthetic-config', offeredDetection: null,
    fs: { watchFile(_file, _options, fn) { watches++; watcher = fn; } },
    startMicMonitor: () => { starts++; }, stopMicMonitor: () => { stops++; },
    ipcMain: { handle() {} },
  });
  h.autoStartedSession = null;
  vm.runInContext(section('function disableNewMeetingDetection()', '// Auto-record (#463)') +
    section('function setupAutoMeetingDetector()', SETUP_END), h);
  h.setupAutoMeetingDetector();
  assert.deepEqual([watches, starts, stops], [1, 1, 0]);
  enabled = false; watcher();
  assert.equal(h.windowsMeetings.enabled, false);
  assert.deepEqual([watches, starts, stops], [1, 1, 1]);
  enabled = true; watcher();
  assert.equal(h.windowsMeetings.enabled, true);
  assert.deepEqual([watches, starts, stops], [1, 2, 1]);
  // Off during an owned meeting keeps the monitor only until that meeting
  // ends; on again makes it a regular monitor once more.
  h.autoStartedSession = { windowsMeeting: true, recording: true, meetingToken: 'call-a', app_id: 'a' };
  Object.assign(h, { clearBrowserRechecks() {}, detectionOffTimer: null, MEETING_START_WAIT_MS: 10000,
    clearTimeout() {}, setTimeout: () => ({}) });
  enabled = false; watcher();
  assert.equal(h.micMonitorEndsWithMeeting, true);
  assert.deepEqual([watches, starts, stops], [1, 2, 1]);
  enabled = true; watcher();
  assert.equal(h.micMonitorEndsWithMeeting, false);
});

for (const route of ['settings', 'config-file']) test(`${route}: disabled detection keeps only the owned Windows meeting lifecycle`, async () => {
  const { WindowsMeetingDetector } = require('./windows-meeting-detect');
  const { snapshot, duplex } = require('../dev/windows-meeting/windows-meeting-simulator');
  const h = harness(), timers = [], sent = [], pending = [];
  let at = 0, enabled = true, watcher, stopped = 0;
  Object.assign(h, {
    IS_E2E: true, detectionOffTimer: null, MEETING_END_AUTOSTOP_GRACE_MS: 10000,
    STENO_BUNDLE_ID: 'steno', callerId: null, lastNotifiedAt: new Map(),
    sendDebugLog() {}, loadAutoDetectMeetingsEnabled: () => enabled,
    runPythonScript: async () => JSON.stringify({ success: true }),
    setTimeout: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer; },
    setImmediate: fn => fn(),
    stopMicMonitor: () => { stopped++; h.windowsMeetings.stop(); },
    mainWindow: { isDestroyed: () => false, webContents: { send: channel => sent.push(channel) } },
  });
  h.autoStartedSession = { windowsMeeting: true, recording: true, recordingId: '1',
    app_id: 'windows:hdxrtcengine.exe:100:1', meetingKey: 'hdxrtcengine.exe:100', pid: 100 };
  h.systemAudioRecordingActive = true;
  h.windowsDetector = new WindowsMeetingDetector({ now: () => at,
    onEvent: evt => pending.push(h.handleMicEvent(JSON.stringify(evt), true)) });
  h.ipcMain = { handle(_name, handler) { h.setDetection = handler; } };
  vm.runInContext(section('function disableNewMeetingDetection()', '// Auto-record (#463)') +
    section('function autoStopEndedMeeting()', '// The detected meeting whose recording'), h);
  async function send(time, rows) {
    at = time; await h.handleMicEvent(JSON.stringify(snapshot(rows)));
    await Promise.all(pending.splice(0));
  }
  await send(0, duplex('hdxrtcengine.exe', 100));
  await send(4000, duplex('hdxrtcengine.exe', 100));
  enabled = false;
  if (route === 'settings') assert.equal((await h.setDetection({}, false)).success, true);
  else {
    // Through the real registration, so the callback main.js passes is tested.
    Object.assign(h, { fs: { watchFile(_file, _options, fn) { watcher = fn; } }, configJsonPath: () => 'synthetic-config' });
    vm.runInContext(section('function setupAutoMeetingDetector()', SETUP_END), h);
    h.setupAutoMeetingDetector();
    watcher();
  }
  assert.equal(h.windowsMeetings.enabled, false);
  assert.equal(h.windowsMeetings.observing, true);
  assert.equal(h.micMonitorEndsWithMeeting, true);
  assert.equal(stopped, 0);
  for (let time = 6000; time <= 10000; time += 2000) {
    await send(time, [...duplex('hdxrtcengine.exe', 100).slice(1), ...duplex('zoom.exe', 200), ...duplex('hdxrtcengine.exe', 300)]);
  }
  assert.equal(h.autoStartedSession.paused, undefined, 'mute cannot end the owned meeting');
  assert.equal([...h.micActiveApps].some(id => id.includes('zoom.exe')), false, 'new starts are ignored');
  assert.equal(h.windowsDetector.groups.has('hdxrtcengine.exe:300'), false, 'no post-disable handoff candidate is established');
  for (let time = 12000; time <= 72000; time += 2000) await send(time, [...duplex('zoom.exe', 200), ...duplex('hdxrtcengine.exe', 300)]);
  const pause = timers.find(timer => timer.ms === 0);
  assert.ok(pause, 'healthy absence still confirms the owned end');
  pause.fn();
  assert.deepEqual(sent, ['auto-paused']);
  timers.at(-1).fn();
  assert.deepEqual(sent, ['auto-paused', 'auto-summarise-requested']);
  assert.equal(h.autoStartedSession, null);
  assert.equal(stopped, 1);
  assert.equal(h.windowsMeetings.observing, false);
});

// Real detector and handlers from main.js; evaluateMicStart stands for what
// follows a start (a notification or an unattended recording).
function liveDetection(h) {
  const { WindowsMeetingDetector } = require('./windows-meeting-detect');
  const { snapshot } = require('../dev/windows-meeting/windows-meeting-simulator');
  const pending = [], evaluated = []; let at = 0;
  Object.assign(h, { STENO_BUNDLE_ID: 'steno', callerId: null, lastNotifiedAt: new Map(),
    sendDebugLog() {}, humanizeAppName: evt => evt.app_name, closeSilentCallNotice() {}, linuxMicTracker: null, detectedMeetingCount: 0 });
  h.realEvaluateMicStart = h.evaluateMicStart;
  h.evaluateMicStart = evt => { evaluated.push(evt.app_id); };
  h.windowsDetector = new WindowsMeetingDetector({ now: () => at, onEvent: evt => pending.push(h.handleMicEvent(JSON.stringify(evt), true)) });
  // The first steps of the Stop button's path, up to where the stop itself begins.
  vm.runInContext(`async function stopRecordingHead(sender, { meetingEnded = false } = {}) {${
    section('async function stopRecordingUi(', '  // Also cancels a start waiting').split('\n').slice(1).join('\n')}}`, h);
  // Snapshots go through main.js like the helper's lines.
  async function send(time, rows) { at = time; await h.handleMicEvent(JSON.stringify(snapshot(rows))); await Promise.all(pending.splice(0)); }
  return { send, evaluated };
}

test('after a stop by hand, the same call does not start again when its audio process changes', async () => {
  const { duplex } = require('../dev/windows-meeting/windows-meeting-simulator');
  const h = harness(); h.autoStartedSession = null;
  const { send, evaluated } = liveDetection(h);
  await send(0, duplex('zoom.exe', 100)); await send(4000, duplex('zoom.exe', 100));
  assert.deepEqual(evaluated, ['windows:zoom.exe:100:1']);
  await h.stopRecordingHead(null);
  // The call goes on with a new audio process.
  for (let time = 6000; time <= 20000; time += 2000) await send(time, duplex('zoom.exe', 200));
  assert.deepEqual(evaluated, ['windows:zoom.exe:100:1'], 'the call that was stopped by hand stays held');
  // Once Zoom has closed the microphone for a while, a new call is a new meeting.
  for (let time = 22000; time <= 84000; time += 2000) await send(time, []);
  await send(86000, duplex('zoom.exe', 300)); await send(90000, duplex('zoom.exe', 300));
  assert.deepEqual(evaluated, ['windows:zoom.exe:100:1', 'windows:zoom.exe:300:3']);
});

test('a meeting that begins while another is still being recorded is offered once that recording ends', async () => {
  const { duplex } = require('../dev/windows-meeting/windows-meeting-simulator');
  const h = harness();
  const { send, evaluated } = liveDetection(h);
  h.MEETING_END_AUTOSTOP_GRACE_MS = 10000; h.mainWindow = null; h.setTimeout = () => 0;
  await send(0, duplex('ms-teams.exe', 100)); await send(4000, duplex('ms-teams.exe', 100));
  // Its recording runs.
  h.systemAudioRecordingActive = true;
  h.autoStartedSession = { windowsMeeting: true, app_id: 'windows:ms-teams.exe:100:1', meetingKey: 'ms-teams.exe:100',
    pid: 100, recordingId: '1', recording: true };
  // Teams ends, Zoom begins right after: the real start handler finds a recording running.
  h.evaluateMicStart = h.realEvaluateMicStart;
  for (let time = 6000; time <= 70000; time += 2000) await send(time, duplex('zoom.exe', 200));
  // Teams has ended. How its recording stops does not matter here; it is
  // cleared by hand, and what follows is the second look at Zoom.
  for (let time = 72000; time <= 128000; time += 2000) await send(time, duplex('zoom.exe', 200));
  h.systemAudioRecordingActive = false; h.clearAutoStartedSession();
  evaluated.length = 0;
  h.evaluateMicStart = async evt => { evaluated.push(evt.app_id); };
  // A helper message that is no snapshot says nothing about what is on now.
  const { snapshot } = require('../dev/windows-meeting/windows-meeting-simulator');
  await h.handleMicEvent(JSON.stringify({ ...snapshot(duplex('zoom.exe', 200)), sessions: 'not a list' }));
  await new Promise(setImmediate);
  assert.deepEqual(evaluated, [], 'an invalid helper message is no reason to look again');
  await send(130000, duplex('zoom.exe', 200)); await new Promise(setImmediate);
  assert.deepEqual(evaluated, ['windows:zoom.exe:200:2'], 'the Zoom meeting that is still on is offered now');
  await send(132000, duplex('zoom.exe', 200)); await new Promise(setImmediate);
  assert.deepEqual(evaluated, ['windows:zoom.exe:200:2'], 'and only once');
});

test('a Windows meeting dropped because another unattended start was pending is looked at again later', async () => {
  const h = harness(), deferred = [];
  const evt = { app_id: 'windows:zoom.exe:200:2', meetingKey: 'zoom.exe:200', windowsMeeting: true, detectionKind: 'native', confidence: 'high' };
  h.micActiveApps.add(evt.app_id);
  Object.assign(h, {
    lastNotifiedAt: new Map(), MIC_NOTIFICATION_DEBOUNCE_MS: 60000, sendDebugLog() {}, humanizeAppName: () => 'Zoom',
    getCalendarEventForNow: async () => null, isCalendarEventInProgress: () => false, msUntilEventStart: () => null,
  });
  h.autoStarts.begin = () => null;
  h.windowsMeetings.defer = e => deferred.push(e.app_id);
  await h.evaluateMicStart(evt);
  assert.deepEqual(deferred, [evt.app_id]);
  assert.equal(h.lastNotifiedAt.has(evt.app_id), false, 'the debounce does not hold back the second look');
});

test('a Windows meeting dropped while another unattended start was pending is offered once that start is over', async () => {
  const { duplex } = require('../dev/windows-meeting/windows-meeting-simulator');
  const h = harness(); h.autoStartedSession = null;
  const { send, evaluated } = liveDetection(h);
  Object.assign(h, {
    MIC_NOTIFICATION_DEBOUNCE_MS: 60000, getCalendarEventForNow: async () => null,
    isCalendarEventInProgress: () => false, msUntilEventStart: () => null,
  });
  // Another unattended start is waiting for its recording to begin.
  let pending = 7;
  h.autoStarts.pendingId = () => pending;
  h.autoStarts.begin = () => null;
  h.evaluateMicStart = h.realEvaluateMicStart;
  await send(0, duplex('zoom.exe', 200)); await send(4000, duplex('zoom.exe', 200));
  await send(6000, duplex('zoom.exe', 200)); await new Promise(setImmediate);
  evaluated.length = 0;
  h.evaluateMicStart = async evt => { evaluated.push(evt.app_id); };
  await send(8000, duplex('zoom.exe', 200)); await new Promise(setImmediate);
  assert.deepEqual(evaluated, [], 'not while the other start is pending');
  pending = null;
  await send(10000, duplex('zoom.exe', 200)); await new Promise(setImmediate);
  assert.deepEqual(evaluated, ['windows:zoom.exe:200:1'], 'the Zoom meeting is looked at again');
  await send(12000, duplex('zoom.exe', 200)); await new Promise(setImmediate);
  assert.deepEqual(evaluated, ['windows:zoom.exe:200:1'], 'and only once');
});
