'use strict';
// A detected meeting ends only the recording that was started for it (main.js).
// Runs main.js's own start handler and mic-stop handling, extracted from the
// source.
const { test, mock } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { createAutoStarts } = require('./auto-record');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const text = (match) => file.statements.find(match).getText(file);
const fn = (name) => text((s) => ts.isFunctionDeclaration(s) && s.name?.text === name);
const constant = (name) => text((s) => ts.isVariableStatement(s)
  && s.declarationList.declarations.some((d) => d.name.getText(file) === name));
const ipc = (channel, method = 'handle') => text((s) => ts.isExpressionStatement(s) && ts.isCallExpression(s.expression)
  && s.expression.expression.getText(file) === `ipcMain.${method}`
  && s.expression.arguments[0].text === channel);

const ZOOM = { app_id: 'us.zoom.xos', pid: 11 };
const OTHER = { app_id: 'com.example.dictation', pid: 22 };

const noop = () => {};

function load() {
  const handlers = {};
  const sent = [];
  let meetingId;
  const clock = { now: 1000 };
  const mainWindow = { isDestroyed: () => false, webContents: { send: (channel, data) => {
    sent.push(channel);
    if (channel === 'auto-record-requested') meetingId = data.meetingId;
  } } };
  const autoStarts = createAutoStarts();
  const sandbox = {
    WINDOWS_MEETING_E2E_FAST: false,
    windowsMeetings: { isWindows: false, failed: noop, starting: noop, bind: noop, hold: noop,
      binding: () => ({}), ignoreEnd: () => false, replace: () => false,
      setEnabled: noop, stop: noop, stopProcess: () => false },
    windowsRecordingRequestActive: () => true,
    clearWindowsMeetingRecording: noop,
    mainWindow, autoStarts, Date: { now: () => clock.now }, setTimeout, clearTimeout, setImmediate, console,
    ipcMain: { handle: (name, f) => { handlers[name] = f; }, on: (name, f) => { handlers[name] = f; } },
    storageGate: { tryEnter: () => noop },
    recordingRequestVersion: 0, pendingRecordingStarts: 0, pendingCaptureStop: null, recordingStartCount: 0,
    currentRecordingProcess: null, currentRecordingSessionName: null, systemAudioRecordingActive: false,
    autoStartedSession: null, detectedMeetingCount: 0, stoppedMeetingCount: 0, liveTranscriptState: {}, startedDraftStems: new Set(),
    recordingRuntimeState: { startedAtMs: 1 }, RECORDING_TRIGGERS: new Set(),
    safeSessionStem: String, userNotesFilePath: () => '', getOutputDir: () => '', fs: { existsSync: () => false },
    pendingRecordings: { settleDraft: noop }, resolveRecordingsDir: noop, summaryFileForAudio: noop, isRecordingInUse: noop,
    loadTranscriptionEngine: () => 'whisper', startRecordingRuntimeState: noop, applyRecordingBackgroundThrottling: noop,
    updateTrayIcon: noop, sendDebugLog: noop, exposeMainWindow: noop, trackEvent: noop,
    withTimeout: async () => null, getCalendarEventForNow: async () => null, calendarMeetingProvider: noop,
    resetRecordingRuntimeState: noop, closeSleepPausedNotification: noop, updateTrayMenu: noop,
    isQuitting: false, backendJobs: { quitting: false },
    pausedBySleep: false, linuxMicTracker: null,
    offeredDetection: null, trackNotificationLifecycle: noop, closeSilentCallNotice: noop,
    micMonitorEndsWithMeeting: false, micMonitorAwaitsRenderer: false, detectionOffTimer: null, micMonitorRespawnTimer: null,
    micMonitorProc: { kill() { sandbox.monitorStopped = true; } }, lastNotifiedAt: new Map(),
    STENO_BUNDLE_ID: 'steno', callerId: null, isMeetingApp: () => true, ALLOW_DEVICE_LEVEL_FALLBACK: false,
    micActiveApps: new Set(), micSourceKey: (evt) => evt.app_id, clearBrowserRecheck: noop,
    pendingMicStarts: { reset: noop, prune: noop, stop: noop, start: noop, begin: noop, done: noop, isCurrent: () => true }, clearBrowserRechecks: noop,
    runPythonScript: async () => '{"success": true}',
    captureOwnerWebContents: null, captureClaimedRecordingId: null, activeSysAudioWriteStream: null, sysAudioHandoff: null,
    process: { platform: 'test' }, STORAGE_CHANGING_ERROR: '', showRecordingFailedNotification: noop, buildCaptureErrorBody: noop,
    stopLiveTranscribe: noop,
    evaluateMicStart: async (evt) => { sandbox.evaluated = evt.app_id; },
    isBrowserApp: () => false, classifyErrorReason: noop,
  };
  vm.runInNewContext([
    constant('MEETING_END_DEBOUNCE_MS'), constant('MEETING_END_AUTOSTOP_GRACE_MS'),
    fn('requestAutoRecord'), fn('showMeetingDetectedNotification'), fn('handleMicEvent'), fn('handleMicStop'), fn('autoStopEndedMeeting'), fn('clearAutoStartedSession'),
    constant('MEETING_START_WAIT_MS'), fn('waitingMeeting'), fn('ownMeeting'), fn('stopMicMonitor'),
    fn('resumeAutoStartedSession'), fn('markRecordingPaused'), fn('markRecordingResumed'), fn('resumePausedRecording'),
    fn('resumeRecordingByHand'), fn('stopRecordingUi'), ipc('start-recording-ui'), ipc('pause-recording-ui'), ipc('resume-recording-ui'),
    fn('disableNewMeetingDetection'), ipc('set-auto-detect-meetings'), ipc('recording-capture-error', 'on'), fn('abandonCaptureForRenderer'),
  ].join('\n'), sandbox);
  return {
    sandbox, sent, autoStarts, clock,
    detect(evt, { focus = false } = {}) {
      if (!focus) assert.notEqual(autoStarts.begin({ appName: evt.app_id }), null);
      assert.equal(sandbox.requestAutoRecord(evt.app_id, evt, null, { focus }), true);
      sent.length = 0;
    },
    lastMeetingId: () => meetingId,
    start: (trigger, id = trigger === 'manual' ? undefined : meetingId) => handlers['start-recording-ui']({}, 'Call', trigger, undefined, id),
    resume: () => handlers['resume-recording-ui'](),
    pause: () => handlers['pause-recording-ui'](),
    detectionOff: () => handlers['set-auto-detect-meetings']({}, false),
    captureFails: () => handlers['recording-capture-error']({}, 'x', 'Error', 'start'),
    micStop: (evt) => sandbox.handleMicStop({ event: 'stop', ...evt }),
  };
}

