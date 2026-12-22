'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const ts = require('typescript');
const { quitConfirmation } = require('./quit-confirmation');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

function find(node, match) {
  if (match(node)) return node;
  return ts.forEachChild(node, (child) => find(child, match));
}

const showCustomQuitDialog = find(file, (node) =>
  ts.isFunctionDeclaration(node) && node.name?.text === 'showCustomQuitDialog');
// The quit flow's own state: quitFlowRunning and the dialog's answerQuitDialog.
const declares = (name) => find(file, (node) =>
  ts.isVariableStatement(node) &&
  node.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === name));
const flag = declares('quitFlowRunning');
const answerSlot = declares('answerQuitDialog');
const beforeQuit = find(file, (node) =>
  ts.isCallExpression(node) && node.expression.getText(file) === 'app.on' &&
  node.arguments[0].text === 'before-quit' && node.getText(file).includes('quitConfirmation('));
assert.ok(showCustomQuitDialog, 'showCustomQuitDialog must exist');
assert.ok(flag, 'quitFlowRunning must exist');
assert.ok(answerSlot, 'answerQuitDialog must exist');
assert.ok(beforeQuit, 'the confirming before-quit handler must exist');

function load({ recording = false, jobs = 0, stopRecording = async () => {} } = {}) {
  const sent = [];
  const timers = [];
  const quits = [];
  const stops = [];
  const app = new EventEmitter();
  app.quit = () => quits.push(sandbox.isQuitting);
  const sandbox = {
    app,
    isQuitting: false,
    systemAudioRecordingActive: recording,
    isProcessing: jobs > 0,
    processingQueue: [],
    activeReprocessJobs: new Map(),
    backendJobs: new Map(),
    quitConfirmation,
    updateTrayIcon() {},
    sendDebugLog() {},
    pendingCaptureStop: null,
    QUIT_RECORDING_STOP_TIMEOUT_MS: 10_000,
    stopRecordingUi: (sender) => { stops.push(sender); return stopRecording(sandbox); },
    mainWindow: {
      isDestroyed: () => false,
      webContents: {
        send: (channel, payload) => sent.push([channel, payload]),
      },
    },
    exposeMainWindow() {},
    ipcMain: new EventEmitter(),
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: (id) => { timers[id - 1] = null; },
  };
  const globals = Object.keys(sandbox);
  vm.runInNewContext(`${flag.getText(file)}\n${answerSlot.getText(file)}\n${showCustomQuitDialog.getText(file)}\n${beforeQuit.getText(file)};`, sandbox);
  const quit = () => {
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    app.emit('before-quit', event);
    return event.prevented;
  };
  const answer = (confirmed) => sandbox.ipcMain.emit('quit-dialog-response', {}, { confirmed });
  const expire = () => timers.splice(0).forEach((fn) => fn && fn());
  const channels = () => sent.map(([channel]) => channel);
  // State the extracted code assigns must be declared in what it extracts,
  // not land on the sandbox as an accidental global.
  const leaked = () => Object.keys(sandbox)
    .filter((key) => !globals.includes(key) && key !== 'showCustomQuitDialog');
  return { sandbox, quit, answer, expire, channels, quits, stops, leaked };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('when main stops waiting it hides the dialog and does not quit', async () => {
  const t = load({ recording: true });
  assert.equal(t.quit(), true);
  t.expire();
  await settle();
  assert.deepEqual(t.channels(), ['show-quit-dialog', 'hide-quit-dialog']);
  assert.deepEqual(t.quits, []);

  assert.equal(t.quit(), true);
  assert.deepEqual(t.channels(), ['show-quit-dialog', 'hide-quit-dialog', 'show-quit-dialog'],
    'the quit flow ended: a later quit asks again');
});

test('a second quit while the confirmation is open asks nothing more', async () => {
  const t = load({ jobs: 1 });
  assert.equal(t.quit(), true);
  assert.equal(t.quit(), true);
  assert.deepEqual(t.channels(), ['show-quit-dialog']);
  await settle();
  assert.deepEqual(t.quits, [], 'and quits nothing');

  t.answer(false);
  await settle();
  t.expire();
  assert.deepEqual(t.channels(), ['show-quit-dialog'], 'the answered dialog is not hidden later');

  assert.equal(t.quit(), true);
  assert.deepEqual(t.channels(), ['show-quit-dialog', 'show-quit-dialog'], 'a quit after the answer asks again');
  t.answer(true);
  await settle();
  assert.deepEqual(t.quits, [true]);
});

test('a quit while the recording is being finalised neither asks again nor cuts it short', async () => {
  let finalised;
  const t = load({
    recording: true,
    stopRecording: (sandbox) => {
      sandbox.systemAudioRecordingActive = false;
      return new Promise((resolve) => { finalised = resolve; });
    },
  });
  t.quit();
  t.answer(true);
  await settle();
  assert.equal(t.stops.length, 1);

  assert.equal(t.quit(), true, 'the quit waits for the recording');
  t.sandbox.systemAudioRecordingActive = true;
  assert.equal(t.quit(), true);
  assert.deepEqual(t.channels(), ['show-quit-dialog']);
  assert.deepEqual(t.quits, []);

  finalised();
  await settle();
  assert.equal(t.stops.length, 1);
  assert.deepEqual(t.quits, [true]);
  assert.equal(t.quit(), false, 'the final quit goes through');
});

for (const [name, options] of [['processing', { jobs: 1 }], ['recording', { recording: true }]]) {
  for (const gone of ['null', 'destroyed']) {
    test(`closing the window under the ${name} dialog quits (window ${gone})`, async () => {
      const t = load(options);
      t.quit();
      if (gone === 'null') t.sandbox.mainWindow = null;
      else t.sandbox.mainWindow.isDestroyed = () => true;
      assert.equal(t.quit(), true, 'the waiting quit carries on, not this one');
      await settle();
      assert.deepEqual(t.quits, [true]);
      assert.equal(t.stops.length, name === 'recording' ? 1 : 0, 'a recording is stopped first');
      assert.equal(t.quit(), false, 'the final quit goes through');
      assert.deepEqual(t.channels(), ['show-quit-dialog']);
      assert.equal(t.sandbox.ipcMain.listenerCount('quit-dialog-response'), 0);
    });
  }
}

test('closing the window while the recording is being finalised still waits for it', async () => {
  let finalised;
  const t = load({
    recording: true,
    stopRecording: () => new Promise((resolve) => { finalised = resolve; }),
  });
  t.quit();
  t.answer(true);
  await settle();
  t.sandbox.mainWindow = null;
  assert.equal(t.quit(), true);
  await settle();
  assert.deepEqual(t.quits, []);

  finalised();
  await settle();
  assert.deepEqual(t.quits, [true]);
});

test('a recording started while the processing dialog is open is stopped before the quit', async () => {
  const t = load({ jobs: 1 });
  t.quit();
  // Started from the hotkey or the tray while the question was on screen.
  t.sandbox.systemAudioRecordingActive = true;
  t.answer(true);
  await settle();
  assert.equal(t.stops.length, 1, 'stopped the way Stop & quit stops it');
  assert.deepEqual(t.quits, [true]);
});

test('a recording started and stopped while the processing dialog is open is handed over before the quit', async () => {
  const t = load({ jobs: 1 });
  t.quit();
  // Started and stopped again while the question was on screen: no longer
  // recording, but its Stop is still handing it over.
  let handedOver;
  t.sandbox.pendingCaptureStop = { promise: new Promise((resolve) => { handedOver = resolve; }) };
  t.answer(true);
  await settle();
  assert.equal(t.stops.length, 0, 'nothing left to stop');
  assert.deepEqual(t.quits, [], 'the quit waits for the handover');

  handedOver();
  await settle();
  assert.deepEqual(t.quits, [true]);
});

test('a renderer that never finishes the Stop does not keep the app from quitting', async () => {
  const t = load({ recording: true, stopRecording: () => new Promise(() => {}) });
  t.quit();
  t.answer(true);
  await settle();
  assert.deepEqual(t.quits, []);
  t.expire();
  await settle();
  assert.deepEqual(t.quits, [true]);
});

test('a handover that never finishes does not keep the app from quitting', async () => {
  const t = load({ jobs: 1 });
  // Stop pressed just before the quit: still handing the recording over.
  t.sandbox.pendingCaptureStop = { promise: new Promise(() => {}) };
  t.quit();
  await settle();
  assert.deepEqual(t.channels(), [], 'no question while it hands over');
  t.expire();
  await settle();
  assert.deepEqual(t.channels(), ['show-quit-dialog'], 'then it asks about the queued work');
  t.answer(true);
  await settle();
  assert.deepEqual(t.quits, [true], 'without waiting for the same handover again');
});

test('a handover started while the processing dialog is open and never finishing does not keep the app', async () => {
  const t = load({ jobs: 1 });
  t.quit();
  t.sandbox.pendingCaptureStop = { promise: new Promise(() => {}) };
  t.answer(true);
  await settle();
  assert.deepEqual(t.quits, [], 'it waits for the handover');
  t.expire();
  await settle();
  assert.deepEqual(t.quits, [true]);
});

test('a quit with nothing running goes through without asking', () => {
  const t = load();
  assert.equal(t.quit(), false);
  assert.equal(t.sandbox.isQuitting, true);
  assert.deepEqual(t.channels(), []);
});

test('the extracted quit flow declares all the state it uses', async () => {
  const t = load({ jobs: 1 });
  t.quit();
  t.answer(true);
  await settle();
  assert.deepEqual(t.leaked(), []);
});
