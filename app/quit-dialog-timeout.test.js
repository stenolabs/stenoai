'use strict';
const { test, mock, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const ts = require('typescript');
const { quitConfirmation, coversWork } = require('./quit-confirmation');
const { registerQuitDialog } = require('./quit-dialog-ipc');
const { createWindowBuilds } = require('./window-builds');
const { createQuitHold } = require('./quit-hold');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

function find(node, match) {
  if (match(node)) return node;
  return ts.forEachChild(node, (child) => find(child, match));
}

// The quit flow's own state.
const flag = find(file, (node) =>
  ts.isVariableStatement(node) &&
  node.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === 'quitFlowRunning'));
const functionNamed = (name) => find(file, (node) =>
  ts.isFunctionDeclaration(node) && node.name?.text === name);
const handlerOf = (emitter, event) => find(file, (node) =>
  ts.isCallExpression(node) && node.expression.getText(file) === emitter &&
  node.arguments[0].text === event && node.arguments[1].getText(file).includes('confirmQuit('));
const parts = {
  quitFlowRunning: flag,
  workQuitWouldStop: functionNamed('workQuitWouldStop'),
  confirmQuit: functionNamed('confirmQuit'),
  askBeforeClosing: functionNamed('askBeforeClosing'),
  quitAgain: functionNamed('quitAgain'),
  'before-quit': handlerOf('app.on', 'before-quit'),
  'install-update': handlerOf('ipcMain.on', 'install-update'),
  installUpdateNow: functionNamed('installUpdateNow'),
};
for (const [name, node] of Object.entries(parts)) assert.ok(node, `${name} must exist in main.js`);

beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }));
afterEach(() => mock.timers.reset());