// Whether the meeting's end pauses and then stops what is recording.
function endsWith(t, evt) {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    t.sandbox.setTimeout = setTimeout;
    t.sandbox.clearTimeout = clearTimeout;
    t.micStop(evt);
    mock.timers.tick(10 * 60_000);
    // The pause schedules the stop.
    mock.timers.tick(10 * 60_000);
    return [...t.sent];
  } finally {
    mock.timers.reset();
  }
}

for (const [trigger, focus] of [['auto_record', false], ['notification_click', true]]) {
  test(`${trigger}: the meeting's end stops its own recording`, async () => {
    const t = load();
    t.detect(ZOOM, { focus });
    assert.equal((await t.start(trigger)).success, true);
    assert.deepEqual(endsWith(t, ZOOM), ['auto-paused', 'auto-summarise-requested']);
  });

  test(`${trigger}: a recording begun by hand first is not stopped with the meeting`, async () => {
    const t = load();
    t.detect(ZOOM, { focus });
    assert.equal((await t.start('manual')).success, true);
    assert.equal((await t.start(trigger)).success, false);
    assert.equal(t.autoStarts.isPending(), false);
    assert.deepEqual(endsWith(t, ZOOM), []);
  });
}

test("another app's mic ending does not take the meeting from a start that still waits", async () => {
  const t = load();
  let closed;
  t.sandbox.pendingCaptureStop = { promise: new Promise((resolve) => { closed = resolve; }) };
  t.detect(ZOOM);
  const started = t.start('auto_record');
  t.micStop(OTHER);
  t.sandbox.pendingCaptureStop = null;
  closed();
  assert.equal((await started).success, true);
  assert.deepEqual(endsWith(t, ZOOM), ['auto-paused', 'auto-summarise-requested']);
});

