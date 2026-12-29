'use strict';
// Reload and Force Reload in the View menu (view-menu.js) restart the
// renderer, which captures a recording's audio and shows its processing.
// While either runs they tell the user instead of reloading.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { viewMenuItem, reloadBlockedMessage } = require('./view-menu');

function win() {
  const calls = [];
  return {
    calls,
    isDestroyed: () => false,
    webContents: { reload: () => calls.push('reload'), reloadIgnoringCache: () => calls.push('force') },
  };
}
const item = (menu, label) => menu.submenu.find((i) => i.label === label);

test('idle: Reload and Force Reload reload the window', () => {
  const blocked = [];
  const menu = viewMenuItem({ busy: () => null, blocked: (r) => blocked.push(r) });
  const w = win();
  item(menu, 'Reload').click({}, w);
  item(menu, 'Force Reload').click({}, w);
  assert.deepEqual(w.calls, ['reload', 'force']);
  assert.deepEqual(blocked, []);
});

for (const reason of ['recording', 'processing']) {
  test(`while ${reason}: neither reloads, the user is told`, () => {
    const blocked = [];
    const menu = viewMenuItem({ busy: () => reason, blocked: (r) => blocked.push(r) });
    const w = win();
    item(menu, 'Reload').click({}, w);
    item(menu, 'Force Reload').click({}, w);
    assert.deepEqual(w.calls, []);
    assert.deepEqual(blocked, [reason, reason]);
    assert.ok(reloadBlockedMessage(reason).message);
  });
}

test('the shortcuts stay where the viewMenu role put them', () => {
  const menu = viewMenuItem({ busy: () => null, blocked() {} });
  assert.equal(item(menu, 'Reload').accelerator, 'CmdOrCtrl+R');
  assert.equal(item(menu, 'Force Reload').accelerator, 'Shift+CmdOrCtrl+R');
  assert.deepEqual(menu.submenu.filter((i) => i.role).map((i) => i.role),
    ['toggleDevTools', 'resetZoom', 'zoomIn', 'zoomOut', 'togglefullscreen']);
});

test('the application menu uses it on every platform, not the viewMenu role', () => {
  const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
  assert.doesNotMatch(source, /role: 'viewMenu'/);
  assert.equal(source.match(/^ {12}viewItem,$/gm)?.length, 2);
});

test('off macOS the View menu keeps its Alt+V access key', () => {
  assert.equal(viewMenuItem({ busy: () => null, blocked() {}, label: '&View' }).label, '&View');
  const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
  assert.match(source, /label: process\.platform === 'darwin' \? 'View' : '&View'/);
});

// main.js's own reloadBusyReason, extracted from the source.
function busyIn(state) {
  const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
  const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const fn = file.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === 'reloadBusyReason');
  assert.ok(fn, 'reloadBusyReason must exist');
  const sandbox = {
    systemAudioRecordingActive: false, pendingCaptureStop: null, sysAudioHandoff: null,
    isProcessing: false, processingQueue: [], activeReprocessJobs: new Map(), ...state,
  };
  vm.runInNewContext(`${fn.getText(file)}\nthis.result = reloadBusyReason();`, sandbox);
  return sandbox.result;
}

test('the application menu asks reloadBusyReason', () => {
  const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
  assert.match(source, /viewMenuItem\(\{[^}]*busy: reloadBusyReason,/s);
});

test('what main.js reports as busy for Reload', () => {
  assert.equal(busyIn({}), null);
  assert.equal(busyIn({ systemAudioRecordingActive: true }), 'recording');
  // Stopped, its audio still on the way to processing: not "recording" any more.
  assert.equal(busyIn({ pendingCaptureStop: {} }), 'processing');
  assert.equal(busyIn({ sysAudioHandoff: {} }), 'processing');
  assert.equal(busyIn({ isProcessing: true }), 'processing');
  assert.equal(busyIn({ processingQueue: [{}] }), 'processing');
  assert.equal(busyIn({ activeReprocessJobs: new Map([['a', {}]]) }), 'processing');
});