function load({ recording = false, jobs = 0, stopRecording = async () => {}, crashed = false } = {}) {
  const sent = [];
  const quits = [];
  const stops = [];
  const installs = [];
  const app = new EventEmitter();
  let closing = false;
  app.quit = () => {
    quits.push(sandbox.isQuitting);
    // Electron runs before-quit for every quit; only a close relies on it here.
    if (closing) app.emit('before-quit', { preventDefault() {} });
  };
  const ipcMain = new EventEmitter();
  const boxes = [];
  const dialog = {
    showMessageBox: (_window, options) => new Promise((resolve) => {
      boxes.push({ options, answer: (response) => resolve({ response }) });
    }),
  };
  const window = Object.assign(new EventEmitter(), {
    isDestroyed: () => false,
    webContents: Object.assign(new EventEmitter(), {
      send: (channel, payload) => sent.push([channel, payload]),
      isCrashed: () => crashed,
    }),
  });
  const sandbox = {
    app,
    ipcMain,
    isQuitting: false,
    windowBuilds: createWindowBuilds(),
    meetingTransfer: null,
    quitHold: createQuitHold({ quit: () => app.quit() }),
    installingUpdate: false,
    updateHoldsQueue: false,
    autoUpdateOSEligible: () => true,
    autoUpdater: { quitAndInstall: (...args) => installs.push(args) },
    systemAudioRecordingActive: recording,
    isProcessing: jobs > 0,
    processingQueue: [],
    activeReprocessJobs: new Map(),
    backendJobs: new Map(),
    quitConfirmation,
    coversWork,
    quitDialog: registerQuitDialog({
      ipcMain, dialog, getMainWindow: () => sandbox.mainWindow, exposeMainWindow() {},
    }),
    updateTrayIcon() {},
    sendDebugLog() {},
    processNextInQueue() {},
    pendingCaptureStop: null,
    QUIT_RECORDING_STOP_TIMEOUT_MS: 10_000,
    stopRecordingUi: (sender) => { stops.push(sender); return stopRecording(sandbox); },
    mainWindow: window,
    setTimeout,
  };
  const globals = Object.keys(sandbox);
  vm.runInNewContext(Object.values(parts).map((node) => `${node.getText(file)};`).join('\n'), sandbox);
  const quit = () => {
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    app.emit('before-quit', event);
    return event.prevented;
  };
  // The window's X. True: the window stays open.
  const close = () => {
    const event = { prevented: false, preventDefault() { this.prevented = true; } };
    closing = true;
    sandbox.askBeforeClosing(event);
    closing = false;
    return event.prevented;
  };
  const restart = () => ipcMain.emit('install-update', {});
  // The dialog reports and answers the question it was last sent.
  const id = () => sent.findLast(([channel]) => channel === 'show-quit-dialog')[1].id;
  const shown = () => ipcMain.emit('quit-dialog-shown', {}, { id: id() });
  const answer = (confirmed) => ipcMain.emit('quit-dialog-response', {}, { id: id(), confirmed });
  const expire = () => mock.timers.tick(60_000); // longer than any limit
  const channels = () => sent.map(([channel]) => channel);
  // State the extracted code assigns must be declared in what it extracts,
  // not land on the sandbox as an accidental global.
  const leaked = () => Object.keys(sandbox)
    .filter((key) => !globals.includes(key) && !(key in parts));
  return { sandbox, window, quit, close, restart, shown, answer, expire, sent, channels, quits, stops, installs, leaked, boxes, id };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('when the page does not show the dialog, a native one asks and Cancel does not quit', async () => {
  const t = load({ recording: true });
  assert.equal(t.quit(), true);
  t.expire();
  assert.deepEqual(t.quits, []);
  t.boxes[0].answer(0);
  await settle();
  assert.deepEqual(t.channels(), ['show-quit-dialog', 'hide-quit-dialog']);
  assert.deepEqual(t.quits, []);

  assert.equal(t.quit(), true);
  assert.deepEqual(t.channels(), ['show-quit-dialog', 'hide-quit-dialog', 'show-quit-dialog'],
    'the quit flow ended: a later quit asks again');
});

test('a second quit while the confirmation is open brings back the same question', async () => {
  const t = load({ jobs: 1 });
  assert.equal(t.quit(), true);
  t.shown();
  t.expire();
  assert.equal(t.quit(), true);
  assert.deepEqual(t.channels(), ['show-quit-dialog', 'show-quit-dialog']);
  assert.deepEqual(t.sent[1], t.sent[0]);
  await settle();
  assert.deepEqual(t.quits, [], 'and quits nothing');

  t.answer(false);
  await settle();
  t.expire();
  assert.equal(t.sent.length, 2, 'the answered dialog is not hidden later');
  assert.deepEqual(t.quits, [], 'one Cancel answers both quits');

  assert.equal(t.quit(), true);
  assert.equal(t.sent.length, 3, 'a quit after the answer asks again');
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
      else t.window.isDestroyed = () => true;
      t.window.emit('closed');
      assert.equal(t.quit(), true, 'the waiting quit carries on, not this one');
      await settle();
      assert.deepEqual(t.quits, [true]);
      assert.equal(t.stops.length, name === 'recording' ? 1 : 0, 'a recording is stopped first');
      assert.equal(t.quit(), false, 'the final quit goes through');
      assert.deepEqual(t.channels(), ['show-quit-dialog']);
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

test('a recording started while the processing dialog is open is asked about, then stopped before the quit', async () => {
  const t = load({ jobs: 1 });
  t.quit();
  // Started by a detected meeting, the hotkey or the tray while the question
  // was on screen, which can be long.
  t.sandbox.systemAudioRecordingActive = true;
  t.answer(true);
  await settle();
  assert.deepEqual(t.sent.map(([, question]) => question.type), ['processing', 'recording']);
  assert.deepEqual([t.stops.length, t.quits.length], [0, 0]);

  t.answer(true);
  await settle();
  assert.equal(t.stops.length, 1, 'stopped the way Stop & quit stops it');
  assert.deepEqual(t.quits, [true]);
});

test('work that arrives while the question is open is asked about as well', async () => {
  const t = load({ jobs: 1 });
  t.quit();
  t.sandbox.processingQueue.push({});
  t.answer(true);
  await settle();
  assert.deepEqual(t.sent.map(([, question]) => question.jobCount), [1, 2]);
  assert.deepEqual(t.quits, []);

  // Less than was agreed to needs no new question.
  t.sandbox.processingQueue.pop();
  t.answer(true);
  await settle();
  assert.equal(t.sent.length, 2);
  assert.deepEqual(t.quits, [true]);
});

test('a recording that ends while its dialog is open is handed over and not asked about again', async () => {
  const t = load({ recording: true });
  t.quit();
  let handedOver;
  t.sandbox.systemAudioRecordingActive = false;
  t.sandbox.pendingCaptureStop = { promise: new Promise((resolve) => { handedOver = resolve; }) };
  t.answer(true);
  await settle();
  assert.deepEqual(t.quits, [], 'the quit waits for the handover');

  t.sandbox.processingQueue.push({});
  t.sandbox.pendingCaptureStop = null;
  handedOver();
  await settle();
  assert.deepEqual(t.channels(), ['show-quit-dialog']);
  assert.equal(t.stops.length, 0, 'nothing left to stop');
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

  t.sandbox.processingQueue.push({});
  t.sandbox.pendingCaptureStop = null;
  handedOver();
  await settle();
  assert.deepEqual(t.quits, [], 'then it asks about the recording as well');
  assert.equal(t.sent[1][1].jobCount, 2);
  t.answer(true);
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

test('a handover that never finishes is asked about, and does not keep the app from quitting', async () => {
  for (const jobs of [0, 1]) {
    const t = load({ jobs });
    // Stop pressed just before the quit: still handing the recording over.
    t.sandbox.pendingCaptureStop = { promise: new Promise(() => {}) };
    assert.equal(t.quit(), true);
    await settle();
    assert.deepEqual(t.channels(), [], 'no question while it hands over');
    t.expire();
    await settle();
    assert.deepEqual(t.sent.map(([, question]) => question.type), ['recording']);
    assert.equal(t.sent[0][1].jobCount, jobs || undefined, 'queued work is named as well');
    t.answer(false);
    await settle();
    assert.deepEqual(t.quits, [], 'Cancel keeps the app');

    assert.equal(t.quit(), true);
    t.expire();
    await settle();
    assert.equal(t.sent.length, 2, 'a quit after Cancel asks again');
    t.answer(true);
    await settle();
    assert.equal(t.stops.length, 0, 'it is stopped already');
    assert.deepEqual(t.quits, [true], 'without waiting for the same handover again');
  }
});

test('a handover started while the processing dialog is open and never finishing is asked about too', async () => {
  const t = load({ jobs: 1 });
  t.quit();
  t.sandbox.pendingCaptureStop = { promise: new Promise(() => {}) };
  t.answer(true);
  await settle();
  assert.deepEqual(t.quits, [], 'it waits for the handover');
  t.expire();
  await settle();
  assert.deepEqual(t.sent.map(([, question]) => question.type), ['processing', 'recording']);
  assert.deepEqual(t.quits, []);
  t.answer(true);
  await settle();
  assert.deepEqual(t.quits, [true]);
});

test('a quit with nothing running goes through without asking', () => {
  const t = load();
  assert.equal(t.quit(), false);
  assert.equal(t.sandbox.isQuitting, true);
  assert.deepEqual(t.channels(), []);
});

test('a quit while the exit waits for the last writes is held, and asks nothing', async () => {
  const t = load();
  assert.equal(t.quit(), false);
  assert.equal(t.sandbox.isQuitting, true);
  t.sandbox.quitHold.register('writes', { hasWork: () => true, finish: () => new Promise(() => {}) });
  assert.equal(t.sandbox.quitHold.holdExit({ preventDefault() {} }), true);
  assert.equal(t.quit(), true);
  await settle();
  assert.deepEqual(t.sent, []);
  assert.deepEqual(t.quits, []);
});

test('the quit of an update that starts meanwhile is not held', async () => {
  const t = load();
  assert.equal(t.quit(), false);
  t.sandbox.quitHold.register('writes', { hasWork: () => true, finish: () => new Promise(() => {}) });
  t.sandbox.quitHold.holdExit({ preventDefault() {} });
  t.sandbox.installingUpdate = true;
  assert.equal(t.quit(), false);
});

test('the extracted quit flow declares all the state it uses', async () => {
  const t = load({ jobs: 1 });
  t.quit();
  t.answer(true);
  await settle();
  assert.deepEqual(t.leaked(), []);
});

test('closing the window asks first and keeps it open while work is running', async () => {
  for (const [work, type] of [[{ recording: true }, 'recording'], [{ jobs: 1 }, 'processing']]) {
    const t = load(work);
    assert.equal(t.close(), true);
    assert.equal(t.sent[0][1].type, type);
    t.answer(false);
    await settle();
    assert.equal(t.sandbox.isQuitting, false);

    assert.equal(t.close(), true, 'a close after Cancel asks again');
    t.answer(true);
    await settle();
    assert.equal(t.stops.length, type === 'recording' ? 1 : 0);
    assert.equal(t.quits.at(-1), true);
    assert.equal(t.close(), false, 'the quit may close the window');
  }
});

test('closing the window with nothing running closes it', () => {
  const t = load();
  assert.equal(t.close(), false);
  assert.deepEqual(t.sent, []);
  assert.deepEqual(t.quits, []);
});

test('closing the window again brings back the question instead of answering it', async () => {
  const t = load({ jobs: 1 });
  t.close();
  t.shown();
  assert.equal(t.close(), true);
  await settle();
  assert.deepEqual(t.channels(), ['show-quit-dialog', 'show-quit-dialog']);
  assert.equal(t.sandbox.isQuitting, false);
});

test('a page that hangs or crashed gets a native question, however X is clicked', async () => {
  for (const state of ['never drawn', 'drawn first', 'crashed']) {
    for (const pause of [50, 1200, 6000, 16_000]) {
      const name = `${state}, a click every ${pause} ms`;
      const t = load({ jobs: 1, crashed: state === 'crashed' });
      assert.equal(t.close(), true, name);
      if (state === 'drawn first') {
        t.shown();
        assert.equal(t.close(), true, name);
      }
      for (let clicks = 0; clicks < 5; clicks += 1) {
        mock.timers.tick(pause);
        assert.equal(t.close(), true, `${name}: X is no answer`);
      }
      mock.timers.tick(Math.max(0, 5000 - 5 * pause)); // the clicks did not put it off
      assert.equal(t.boxes.length, 1, name);
      assert.equal(t.sandbox.isQuitting, false, name);

      t.boxes[0].answer(1);
      await settle();
      assert.equal(t.sandbox.isQuitting, true, name);
      assert.equal(t.close(), false, name);
    }
  }
});

test('closing the window right after Stop waits for the handover, then asks about the queued work', async () => {
  const t = load();
  let handedOver;
  t.sandbox.pendingCaptureStop = { promise: new Promise((resolve) => { handedOver = resolve; }) };
  assert.equal(t.close(), true);
  await settle();
  assert.deepEqual(t.channels(), []);
  t.sandbox.processingQueue.push({});
  t.sandbox.pendingCaptureStop = null;
  handedOver();
  await settle();
  assert.deepEqual(t.channels(), ['show-quit-dialog']);
  assert.equal(t.sandbox.isQuitting, false);
});

test('closing the window while the recording is being finalised waits for it', async () => {
  let finalised;
  const t = load({
    recording: true,
    stopRecording: (sandbox) => {
      sandbox.systemAudioRecordingActive = false;
      return new Promise((resolve) => { finalised = resolve; });
    },
  });
  t.close();
  t.shown();
  t.answer(true);
  await settle();
  assert.equal(t.close(), true);
  assert.equal(t.sandbox.isQuitting, false);
  finalised();
  await settle();
  assert.equal(t.sandbox.isQuitting, true);
});

test('restarting into an update asks first and leaves everything running on Cancel', async () => {
  for (const [work, type] of [[{ recording: true }, 'recording'], [{ jobs: 1 }, 'processing']]) {
    const t = load(work);
    t.restart();
    await settle();
    assert.equal(t.sent[0][1].type, type);
    assert.equal(t.sent[0][1].restart, true, 'the dialog speaks of restarting');
    t.answer(false);
    await settle();
    assert.deepEqual(t.installs, []);
    assert.deepEqual(t.stops, []);
    assert.equal(t.sandbox.installingUpdate, false);
    assert.equal(t.sandbox.isQuitting, false, 'a later quit still asks');
    assert.equal(t.quit(), true);
    assert.equal(t.sent[1][1].restart, false);
  }
});

test('restarting into an update saves the recording before it installs', async () => {
  let finalised;
  const t = load({
    recording: true,
    stopRecording: () => new Promise((resolve) => { finalised = resolve; }),
  });
  t.restart();
  t.answer(true);
  await settle();
  assert.equal(t.stops.length, 1);
  assert.deepEqual(t.installs, [], 'the install waits for the recording');
  finalised();
  await settle();
  assert.deepEqual(t.installs, [[false, true]]);
  assert.equal(t.sandbox.installingUpdate, true);
  assert.equal(t.sandbox.isQuitting, false, 'only once the updater closes the app');
  assert.deepEqual(t.quits, [], 'the updater quits the app itself');
});

test('restarting into an update with nothing running goes ahead at once', async () => {
  const t = load();
  t.restart();
  await settle();
  assert.deepEqual(t.sent, []);
  assert.deepEqual(t.installs, [[false, true]]);
});

test('closing the window under the restart question leaves the app instead of restarting it', async () => {
  const t = load({ recording: true });
  t.restart();
  t.sandbox.mainWindow = null;
  t.window.emit('closed');
  await settle();
  assert.equal(t.stops.length, 1, 'the recording is still stopped first');
  assert.deepEqual(t.installs, []);
  assert.deepEqual(t.quits, [true]);
});

test('closing the window under a drawn restart question keeps asking about the restart', async () => {
  const t = load({ jobs: 1 });
  t.restart();
  t.shown();
  assert.equal(t.close(), true);
  assert.deepEqual(t.sent[1], t.sent[0]);
  t.answer(true);
  await settle();
  assert.deepEqual(t.installs, [[false, true]]);

  assert.equal(t.sandbox.isQuitting, false);
  t.sandbox.isQuitting = true; // before-quit-for-update
  assert.equal(t.close(), false, 'the updater may close the window');
});

test('a second click on Restart while it installs does nothing', async () => {
  const t = load({ recording: true });
  t.restart();
  t.answer(true);
  await settle();
  t.sandbox.processingQueue.push({}); // the recording that was just handed over
  t.restart();
  await settle();
  assert.deepEqual(t.channels(), ['show-quit-dialog']);
  assert.equal(t.installs.length, 1);

  // The install failed (autoUpdater's error handler), so this is a new attempt.
  t.sandbox.installingUpdate = false;
  t.restart();
  await settle();
  assert.equal(t.sent.length, 2);
});

// Electron crashes on macOS when the windows close while one is still being
// constructed, and that constructor lets a quit through (window-builds.js).
test('a quit while a window is being constructed waits for the constructor', async () => {
  const t = load();
  t.sandbox.windowBuilds.build(() => {
    assert.equal(t.quit(), true, 'held back');
    assert.equal(t.quit(), true, 'and so is a second one');
    assert.equal(t.sandbox.isQuitting, false);
  });
  assert.deepEqual(t.quits, [], 'the caller first sets up its window');
  await settle();
  assert.deepEqual(t.quits, [false], 'asked for again, once');
  assert.equal(t.quit(), false);
  assert.equal(t.sandbox.isQuitting, true);
});

test('a quit that was already confirmed waits for the constructor too', async () => {
  const t = load();
  t.sandbox.isQuitting = true;
  t.sandbox.windowBuilds.build(() => assert.equal(t.quit(), true));
  await settle();
  assert.deepEqual(t.quits, [true]);
  assert.equal(t.quit(), false);
});

test('a recording that starts while the quit is held back is asked about', async () => {
  const t = load();
  t.sandbox.windowBuilds.build(() => t.quit());
  t.sandbox.systemAudioRecordingActive = true;
  await settle();
  assert.deepEqual(t.quits, [false]);
  assert.equal(t.quit(), true);
  assert.deepEqual(t.channels(), ['show-quit-dialog']);
});

test('installing an update waits for the constructor', async () => {
  const t = load();
  t.sandbox.windowBuilds.build(() => {
    t.sandbox.installUpdateNow(false, true);
    assert.deepEqual(t.installs, []);
  });
  await settle();
  assert.deepEqual(t.installs, [[false, true]]);
});

// Both reasons to hold a quit at once: the exit already waits for a note write
// (quit-hold.js) when another quit arrives inside a window's constructor.
test('a quit during a construction does not cut off the last note write', async () => {
  const t = load();
  const hold = t.sandbox.quitHold;
  let written;
  let writing = true;
  hold.register('note writes', {
    hasWork: () => writing,
    finish: () => new Promise((resolve) => { written = resolve; }),
  });
  assert.equal(t.quit(), false);
  assert.equal(hold.holdExit({ preventDefault() {} }), true, 'will-quit waits for the write');

  t.sandbox.windowBuilds.build(() => assert.equal(t.quit(), true));
  await settle();
  assert.deepEqual(t.quits, [true], 'asked for again after the constructor');
  assert.equal(t.quit(), true, 'and held for the write that still runs');

  writing = false;
  written();
  await settle();
  await settle();
  assert.deepEqual(t.quits, [true, true]);
  assert.equal(t.quit(), false);
  assert.equal(hold.holdExit({ preventDefault() {} }), false);
});

test('a quit on the way into an update waits for the constructor too', async () => {
  const t = load();
  t.sandbox.installingUpdate = true;
  t.sandbox.isQuitting = true; // before-quit-for-update
  t.sandbox.windowBuilds.build(() => assert.equal(t.quit(), true));
  await settle();
  assert.deepEqual(t.quits, [true]);
  assert.equal(t.quit(), false);
});

test('a quit waits for a package that is being imported, without a question', async () => {
  const t = load();
  let finish;
  let importing = new Promise((resolve) => { finish = () => { importing = null; resolve(); }; });
  t.sandbox.meetingTransfer = { isWriting: () => importing !== null, whenWritten: () => importing };
  assert.equal(t.close(), true, 'the window stays');
  assert.equal(t.quit(), true);
  await settle();
  assert.deepEqual(t.channels(), []);
  assert.equal(t.sandbox.isQuitting, false);
  finish();
  await settle();
  assert.equal(t.sandbox.isQuitting, true);
});

test('Cancel stands, although a package is being imported and quit was pressed twice', async () => {
  const t = load({ jobs: 1 });
  assert.equal(t.quit(), true);
  await settle();
  let finish;
  let importing = new Promise((resolve) => { finish = () => { importing = null; resolve(); }; });
  t.sandbox.meetingTransfer = { isWriting: () => importing !== null, whenWritten: () => importing };
  assert.equal(t.quit(), true);
  t.answer(false);
  finish();
  await settle();
  assert.equal(t.sandbox.isQuitting, false);
  assert.equal(t.quits.length, 0);
});

test('Stop & quit stops the recording at once, then waits for an import', async () => {
  const t = load({ recording: true });
  let finish;
  let importing = new Promise((resolve) => { finish = () => { importing = null; resolve(); }; });
  t.sandbox.meetingTransfer = { isWriting: () => importing !== null, whenWritten: () => importing };
  t.quit();
  await settle();
  t.answer(true);
  await settle();
  assert.equal(t.stops.length, 1);
  assert.equal(t.sandbox.isQuitting, false);
  // Work that began during the wait is asked about.
  t.sandbox.activeReprocessJobs.set('note', {});
  finish();
  await settle();
  assert.equal(t.sandbox.isQuitting, false);
  t.answer(true);
  await settle();
  assert.equal(t.sandbox.isQuitting, true);
  assert.equal(t.stops.length, 1);
});

test('Stop & quit covers neither a rewrite nor a recording begun after it', async () => {
  const begun = {
    'a rewrite during the stop': { stop: async (s) => { s.activeReprocessJobs.set('note', {}); } },
    'a recording after a late handover': {
      stop: async (s) => { s.pendingCaptureStop = { promise: new Promise(() => {}) }; },
      later: (s) => { s.pendingCaptureStop = null; s.systemAudioRecordingActive = true; },
    },
  };
  for (const [name, { stop, later }] of Object.entries(begun)) {
    const t = load({ recording: true, stopRecording: stop });
    let finish;
    let importing = new Promise((resolve) => { finish = () => { importing = null; resolve(); }; });
    t.sandbox.meetingTransfer = { isWriting: () => importing !== null, whenWritten: () => importing };
    t.quit();
    await settle();
    const first = t.id();
    t.answer(true);
    await settle();
    t.expire();
    await settle();
    later?.(t.sandbox);
    finish();
    await settle();
    assert.equal(t.sandbox.isQuitting, false, name);
    assert.notEqual(t.id(), first, `${name}: asked again`);
  }
});