test('a refused start leaves the running recording its own meeting', async () => {
  const t = load();
  t.detect(ZOOM);
  await t.start('auto_record');
  assert.equal((await t.start('auto_record')).success, false);
  assert.deepEqual(endsWith(t, ZOOM), ['auto-paused', 'auto-summarise-requested']);
});

test('a second meeting does not take over a start that is still on its way', async () => {
  const t = load();
  t.detect(ZOOM);
  assert.equal(t.sandbox.requestAutoRecord('FaceTime', OTHER, null, { focus: true }), false);
  await t.start('auto_record');
  assert.deepEqual(endsWith(t, OTHER), []);
  assert.deepEqual(endsWith(t, ZOOM), ['auto-paused', 'auto-summarise-requested']);
});

test('a start that never arrived does not hold back the next meeting', () => {
  const t = load();
  t.detect(ZOOM, { focus: true });
  t.clock.now += 10_000;
  assert.equal(t.sandbox.ownMeeting(), null);
  t.detect(OTHER, { focus: true });
  assert.equal(t.sandbox.ownMeeting().app_id, OTHER.app_id);
});

test('without a window no meeting is kept', () => {
  const t = load();
  t.sandbox.mainWindow = null;
  assert.equal(t.sandbox.requestAutoRecord('Zoom', ZOOM, null, { focus: false }), false);
  assert.equal(t.sandbox.autoStartedSession, null);
});

for (const [trigger, focus] of [['auto_record', false], ['notification_click', true]]) {
  test(`${trigger}: a start that arrives late still ends with its meeting`, async () => {
    const t = load();
    t.detect(ZOOM, { focus });
    t.clock.now += 12_000;
    assert.equal((await t.start(trigger)).success, true);
    assert.deepEqual(endsWith(t, ZOOM), ['auto-paused', 'auto-summarise-requested']);
  });
}

test('a start that arrives after a newer meeting does not take that one over', async () => {
  const t = load();
  t.detect(ZOOM, { focus: true });
  const late = t.lastMeetingId();
  t.clock.now += 10_000;
  t.detect(OTHER, { focus: true });
  assert.equal((await t.start('notification_click', late)).success, true);
  assert.deepEqual(endsWith(t, OTHER), []);
});

test('a cancelled start frees the next detection', async () => {
  const t = load();
  let closed;
  t.sandbox.pendingCaptureStop = { promise: new Promise((resolve) => { closed = resolve; }) };
  t.detect(ZOOM);
  const started = t.start('auto_record');
  // Stop, as stopRecordingUi cancels a waiting start.
  t.sandbox.recordingRequestVersion += 1;
  closed();
  assert.equal((await started).cancelled, true);
  t.detect(OTHER);
  assert.equal(t.sandbox.ownMeeting().app_id, OTHER.app_id);
});

test('a start stopped before it reached main frees the next detection', async () => {
  const t = load();
  t.detect(ZOOM);
  // The renderer drops the start, so start-recording-ui never answers it.
  assert.equal((await t.sandbox.stopRecordingUi({})).success, true);
  t.detect(OTHER);
  assert.equal(t.sandbox.ownMeeting().app_id, OTHER.app_id);
});

test('a start that arrives after its stop is cancelled and leaves a newer one alone', async () => {
  const t = load();
  t.detect(ZOOM);
  const late = t.lastMeetingId();
  await t.sandbox.stopRecordingUi({});
  t.detect(OTHER);
  assert.equal((await t.start('auto_record', late)).cancelled, true);
  assert.equal(t.sandbox.systemAudioRecordingActive, false);
  assert.notEqual(t.autoStarts.pendingId(), null);
  assert.equal((await t.start('auto_record')).success, true);
  assert.deepEqual(endsWith(t, OTHER), ['auto-paused', 'auto-summarise-requested']);
});

