'use strict';
// A quit the person cancels in the quit dialog must leave meeting detection
// running: before-quit runs for that quit too, so the mic monitor and the
// pre-meeting timers stop in will-quit only.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const ts = require('typescript');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

function findAll(node, match, out = []) {
  if (match(node)) out.push(node);
  ts.forEachChild(node, (child) => { findAll(child, match, out); });
  return out;
}
const listenersOf = (event) => findAll(file, (node) =>
  ts.isCallExpression(node) && node.expression.getText(file) === 'app.on' &&
  ts.isStringLiteral(node.arguments[0]) && node.arguments[0].text === event);
const functionNamed = (name) => findAll(file, (node) =>
  ts.isFunctionDeclaration(node) && node.name?.text === name)[0];
const TEARDOWN = ['stopMeetingDetection', 'stopMicMonitor', 'clearPreMeetingTimers'];

test('stopMeetingDetection stops the mic monitor and the pre-meeting timers', () => {
  const fn = functionNamed('stopMeetingDetection');
  assert.ok(fn, 'stopMeetingDetection must exist in main.js');
  const calls = [];
  const sandbox = {
    stopMicMonitor: () => calls.push('monitor'),
    clearPreMeetingTimers: () => calls.push('timers'),
    clearInterval: (t) => calls.push(`interval:${t}`),
    premeetingRescheduleTimer: 7,
  };
  vm.runInNewContext(`${fn.getText(file)}; stopMeetingDetection();`, sandbox);
  assert.deepEqual(calls, ['monitor', 'interval:7', 'timers']);
  assert.equal(sandbox.premeetingRescheduleTimer, null);
});

test('will-quit stops meeting detection', () => {
  const [handler, ...rest] = listenersOf('will-quit');
  assert.ok(handler, 'main.js must have a will-quit listener');
  assert.equal(rest.length, 0, 'one will-quit listener');
  assert.match(handler.arguments[1].getText(file), /\bstopMeetingDetection\(\)/);
});

test('a quit cancelled in the quit dialog leaves meeting detection running', async () => {
  const handlers = listenersOf('before-quit');
  assert.ok(handlers.length > 0, 'main.js must have a before-quit listener');
  const calls = [];
  const app = new EventEmitter();
  app.quit = () => calls.push('quit');
  const sandbox = {
    app,
    isQuitting: false,
    quitFlowRunning: false,
    pendingCaptureStop: null,
    // A recording is running, so the quit asks first; the person cancels.
    workQuitWouldStop: () => ({ type: 'recording' }),
    confirmQuit: async () => false,
  };
  for (const name of TEARDOWN) sandbox[name] = () => calls.push(name);
  for (const handler of handlers) {
    vm.runInNewContext(`app.on('before-quit', ${handler.arguments[1].getText(file)});`, sandbox);
  }
  let prevented = 0;
  for (const listener of app.listeners('before-quit')) {
    await listener({ preventDefault: () => { prevented++; } });
  }
  assert.ok(prevented > 0, 'the quit waits for the dialog');
  assert.deepEqual(calls, [], 'nothing stopped, and the app stays');
  assert.equal(sandbox.isQuitting, false);
});

test('once the quit is agreed, a detected meeting starts no unattended recording', () => {
  const fn = functionNamed('requestAutoRecord');
  assert.ok(fn, 'requestAutoRecord must exist in main.js');
  const run = ({ isQuitting = false, quitting = false, focus }) => {
    const sent = [];
    const sandbox = {
      isQuitting,
      backendJobs: { quitting },
      currentRecordingProcess: null,
      systemAudioRecordingActive: false,
      currentRecordingSessionName: null,
      autoStartedSession: null,
      sendDebugLog() {},
      exposeMainWindow() {},
      mainWindow: { isDestroyed: () => false, webContents: { send: (channel) => sent.push(channel) } },
    };
    const started = vm.runInNewContext(
      `${fn.getText(file)}; requestAutoRecord('Zoom', { pid: 1, app_id: 'us.zoom' }, null, { focus: ${focus} });`,
      sandbox,
    );
    return { started, sent, session: sandbox.autoStartedSession };
  };
  // While the quit dialog is still open nothing is decided: detection works.
  assert.deepEqual(run({ focus: false }).sent, ['auto-record-requested']);
  for (const state of [{ isQuitting: true }, { quitting: true }]) {
    const refused = run({ ...state, focus: false });
    assert.equal(refused.started, false);
    assert.deepEqual(refused.sent, []);
    assert.equal(refused.session, null, 'no session for auto-stop to follow');
  }
  // A toast tapped after agreeing to quit would be cut off the same way.
  assert.deepEqual(run({ quitting: true, focus: true }).sent, []);
});

