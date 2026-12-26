'use strict';
// A recording start that waits for a change of the storage location (main.js):
// what ends the wait without a recording, and what is left behind then. Runs
// main.js's own handlers, extracted from the source.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { createStorageGate, STORAGE_CHANGING_ERROR } = require('./storage-gate');
const { createWaitingStarts } = require('./waiting-starts');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const start = file.statements.find((s) => ts.isExpressionStatement(s) && ts.isCallExpression(s.expression)
  && s.expression.expression.getText(file) === 'ipcMain.handle'
  && s.expression.arguments[0].text === 'start-recording-ui');
const fn = (name) => file.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === name);

const MEETING = { pid: 7, app_id: 'us.zoom.xos' };

function load() {
  let handler;
  let timeUp;
  let finishChange;
  const seen = { startFailed: 0, begun: 0 };
  const gate = createStorageGate({ setTimer: (f) => { timeUp = f; }, clearTimer() {} });
  const sandbox = {
    storageGate: gate, STORAGE_CHANGING_ERROR, waitingStarts: createWaitingStarts(),
    ipcMain: { handle: (_name, f) => { handler = f; } },
    recordingRequestVersion: 0, pendingRecordingStarts: 0, recordingStartCount: 0,
    pendingCaptureStop: null, currentRecordingProcess: null, systemAudioRecordingActive: false,
    autoStartedSession: { ...MEETING, appName: 'Zoom' },
    autoStarts: { startFailed: () => { seen.startFailed += 1; }, isPending: () => false },
    // The first step after the wait: reaching it means the recording begins.
    validateMeetingFilePath: async () => { seen.begun += 1; throw new Error('far enough'); },
    resetRecordingRuntimeState() {}, updateTrayIcon() {}, trackEvent() {}, sendDebugLog() {},
    classifyErrorReason: () => 'x', console: { error() {} }, clearTimeout,
  };
  vm.runInNewContext(['handleMicStop', 'clearAutoStartedSession'].map((n) => fn(n).getText(file)).join('\n')
    + `\n${start.getText(file)}`, sandbox);
  const change = gate.change(() => new Promise((resolve) => { finishChange = resolve; }));
  return {
    sandbox, seen, gate,
    start: (trigger = 'auto_record') => handler({}, 'Call', trigger, '/a/output/x_summary.md'),
    finish: async () => { finishChange(); await change; },
    timeUp: () => timeUp(),
  };
}

test('a start waits for the change and then goes on', async () => {
  const t = load();
  const started = t.start();
  assert.equal(t.sandbox.pendingRecordingStarts, 1);
  assert.equal(t.seen.begun, 0);
  await t.finish();
  await started;
  assert.equal(t.seen.begun, 1);
  assert.equal(t.sandbox.pendingRecordingStarts, 0);
  assert.equal(t.gate.busy(), false);
});

test('a detected meeting that ends during the wait is not recorded', async () => {
  const t = load();
  const started = t.start();
  t.sandbox.handleMicStop(MEETING);
  await t.finish();
  assert.equal((await started).cancelled, true);
  assert.deepEqual(t.seen, { startFailed: 1, begun: 0 });
  assert.equal(t.sandbox.autoStartedSession, null);
  assert.equal(t.gate.busy(), false);
});

test('another app that lets go of the microphone does not cancel the start', async () => {
  const t = load();
  const started = t.start();
  t.sandbox.handleMicStop({ pid: 8, app_id: 'com.apple.VoiceMemos' });
  assert.ok(t.sandbox.autoStartedSession);
  await t.finish();
  await started;
  assert.equal(t.seen.begun, 1);
});

test('a start refused because the change hangs leaves nothing that blocks the next detection', async () => {
  const t = load();
  const started = t.start();
  t.timeUp();
  const res = await started;
  assert.equal(res.success, false);
  assert.equal(res.error, STORAGE_CHANGING_ERROR);
  assert.deepEqual(t.seen, { startFailed: 1, begun: 0 });
  assert.equal(t.sandbox.autoStartedSession, null);
  await t.finish();
});