test('the automatic stop of an ended meeting does not drop the announcement of a waiting start', async () => {
  const t = load();
  t.detect(ZOOM);
  await t.sandbox.stopRecordingUi({}, { meetingEnded: true });
  assert.notEqual(t.autoStarts.pendingId(), null);
});

test('a newer detection or turning detection off closes the one still offered, also while a meeting is recorded', async () => {
  for (const recorded of [false, true]) {
    const t = load();
    const closed = [];
    const taps = [];
    t.sandbox.Notification = class {
      constructor({ body }) { this.body = body; }
      on(event, tap) { if (event === 'action') taps.push(tap); }
      show() {}
      close() { closed.push(this.body); }
    };
    if (recorded) {
      t.detect(ZOOM);
      await t.start('auto_record');
    }
    const requested = [];
    t.sandbox.requestAutoRecord = (appName) => requested.push(appName);
    t.sandbox.showMeetingDetectedNotification('First', OTHER, null);
    t.sandbox.showMeetingDetectedNotification('Second', OTHER, null);
    assert.deepEqual(closed, ['First']);
    taps.forEach((tap) => tap());
    assert.deepEqual(requested, ['Second'], 'a tap on the first one came too late');
    await t.detectionOff();
    assert.deepEqual(closed, ['First', 'Second']);
    taps.forEach((tap) => tap());
    assert.deepEqual(requested, ['Second']);
  }
});

test('with detection turned off meanwhile, the monitor stops once the meeting is over', async () => {
  const t = load();
  t.detect(ZOOM);
  await t.start('auto_record');
  await t.detectionOff();
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  t.micStop(OTHER);
  await tick();
  assert.equal(t.sandbox.monitorStopped, undefined);
  assert.deepEqual(endsWith(t, ZOOM), ['auto-paused', 'auto-summarise-requested']);
  // Not within the report that ended it, whose other apps are still to come.
  assert.equal(t.sandbox.monitorStopped, undefined);
  await t.sandbox.handleMicEvent(JSON.stringify({ event: 'start', ...OTHER }));
  assert.equal(t.sandbox.evaluated, undefined, 'nothing new is detected');
  await tick();
  assert.equal(t.sandbox.monitorStopped, true);
  t.sandbox.micMonitorEndsWithMeeting = false;
  await t.sandbox.handleMicEvent(JSON.stringify({ event: 'start', ...OTHER }));
  assert.equal(t.sandbox.evaluated, OTHER.app_id, 'unlike with detection on');
});

test('turned off while the recording is still on its way, detection goes on until it ends with its call', async () => {
  const t = load();
  t.detect(ZOOM);
  await t.detectionOff();
  assert.equal(t.sandbox.monitorStopped, undefined);
  await t.start('auto_record');
  assert.deepEqual(endsWith(t, ZOOM), ['auto-paused', 'auto-summarise-requested']);
  const idle = load();
  await idle.detectionOff();
  assert.equal(idle.sandbox.monitorStopped, true);
});

test('turned off while a recording is on its way that never comes, the monitor stops all the same', async (c) => {
  const t = load();
  c.mock.timers.enable({ apis: ['setTimeout'] });
  t.sandbox.setTimeout = setTimeout;
  t.detect(ZOOM);
  await t.detectionOff();
  c.mock.timers.tick(9_999);
  assert.equal(t.sandbox.monitorStopped, undefined);
  c.mock.timers.tick(1);
  assert.equal(t.sandbox.monitorStopped, true);
  assert.equal((await t.start('auto_record')).cancelled, true, 'nothing would end it');
});

test('turned off, on and off again, a recording on its way gets the full wait', async (c) => {
  const t = load();
  c.mock.timers.enable({ apis: ['setTimeout'] });
  Object.assign(t.sandbox, { setTimeout, clearTimeout });
  t.detect(ZOOM);
  await t.detectionOff();
  c.mock.timers.tick(9_000);
  await t.detectionOff();
  c.mock.timers.tick(9_999);
  assert.equal(t.sandbox.monitorStopped, undefined);
  c.mock.timers.tick(1);
  assert.equal(t.sandbox.monitorStopped, true);
});

