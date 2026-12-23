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
const variable = (name) => find(file, (node) =>
  ts.isVariableStatement(node) &&
  node.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === name));
const flag = variable('quitFlowRunning');
const openDialog = variable('answerQuitDialog');
const beforeQuit = find(file, (node) =>
  ts.isCallExpression(node) && node.expression.getText(file) === 'app.on' &&
  node.arguments[0].text === 'before-quit' && node.getText(file).includes('quitConfirmation('));
assert.ok(showCustomQuitDialog, 'showCustomQuitDialog must exist');
assert.ok(flag, 'quitFlowRunning must exist');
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
    mainWindow: {
      isDestroyed: () => false,
      webContents: {
        send: (channel, payload) => sent.push([channel, payload]),
        executeJavaScript: (code) => { stops.push(code); return stopRecording(sandbox); },
      },
    },
    exposeMainWindow() {},
    ipcMain: new EventEmitter(),
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: (id) => { timers[id - 1] = null; },
  };
  vm.runInNewContext(`${openDialog?.getText(file) ?? ''}\n${flag.getText(file)}\n${showCustomQuitDialog.getText(file)}\n${beforeQuit.getText(file)};`, sandbox);
  const quit = () => {
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    app.emit('before-quit', event);
    return event.prevented;
  };
  const answer = (confirmed) => sandbox.ipcMain.emit('quit-dialog-response', {}, { confirmed });
  const expire = () => timers.splice(0).forEach((fn) => fn && fn());
  const channels = () => sent.map(([channel]) => channel);
  return { sandbox, quit, answer, expire, channels, quits, stops };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('when main stops waiting it hides the dialog and does not quit', async () => {
  const t = load({ recording: true });
  assert.equal(t.quit(), true);
  t.expire();
  await settle();
  assert.deepEqual(t.channels(), ['show-quit-dialog', 'hide-quit-dialog']);
  assert.deepEqual(t.quits, []);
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

test('a quit with nothing running goes through without asking', () => {
  const t = load();
  assert.equal(t.quit(), false);
  assert.equal(t.sandbox.isQuitting, true);
  assert.deepEqual(t.channels(), []);
});
