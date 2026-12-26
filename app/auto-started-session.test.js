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
const start = text((s) => ts.isExpressionStatement(s) && ts.isCallExpression(s.expression)
  && s.expression.expression.getText(file) === 'ipcMain.handle'
  && s.expression.arguments[0].text === 'start-recording-ui');

const ZOOM = { app_id: 'us.zoom.xos', pid: 11 };
const OTHER = { app_id: 'com.example.dictation', pid: 22 };

function load() {
  let handler;
  const sent = [];
  let meetingId;
  const clock = { now: 1000 };
  const mainWindow = { isDestroyed: () => false, webContents: { send: (channel, data) => {
    sent.push(channel);
    if (channel === 'auto-record-requested') meetingId = data.meetingId;
  } } };
  const autoStarts = createAutoStarts();
  const noop = () => {};
  const sandbox = {
    mainWindow, autoStarts, Date: { now: () => clock.now }, setTimeout, clearTimeout, console,
    ipcMain: { handle: (_name, f) => { handler = f; } },
    storageGate: { tryEnter: () => noop },
    recordingRequestVersion: 0, pendingRecordingStarts: 0, pendingCaptureStop: null, recordingStartCount: 0,
    currentRecordingProcess: null, currentRecordingSessionName: null, systemAudioRecordingActive: false,
    autoStartedSession: null, detectedMeetingCount: 0, liveTranscriptState: {}, startedDraftStems: new Set(),
    recordingRuntimeState: { startedAtMs: 1 }, RECORDING_TRIGGERS: new Set(),
    safeSessionStem: String, userNotesFilePath: () => '', getOutputDir: () => '', fs: { existsSync: () => false },
    pendingRecordings: { settleDraft: noop }, resolveRecordingsDir: noop, summaryFileForAudio: noop, isRecordingInUse: noop,
    loadTranscriptionEngine: () => 'whisper', startRecordingRuntimeState: noop, applyRecordingBackgroundThrottling: noop,
    updateTrayIcon: noop, sendDebugLog: noop, exposeMainWindow: noop, trackEvent: noop,
    withTimeout: async () => null, getCalendarEventForNow: async () => null, calendarMeetingProvider: noop,
    resetRecordingRuntimeState: noop, classifyErrorReason: noop,
  };
  vm.runInNewContext([
    constant('MEETING_END_DEBOUNCE_MS'), constant('MEETING_END_AUTOSTOP_GRACE_MS'),
    fn('requestAutoRecord'), fn('handleMicStop'), fn('autoStopEndedMeeting'), fn('clearAutoStartedSession'),
    constant('MEETING_START_WAIT_MS'), fn('waitingMeeting'), fn('ownMeeting'), start,
  ].join('\n'), sandbox);
  return {
    sandbox, sent, autoStarts, clock,
    detect(evt, { focus = false } = {}) {
      if (!focus) assert.notEqual(autoStarts.begin({ appName: evt.app_id }), null);
      assert.equal(sandbox.requestAutoRecord(evt.app_id, evt, null, { focus }), true);
      sent.length = 0;
    },
    lastMeetingId: () => meetingId,
    start: (trigger, id = trigger === 'manual' ? undefined : meetingId) => handler({}, 'Call', trigger, undefined, id),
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
    assert.deepEqual(endsWith(t, ZOOM), ['auto-pause-requested', 'auto-summarise-requested']);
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
  assert.deepEqual(endsWith(t, ZOOM), ['auto-pause-requested', 'auto-summarise-requested']);
});

test('a refused start leaves the running recording its own meeting', async () => {
  const t = load();
  t.detect(ZOOM);
  await t.start('auto_record');
  assert.equal((await t.start('auto_record')).success, false);
  assert.deepEqual(endsWith(t, ZOOM), ['auto-pause-requested', 'auto-summarise-requested']);
});

test('a second meeting does not take over a start that is still on its way', async () => {
  const t = load();
  t.detect(ZOOM);
  assert.equal(t.sandbox.requestAutoRecord('FaceTime', OTHER, null, { focus: true }), false);
  await t.start('auto_record');
  assert.deepEqual(endsWith(t, OTHER), []);
  assert.deepEqual(endsWith(t, ZOOM), ['auto-pause-requested', 'auto-summarise-requested']);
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
    assert.deepEqual(endsWith(t, ZOOM), ['auto-pause-requested', 'auto-summarise-requested']);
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