test('a start that waits for the previous capture is refused if detection stops meanwhile', async () => {
  const t = load();
  t.detect(ZOOM);
  let closed;
  t.sandbox.pendingCaptureStop = { promise: new Promise((resolve) => { closed = resolve; }) };
  const started = t.start('auto_record');
  t.clock.now += 11_000;
  await t.detectionOff();
  t.sandbox.pendingCaptureStop = null;
  closed();
  assert.equal((await started).cancelled, true);
  assert.equal(t.sandbox.systemAudioRecordingActive, false);
});

test('a recording that comes only after detection has stopped is refused, however it stopped', async () => {
  const late = load();
  late.detect(ZOOM);
  late.clock.now += 11_000;
  await late.detectionOff();
  const ended = load();
  ended.detect(ZOOM);
  await ended.detectionOff();
  ended.clock.now += 11_000;
  ended.micStop(ZOOM);
  await new Promise((resolve) => setImmediate(resolve));
  for (const t of [late, ended]) {
    assert.equal(t.sandbox.monitorStopped, true);
    assert.equal(t.autoStarts.pendingId(), null, 'the next meeting is not held back');
    assert.equal((await t.start('auto_record')).cancelled, true);
  }
});

test('a detection being looked up when it is turned off comes to nothing', async () => {
  const t = load();
  t.detect(ZOOM);
  await t.start('auto_record');
  let answer;
  Object.assign(t.sandbox, {
    lastNotifiedAt: new Map(), MIC_NOTIFICATION_DEBOUNCE_MS: 0, humanizeAppName: (evt) => evt.app_id,
    configJsonPath: noop, loadAutoRecordMeetingsEnabled: () => false,
    showMeetingDetectedNotification: () => { t.sandbox.notified = true; },
  });
  vm.runInContext(fn('evaluateMicStart'), t.sandbox);
  t.sandbox.getCalendarEventForNow = () => new Promise((resolve) => { answer = resolve; });
  t.sandbox.systemAudioRecordingActive = false;
  const evaluated = t.sandbox.evaluateMicStart({ event: 'start', ...OTHER });
  await t.detectionOff();
  answer(null);
  await evaluated;
  assert.equal(t.sandbox.notified, undefined);
  t.sandbox.micMonitorEndsWithMeeting = false;
  t.sandbox.getCalendarEventForNow = async () => null;
  await t.sandbox.evaluateMicStart({ event: 'start', ...OTHER });
  assert.equal(t.sandbox.notified, true, 'unlike with detection on');
});

for (const back of [false, true]) {
  test(`a call that ended before its recording began ${back ? 'and came back does not end' : 'ends'} it`, async () => {
    const t = load();
    let closed;
    t.sandbox.pendingCaptureStop = { promise: new Promise((resolve) => { closed = resolve; }) };
    t.detect(ZOOM);
    const started = t.start('auto_record');
    t.micStop(ZOOM);
    if (back) await t.sandbox.handleMicEvent(JSON.stringify({ event: 'start', ...ZOOM }));
    t.sandbox.pendingCaptureStop = null;
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      t.sandbox.setTimeout = setTimeout;
      t.sandbox.clearTimeout = clearTimeout;
      closed();
      assert.equal((await started).success, true);
      mock.timers.tick(10 * 60_000);
      mock.timers.tick(10 * 60_000);
    } finally {
      mock.timers.reset();
    }
    assert.deepEqual([...t.sent], back ? [] : ['auto-paused', 'auto-summarise-requested']);
  });
}

test('a recording that fails or loses its window takes its meeting along', async () => {
  const page = {};
  for (const fail of [(t) => t.captureFails(), (t) => t.sandbox.abandonCaptureForRenderer(page)]) {
    const t = load();
    t.detect(ZOOM);
    await t.start('auto_record');
    t.sandbox.captureOwnerWebContents = page;
    fail(t);
    assert.equal(t.sandbox.autoStartedSession, null);
  }
  // A start that was refused leaves the running one alone.
  const t = load();
  t.detect(ZOOM);
  t.captureFails();
  assert.notEqual(t.sandbox.autoStartedSession, null);
});

