'use strict';
// Quit vs the processing queue (follow-up to child-tracker.js). Once will-quit
// has stopped the backend jobs, the queue must not start the next recording
// (the stopped job's failure path schedules it), and a crash exit that skips
// will-quit must still stop them. Exercises the real main.js code.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const ts = require('typescript');
const { createQuitHold } = require('./quit-hold');
const { quitConfirmation, coversWork } = require('./quit-confirmation');
const { registerQuitDialog } = require('./quit-dialog-ipc');
const { createWindowBuilds } = require('./window-builds');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

const processNext = file.statements.find((statement) =>
  ts.isFunctionDeclaration(statement) && statement.name?.text === 'processNextInQueue');
assert.ok(processNext, 'processNextInQueue must exist');

// before-quit and the confirmQuit it runs, with what confirmQuit asks about.
const quitFlow = (find) => [
  file.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === 'workQuitWouldStop'),
  file.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === 'confirmQuit'),
  find(file, (node) => ts.isCallExpression(node) && node.expression.getText(file) === 'app.on' &&
    node.arguments[0].text === 'before-quit' && node.getText(file).includes('confirmQuit(')),
];

function runQueue({ closed }) {
  const job = { audioFile: '/synthetic/recordings/rec.webm', sessionName: 'Synthetic' };
  const spawned = [];
  const sandbox = {
    isProcessing: false,
    processingQueue: [job],
    currentProcessingJob: null,
    currentProcessingStartedAtMs: 0,
    backendJobs: { closed, track: (proc) => proc },
    spawn: (...args) => { spawned.push(args); throw new Error('stop here'); },
    console: { log() {}, error() {}, warn() {} },
  };
  vm.runInNewContext(`${processNext.getText(file)}\nresult = processNextInQueue();`, sandbox);
  return { sandbox, job, spawned };
}

test('after quit stopped the backend jobs, the queue starts nothing and keeps the job', async () => {
  const { sandbox, job, spawned } = runQueue({ closed: true });
  await sandbox.result;
  assert.equal(sandbox.isProcessing, false);
  assert.deepEqual(sandbox.processingQueue, [job], 'the recording stays queued, untouched');
  assert.equal(sandbox.currentProcessingJob, null);
  assert.equal(spawned.length, 0);
});

test('control: while the app runs, the queue takes the job', async () => {
  const { sandbox } = runQueue({ closed: false });
  // The rest of the pipeline is not stubbed; only how far it got matters.
  await sandbox.result.catch(() => {});
  assert.equal(sandbox.processingQueue.length, 0, 'the job was taken off the queue');
  assert.equal(sandbox.currentProcessingJob?.sessionName, 'Synthetic');
});

// Stop & quit: before-quit stops the recording, whose hand-over queues it.
// will-quit (backendJobs.closed) comes only later.
async function quitWhileRecording(confirmed) {
  const find = (node, match) => (match(node) ? node : ts.forEachChild(node, (c) => find(c, match)));
  const declaration = (name) => find(file, (node) => ts.isVariableStatement(node) &&
    node.declarationList.declarations.some((d) => d.name.getText(file) === name));
  const parts = [
    declaration('quitFlowRunning'),
    processNext,
    ...quitFlow(find),
  ];
  const app = new EventEmitter();
  app.quit = () => {};
  const ipcMain = new EventEmitter();
  const sent = [];
  const mainWindow = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    webContents: Object.assign(new EventEmitter(), {
      isCrashed: () => false,
      send: (channel, payload) => sent.push([channel, payload]),
    }),
  });
  const sandbox = {
    app, quitConfirmation, coversWork, windowBuilds: createWindowBuilds(), meetingTransfer: { holdQuit: () => false }, quitAgain() {},
    quitDialog: registerQuitDialog({ ipcMain, getMainWindow: () => mainWindow, exposeMainWindow() {} }),
    isQuitting: false, installingUpdate: false, quitHold: createQuitHold({ quit() {} }),
    systemAudioRecordingActive: true, pendingCaptureStop: null,
    isProcessing: false, processingQueue: [], currentProcessingJob: null, currentProcessingStartedAtMs: 0,
    activeReprocessJobs: new Map(), backendJobs: new Map(),
    QUIT_RECORDING_STOP_TIMEOUT_MS: 10_000, setTimeout: () => 0, clearTimeout() {},
    mainWindow, updateTrayIcon() {}, sendDebugLog() {},
    console: { log() {}, error() {}, warn() {} },
    spawn: () => { throw new Error('stop here'); },
    stopRecordingUi: async () => {
      sandbox.processingQueue.push({ audioFile: '/synthetic/rec.webm', sessionName: 'Synthetic' });
      await sandbox.processNextInQueue().catch(() => {});
    },
  };
  vm.runInNewContext(parts.map((node) => node.getText(file)).join(';\n'), sandbox);
  app.emit('before-quit', { preventDefault() {} });
  await new Promise((resolve) => setImmediate(resolve));
  const { id } = sent.findLast(([channel]) => channel === 'show-quit-dialog')[1];
  ipcMain.emit('quit-dialog-response', {}, { id, confirmed });
  await new Promise((resolve) => setImmediate(resolve));
  // After Cancel the recording goes on and is stopped as usual.
  if (!confirmed) await sandbox.stopRecordingUi();
  return sandbox;
}

