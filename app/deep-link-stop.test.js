'use strict';
// stenoai://record/stop while a start is not through yet (main.js). Runs
// main.js's own functions, extracted from the source.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { parseShortcutUrl } = require('./shortcut-url');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const fn = (name) => file.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === name).getText(file);
const start = file.statements.find((s) => ts.isExpressionStatement(s) && ts.isCallExpression(s.expression)
  && s.expression.expression.getText(file) === 'ipcMain.handle'
  && s.expression.arguments[0].text === 'start-recording-ui').getText(file);

const STOP = 'stenoai://record/stop';
const NOTE = '/a/output/x_summary.md';

function load({ closing = false } = {}) {
  let handler;
  const seen = { told: [], sent: [], validated: 0 };
  const t = { seen };
  const sandbox = {
    windowsMeetings: { failed() {}, starting() {}, bind() {}, hold() {} },
    windowsRecordingRequestActive: () => true,
    clearWindowsMeetingRecording() {},
    detected: null,
    autoStartedSession: null,
    recordingRequestVersion: 0, detectedMeetingCount: 0, stoppedMeetingCount: 0, pendingRecordingStarts: 0, launchedByShortcut: false,
    pendingCaptureStop: null, currentRecordingProcess: null, systemAudioRecordingActive: false,
    currentRecordingSessionName: null, linuxMicTracker: null,
    ipcMain: { handle: (_name, f) => { handler = f; } },
    storageGate: { tryEnter: () => () => {} },
    clearAutoStartedSession() {}, closeSilentCallNotice() {}, autoStarts: { startFailed() {}, startRefused() {}, pendingId() {} },
    parseShortcutUrl, sanitizeShortcutUrlForLogs: () => '', sendDebugLog() {},
    isBackendRecording: async () => false, ensureMainWindow: () => true,
    showShortcutNotification: async (text) => { seen.told.push(text); },
    // The renderer answers a delivered Stop with stop-recording-ui.
    enqueueShortcutAction: ({ type }) => {
      seen.sent.push(type);
      if (type === 'stop') void sandbox.stopRecordingUi({});
    },
    validateMeetingFilePath: () => {
      seen.validated += 1;
      return new Promise((resolve) => { t.validate = () => resolve({ realPath: NOTE }); });
    },
    resetRecordingRuntimeState() {}, updateTrayIcon() {}, trackEvent() {},
    classifyErrorReason: () => 'x', console: { error() {} },
  };
  if (closing) {
    sandbox.pendingCaptureStop = {
      promise: new Promise((resolve) => {
        t.close = () => { sandbox.pendingCaptureStop = null; resolve(); };
      }),
    };
  }
  vm.runInNewContext(['var waitingMeeting = () => detected;', fn('handleShortcutUrl'), fn('stopRecordingUi'), start].join('\n'), sandbox);
  t.sandbox = sandbox;
  t.start = () => handler({}, 'Call', 'manual', NOTE);
  t.open = (url) => sandbox.handleShortcutUrl(url);
  return t;
}

test('it cancels a start that waits for the previous recording to close', async () => {
  const t = load({ closing: true });
  const started = t.start();
  await t.open(STOP);
  assert.deepEqual(t.seen, { told: ['Stop recording requested'], sent: ['stop'], validated: 0 });
  t.close();
  assert.equal((await started).cancelled, true);
  assert.equal(t.seen.validated, 0);
  assert.equal(t.sandbox.pendingRecordingStarts, 0);
});

test('it cancels a start that is still checking the note to continue', async () => {
  const t = load();
  const started = t.start();
  await t.open(STOP);
  assert.deepEqual(t.seen, { told: ['Stop recording requested'], sent: ['stop'], validated: 1 });
  t.validate();
  assert.equal((await started).cancelled, true);
  assert.equal(t.seen.validated, 1);
  assert.equal(t.sandbox.pendingRecordingStarts, 0);
});

test('a start by deep link after that Stop is still passed on', async () => {
  const t = load({ closing: true });
  const started = t.start();
  await t.open(STOP);
  await t.open('stenoai://record/start');
  assert.deepEqual(t.seen.sent, ['stop', 'start']);
  t.close();
  assert.equal((await started).cancelled, true);
});

test('with nothing recording and no start under way it only says so', async () => {
  const t = load();
  await t.open(STOP);
  assert.deepEqual(t.seen, { told: ['Recording already stopped'], sent: [], validated: 0 });
});

test('it reaches an automatic start that is still on its way', async () => {
  const t = load();
  t.sandbox.detected = { id: 1 };
  await t.open(STOP);
  assert.deepEqual(t.seen, { told: ['Stop recording requested'], sent: ['stop'], validated: 0 });
});