// A running recording of a detected meeting, with the clock in the test's hands.
async function recordMeeting(c) {
  const t = load();
  t.detect(ZOOM);
  await t.start('auto_record');
  c.mock.timers.enable({ apis: ['setTimeout'] });
  t.sandbox.setTimeout = setTimeout;
  t.sandbox.clearTimeout = clearTimeout;
  return t;
}
// Twice: the pause schedules the stop.
const waitLong = (c) => [1, 2].forEach(() => c.mock.timers.tick(60_000));
const isPaused = (t) => t.sandbox.recordingRuntimeState.isPaused;

test('a recording resumed by hand after the meeting ended goes on', async (c) => {
  const t = await recordMeeting(c);
  t.micStop(ZOOM);
  c.mock.timers.tick(5_000);
  assert.equal(isPaused(t), true);
  assert.equal((await t.resume()).success, true);
  waitLong(c);
  assert.equal(isPaused(t), false);
  assert.deepEqual(t.sent, ['auto-paused', 'auto-resumed']);
});

test('also when it was paused by hand and is resumed just after the meeting ended', async (c) => {
  const t = await recordMeeting(c);
  t.sandbox.markRecordingPaused();
  t.micStop(ZOOM);
  c.mock.timers.tick(1_000);
  await t.resume();
  waitLong(c);
  assert.equal(isPaused(t), false);
  assert.deepEqual(t.sent, ['auto-resumed']);
});

test('a recording resumed from the tray just before the meeting ends still ends with it', async (c) => {
  const t = await recordMeeting(c);
  t.sandbox.markRecordingPaused();
  t.sandbox.resumeRecordingByHand();
  t.micStop(ZOOM);
  waitLong(c);
  assert.deepEqual(t.sent, ['auto-resumed', 'auto-paused', 'auto-summarise-requested']);
});

test('Resume on a recording that is not paused changes nothing', async (c) => {
  const t = await recordMeeting(c);
  t.micStop(ZOOM);
  c.mock.timers.tick(1_000);
  assert.equal((await t.resume()).success, true);
  waitLong(c);
  assert.deepEqual(t.sent, ['auto-paused', 'auto-summarise-requested']);
});

test('a meeting that comes back resumes its recording and still ends it later', async (c) => {
  const t = await recordMeeting(c);
  t.micStop(ZOOM);
  c.mock.timers.tick(5_000);
  await t.sandbox.resumeAutoStartedSession(ZOOM);
  assert.equal(isPaused(t), false);
  waitLong(c);
  assert.deepEqual(t.sent, ['auto-paused', 'auto-resumed']);
  t.micStop(ZOOM);
  waitLong(c);
  assert.deepEqual(t.sent.slice(2), ['auto-paused', 'auto-summarise-requested']);
});

test('a recording paused by hand stays paused when the call\'s microphone comes back', async (c) => {
  const t = await recordMeeting(c);
  assert.equal((await t.pause()).success, true);
  // A headset change: the app drops the microphone and opens it again.
  t.micStop(ZOOM);
  c.mock.timers.tick(5_000);
  await t.sandbox.resumeAutoStartedSession(ZOOM);
  assert.equal(isPaused(t), true);
  assert.equal(t.sent.includes('auto-resumed'), false);
  // The meeting goes on, so its recording is not ended either.
  waitLong(c);
  assert.equal(t.sent.includes('auto-summarise-requested'), false);
  // Resumed by hand, it follows the meeting again.
  assert.equal((await t.resume()).success, true);
  assert.equal(isPaused(t), false);
  t.sent.length = 0;
  t.micStop(ZOOM);
  c.mock.timers.tick(5_000);
  await t.sandbox.resumeAutoStartedSession(ZOOM);
  assert.equal(isPaused(t), false);
  assert.deepEqual(t.sent, ['auto-paused', 'auto-resumed']);
});