test('after Stop & quit, the stopped recording is queued but no run of it starts', async () => {
  const sandbox = await quitWhileRecording(true);
  assert.equal(sandbox.processingQueue.length, 1);
  assert.equal(sandbox.currentProcessingJob, null);
});

test('control: after Cancel, a later Stop still processes the recording', async () => {
  const sandbox = await quitWhileRecording(false);
  assert.equal(sandbox.processingQueue.length, 0);
});

test('a crash exit (process.exit, no will-quit) still stops the backend jobs', () => {
  const exitHook = file.statements.find((statement) => {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return false;
    const call = statement.expression;
    return ts.isPropertyAccessExpression(call.expression)
      && call.expression.expression.getText(file) === 'process'
      && call.expression.name.text === 'on'
      && ts.isStringLiteral(call.arguments[0]) && call.arguments[0].text === 'exit';
  });
  assert.ok(exitHook, "main.js registers a process 'exit' handler");
  const handlers = [];
  const stopped = [];
  vm.runInNewContext(exitHook.getText(file), {
    process: { on: (_name, fn) => handlers.push(fn) },
    backendJobs: { stopAll: (kill) => stopped.push(kill) },
    killProcessTreeNow: 'the-tree-kill',
  });
  assert.equal(handlers.length, 1);
  handlers[0](1);
  assert.deepEqual(stopped, ['the-tree-kill'], 'stops them synchronously, with the tree kill');
});