test('an auto-record or notification start that arrives after the quit was agreed is refused', async () => {
  const handlerNode = findAll(file, (node) => ts.isCallExpression(node) &&
    node.expression.getText(file) === 'ipcMain.handle' &&
    ts.isStringLiteral(node.arguments[0]) && node.arguments[0].text === 'start-recording-ui')[0];
  assert.ok(handlerNode, 'start-recording-ui must exist in main.js');
  const run = async (trigger, quitting) => {
    let handler;
    let failed = 0;
    const sandbox = {
      ipcMain: { handle: (_name, fn) => { handler = fn; } },
      recordingRequestVersion: 0,
      pendingCaptureStop: null,
      currentRecordingProcess: null,
      systemAudioRecordingActive: false,
      isQuitting: false,
      backendJobs: { quitting },
      autoStarts: { startFailed: () => { failed++; } },
      // Past the guard the handler is not stubbed: it fails there.
      console: { log() {}, error() {}, warn() {} },
      sendDebugLog() {}, trackEvent() {}, resetRecordingRuntimeState() {}, updateTrayIcon() {},
      classifyErrorReason: () => 'x',
    };
    vm.runInNewContext(`${handlerNode.getText(file)};`, sandbox);
    return { result: await handler({}, 'Note', trigger), failed };
  };
  const refused = await run('auto_record', true);
  assert.equal(refused.result.success, false);
  assert.equal(refused.result.cancelled, true);
  assert.equal(refused.failed, 1);
  // A tapped notification is refused too, with no unattended start to fail.
  const tapped = await run('notification_click', true);
  assert.equal(tapped.result.success, false);
  assert.equal(tapped.result.cancelled, true);
  assert.equal(tapped.result.error, 'The app is quitting');
  assert.equal(tapped.failed, 0);
  // Before the agreement, and for a start by hand, the guard is not what answers.
  assert.notEqual((await run('auto_record', false)).result.error, 'The app is quitting');
  assert.notEqual((await run('notification_click', false)).result.error, 'The app is quitting');
  assert.notEqual((await run('manual', true)).result.error, 'The app is quitting');
});

test('will-quit keeps tearing down when stopping meeting detection throws', async () => {
  const [handler] = listenersOf('will-quit');
  const calls = [];
  const note = (name) => () => calls.push(name);
  const app = new EventEmitter();
  const sandbox = {
    app,
    globalShortcut: { unregisterAll: note('shortcuts') },
    destroyTray: note('tray'),
    stopMeetingDetection: () => {
      calls.push('detection');
      throw new Error('stop failed');
    },
    mcpActionsService: { shutdown: note('mcp') },
    takeOwnedOllamaPid: () => 11,
    require: () => ({}),
    path,
    getUserDataDir: () => '/unused',
    process: { platform: 'linux' },
    killProcessTree: (pid) => calls.push(`kill:${pid}`),
    ollamaPid: 12,
    commitAllPendingDeletesSync: note('deletes'),
    teardown: { drain: note('teardown') },
    shutdownTelemetry: async () => { calls.push('telemetry'); },
  };
  vm.runInNewContext(`app.on('will-quit', ${handler.arguments[1].getText(file)});`, sandbox);
  const [listener] = app.listeners('will-quit');
  await listener();
  assert.deepEqual(calls, [
    'shortcuts', 'tray', 'detection', 'mcp', 'kill:11', 'kill:12', 'deletes', 'teardown', 'telemetry',
  ]);
});