test('the end of a detected meeting leaves a start by hand alone', async () => {
  const t = load();
  const started = t.start('manual');
  t.sandbox.handleMicStop(MEETING);
  await t.finish();
  await started;
  assert.equal(t.seen.begun, 1);
});

test('a cancelled start leaves the meeting detected after it alone', async () => {
  const t = load();
  t.sandbox.autoStartedSession = null;
  const byHand = t.start('manual');
  t.sandbox.recordingRequestVersion += 1; // Stop
  t.sandbox.autoStartedSession = { ...MEETING, appName: 'Zoom' };
  const detected = t.start();
  await t.finish();
  assert.equal((await byHand).cancelled, true);
  await detected;
  assert.deepEqual(t.seen, { startFailed: 1, begun: 1 }, 'the failure is the one this test ends the start with');
  assert.ok(t.sandbox.autoStartedSession);
});

test('a meeting that ends while the previous recording still closes is not recorded', async () => {
  const t = load();
  await t.finish();
  let closed;
  t.sandbox.pendingCaptureStop = { promise: new Promise((resolve) => { closed = resolve; }) };
  const started = t.start();
  t.sandbox.handleMicStop(MEETING);
  t.sandbox.pendingCaptureStop = null;
  closed();
  assert.equal((await started).cancelled, true);
  assert.deepEqual(t.seen, { startFailed: 1, begun: 0 });
});

test('a meeting detected while the start of an ended one still waits is recorded instead of it', async () => {
  const t = load();
  const first = t.start();
  t.sandbox.handleMicStop(MEETING);
  // Answered before the change is through, so the renderer is free for the next.
  assert.equal((await first).cancelled, true);
  assert.equal(t.sandbox.pendingRecordingStarts, 0);
  const next = { pid: 9, app_id: 'com.microsoft.teams2', appName: 'Teams' };
  t.sandbox.autoStartedSession = next;
  const second = t.start();
  await t.finish();
  await second;
  assert.equal(t.seen.begun, 1, 'only the second one');
  assert.equal(t.sandbox.autoStartedSession, next);
  assert.equal(t.gate.busy(), false, 'the first one let go of the storage location');
});

test('an ended meeting stays cancelled when the next one is detected before its start goes on', async () => {
  const t = load();
  const first = t.start();
  t.sandbox.handleMicStop(MEETING);
  t.sandbox.autoStartedSession = { pid: 9, app_id: 'com.microsoft.teams2' };
  await t.finish();
  assert.equal((await first).cancelled, true);
  assert.equal(t.seen.begun, 0);
});

test('a detected meeting that ended before its start arrived is not recorded', async () => {
  const t = load();
  t.sandbox.autoStartedSession = null;
  await t.finish();
  assert.equal((await t.start()).cancelled, true);
  assert.equal(t.seen.begun, 0);
});

test('a Stop by URL sees a recording that began while the backend was asked', async () => {
  let answer;
  const stops = [];
  const sandbox = {
    systemAudioRecordingActive: false, pendingRecordingStarts: 0, launchedByShortcut: false,
    isBackendRecording: () => new Promise((resolve) => { answer = resolve; }),
    parseShortcutUrl: () => ({ type: 'stop' }), ensureMainWindow: () => true,
    enqueueShortcutAction: (action) => stops.push(action.type),
    sanitizeShortcutUrlForLogs: () => '', showShortcutNotification: async () => {}, sendDebugLog() {},
  };
  vm.runInNewContext(fn('handleShortcutUrl').getText(file), sandbox);
  const handled = sandbox.handleShortcutUrl('stenoai://record/stop');
  await new Promise((resolve) => setImmediate(resolve));
  sandbox.systemAudioRecordingActive = true;
  answer(false);
  await handled;
  assert.deepEqual(stops, ['stop']);
});