// A Stop started (hotkey, tray, auto-stop) while the question is open, still
// handing over when Stop & quit is confirmed: the loop waits for it, and its
// hand-over must not start a run either. Cancelling a later question lifts
// the lock again, and the queued recording runs.
async function stopDuringQuestion({ secondQuestion }) {
  const find = (node, match) => (match(node) ? node : ts.forEachChild(node, (c) => find(c, match)));
  const parts = [
    find(file, (node) => ts.isVariableStatement(node) &&
      node.declarationList.declarations.some((d) => d.name.getText(file) === 'quitFlowRunning')),
    processNext,
    ...quitFlow(find),
  ];
  const app = new EventEmitter();
  const quits = [];
  app.quit = () => quits.push(true);
  // A listener that fails is caught here, as Electron does not wait for it.
  app.failures = [];
  app.on = (name, listener) => EventEmitter.prototype.on.call(app, name, (...args) =>
    Promise.resolve(listener(...args)).catch((err) => app.failures.push(err)));
  const ipcMain = new EventEmitter();
  const sent = [];
  const mainWindow = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    webContents: Object.assign(new EventEmitter(), {
      isCrashed: () => false,
      send: (channel, payload) => sent.push([channel, payload]),
    }),
  });
  const spawned = [];
  const sandbox = {
    app, quitConfirmation, coversWork, windowBuilds: createWindowBuilds(), meetingTransfer: { holdQuit: () => false }, quitAgain() {},
    quitDialog: registerQuitDialog({ ipcMain, getMainWindow: () => mainWindow, exposeMainWindow() {} }),
    isQuitting: false, installingUpdate: false, quitHold: createQuitHold({ quit() {} }),
    systemAudioRecordingActive: true, pendingCaptureStop: null,
    isProcessing: false, processingQueue: [], currentProcessingJob: null, currentProcessingStartedAtMs: 0,
    activeReprocessJobs: new Map(), backendJobs: new Map(),
    QUIT_RECORDING_STOP_TIMEOUT_MS: 10_000, setTimeout: () => 0, clearTimeout() {},
    mainWindow, updateTrayIcon() {}, sendDebugLog() {},
    console: { log() {}, error() {}, warn() {} },
    spawn: (...args) => { spawned.push(args); throw new Error('stop here'); },
    stopRecordingUi: async () => {},
  };
  vm.runInNewContext(parts.map((node) => node.getText(file)).join(';\n'), sandbox);
  // The rest of the pipeline is not stubbed; only whether a run began matters.
  const processNextInQueue = sandbox.processNextInQueue;
  sandbox.processNextInQueue = () => processNextInQueue().catch(() => {});
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const answer = (confirmed) => {
    const { id } = sent.findLast(([channel]) => channel === 'show-quit-dialog')[1];
    ipcMain.emit('quit-dialog-response', {}, { id, confirmed });
  };
  app.emit('before-quit', { preventDefault() {} });
  await tick();
  // The Stop begins while the question is open.
  let handedOver;
  sandbox.systemAudioRecordingActive = false;
  sandbox.pendingCaptureStop = { promise: new Promise((resolve) => { handedOver = resolve; }) };
  answer(true);
  await tick();
  // Its hand-over queues the recording while the quit flow waits for it.
  sandbox.processingQueue.push({ audioFile: '/synthetic/rec.webm', sessionName: 'Synthetic' });
  await sandbox.processNextInQueue();
  if (secondQuestion) sandbox.activeReprocessJobs.set('/synthetic/note.json', {});
  if (secondQuestion === 'fails') {
    sandbox.quitDialog = { ask: async () => { throw new Error('dialog gone'); } };
  }
  sandbox.pendingCaptureStop = null;
  handedOver();
  await tick();
  if (secondQuestion === true) answer(false);
  await tick();
  if (secondQuestion !== 'fails') assert.deepEqual(app.failures, [], 'the quit flow did not fail');
  return { sandbox, spawned, quits };
}

test('a Stop still handing over when Stop & quit is confirmed queues its recording but starts no run', async () => {
  const { sandbox, spawned, quits } = await stopDuringQuestion({ secondQuestion: false });
  assert.equal(sandbox.processingQueue.length, 1, 'the recording stays queued');
  assert.equal(sandbox.currentProcessingJob, null);
  assert.equal(spawned.length, 0);
  assert.equal(quits.length, 1);
});

test('cancelling a later question lifts the lock: the queued recording runs', async () => {
  const { sandbox, quits } = await stopDuringQuestion({ secondQuestion: true });
  assert.equal(quits.length, 0, 'the app keeps running');
  assert.equal(sandbox.backendJobs.quitting, false);
  assert.equal(sandbox.processingQueue.length, 0, 'the job was taken off the queue');
  assert.equal(sandbox.currentProcessingJob?.sessionName, 'Synthetic');
});

test('a quit flow that fails after Stop & quit gives the queue back', async () => {
  const { sandbox, quits } = await stopDuringQuestion({ secondQuestion: 'fails' });
  assert.equal(quits.length, 0, 'the app keeps running');
  assert.deepEqual(sandbox.app.failures.map((err) => err.message), ['dialog gone']);
  assert.equal(sandbox.backendJobs.quitting, false);
  assert.equal(sandbox.currentProcessingJob?.sessionName, 'Synthetic');
});
