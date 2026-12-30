'use strict';
// A recording asked for while the storage location changes is refused at once
// (main.js). Runs main.js's own handler, extracted from the source.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { createStorageGate, STORAGE_CHANGING_ERROR } = require('./storage-gate');
const { registerFoldersIpc } = require('./folders-ipc');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const call = (name, matches = () => true) => file.statements.find((s) => ts.isExpressionStatement(s)
  && ts.isCallExpression(s.expression) && s.expression.expression.getText(file) === name
  && matches(s.expression.arguments[0]));
const start = call('ipcMain.handle', (channel) => channel.text === 'start-recording-ui');

function load() {
  let handler;
  let finishChange;
  const seen = { refused: 0, sessionCleared: 0, begun: 0, busyThen: null, notified: [] };
  const gate = createStorageGate();
  const mainWindow = { webContents: {} };
  const sandbox = {
    windowsMeetings: { failed() {}, starting() {}, bind() {} },
    windowsRecordingRequestActive: () => true,
    storageGate: gate, STORAGE_CHANGING_ERROR, mainWindow,
    ipcMain: { handle: (_name, f) => { handler = f; } },
    recordingRequestVersion: 0, stoppedMeetingCount: 0, pendingRecordingStarts: 0, pendingCaptureStop: null,
    currentRecordingProcess: null, systemAudioRecordingActive: false,
    isQuitting: false, backendJobs: { quitting: false },
    autoStarts: {
      pendingId: () => 7, startFailed() {}, startRefused: (id) => { if (id === 7) seen.refused += 1; },
    },
    autoStartedSession: { id: 3, recording: false },
    clearAutoStartedSession: () => { seen.sessionCleared += 1; },
    STORAGE_CHANGING_NOTICE: ['body', 'title'],
    showRecordingFailedNotification: (...text) => seen.notified.push(text),
    // The first step after the check: reaching it means the recording begins.
    validateMeetingFilePath: async () => {
      seen.begun += 1;
      seen.busyThen = gate.busy();
      throw new Error('far enough');
    },
    resetRecordingRuntimeState() {}, updateTrayIcon() {}, trackEvent() {}, sendDebugLog() {},
    classifyErrorReason: () => 'x', console: { error() {} },
  };
  vm.runInNewContext(start.getText(file), sandbox);
  const change = gate.change(() => new Promise((resolve) => { finishChange = resolve; }));
  return {
    sandbox, seen, gate,
    start: (trigger, sender = mainWindow.webContents) =>
      handler({ sender }, 'Call', trigger, '/a/output/x_summary.md',
        // As the main window passes it on; the calendar toast has none.
        sender === mainWindow.webContents && ['auto_record', 'notification_click'].includes(trigger) ? 3 : undefined),
    finish: async () => { finishChange(); await change; },
  };
}

const REFUSED = { success: false, error: STORAGE_CHANGING_ERROR };
const answer = async (started) => ({ ...(await started) });

for (const [trigger, refused, sessionCleared] of [
  ['manual', 0, 0], ['hotkey', 0, 0], ['tray', 0, 0], ['url_scheme', 0, 0],
  ['auto_record', 1, 1], ['notification_click', 0, 1],
]) {
  test(`${trigger}: refused during the change, and nothing is left behind`, async () => {
    const t = load();
    assert.deepEqual(await answer(t.start(trigger)), REFUSED);
    assert.equal(t.sandbox.pendingRecordingStarts, 0);
    assert.equal(t.gate.busy(), false);
    await t.finish();
    assert.deepEqual(t.seen, { refused, sessionCleared, begun: 0, busyThen: null, notified: [] });
  });
}

test('the calendar toast does not wait for the answer, so main says it, and a detected meeting stays', async () => {
  const t = load();
  assert.deepEqual(await answer(t.start('notification_click', {})), REFUSED);
  assert.deepEqual(t.seen.notified, [['body', 'title']]);
  assert.equal(t.seen.sessionCleared, 0);
  await t.finish();
});

test('a start holds the next change off until it is through', async () => {
  const t = load();
  await t.finish();
  await t.start('manual');
  assert.equal(t.seen.begun, 1);
  assert.equal(t.seen.busyThen, true);
  assert.equal(t.gate.busy(), false);
});

test('a change asked for while a start is under way is refused, and works after it', async () => {
  const t = load();
  await t.finish();
  const handlers = {};
  const saved = [];
  let goOn;
  Object.assign(t.sandbox, {
    registerFoldersIpc, ipcMain: { handle: (name, f) => { handlers[name] = f; } },
    runPythonScript: async (_script, args) => { saved.push(args[1]); return '{"success": true}'; },
    dialog: {}, getUserDataDir: () => '/a', configJsonPath: () => '/a/config.json',
    readConfigFileAtLaunch: () => ({}), _cachedCustomStoragePath: null,
    // Nothing else that would refuse the change.
    workQuitWouldStop: () => false, sysAudioHandoff: null, pendingDeletes: new Map(),
    validateMeetingFilePath: () => new Promise((_resolve, reject) => { goOn = reject; }),
  });
  // main.js's own wiring of the change.
  vm.runInNewContext(call('registerFoldersIpc').getText(file), t.sandbox);
  const started = t.start('manual');
  assert.equal((await handlers['set-storage-path']({}, '/b')).in_use, true);
  assert.deepEqual(saved, []);
  goOn(new Error('far enough'));
  await started;
  assert.equal((await handlers['set-storage-path']({}, '/b')).success, true);
  assert.deepEqual(saved, ['/b']);
});

test('a start during a running recording is refused as before, and its meeting stays', async () => {
  const t = load();
  t.sandbox.systemAudioRecordingActive = true;
  t.sandbox.autoStartedSession.recording = true;
  assert.equal((await t.start('notification_click')).error, 'Recording already in progress');
  assert.equal(t.seen.sessionCleared, 0);
  await t.finish();
});
