'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const ts = require('typescript');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

function find(node, match) {
  if (match(node)) return node;
  return ts.forEachChild(node, (child) => find(child, match));
}

const showCustomQuitDialog = find(file, (node) =>
  ts.isFunctionDeclaration(node) && node.name?.text === 'showCustomQuitDialog');
const pending = find(file, (node) =>
  ts.isVariableStatement(node) &&
  node.declarationList.declarations.some((d) => ts.isIdentifier(d.name) && d.name.text === 'quitDialogPending'));
assert.ok(showCustomQuitDialog, 'showCustomQuitDialog must exist');
assert.ok(pending, 'quitDialogPending must exist');

function load() {
  const sent = [];
  const timers = [];
  const sandbox = {
    mainWindow: { isDestroyed: () => false, webContents: { send: (channel, payload) => sent.push([channel, payload]) } },
    exposeMainWindow() {},
    ipcMain: new EventEmitter(),
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: (id) => { timers[id - 1] = null; },
  };
  vm.runInNewContext(`${pending.getText(file)}\n${showCustomQuitDialog.getText(file)}\nthis.ask = showCustomQuitDialog;`, sandbox);
  const expire = () => timers.splice(0).forEach((fn) => fn && fn());
  return { sandbox, sent, expire };
}

test('when main stops waiting it hides the dialog and reads the silence as Cancel', async () => {
  const { sandbox, sent, expire } = load();
  const answer = sandbox.ask('recording');
  expire();
  assert.equal(await answer, false);
  assert.deepEqual(sent.map(([channel]) => channel), ['show-quit-dialog', 'hide-quit-dialog']);
});

test('a second quit while the confirmation is open asks nothing more', async () => {
  const { sandbox, sent, expire } = load();
  const first = sandbox.ask('recording');
  assert.equal(await sandbox.ask('processing', 1), null);
  assert.deepEqual(sent.map(([channel]) => channel), ['show-quit-dialog']);

  sandbox.ipcMain.emit('quit-dialog-response', {}, { confirmed: true });
  assert.equal(await first, true);
  expire();
  assert.deepEqual(sent.map(([channel]) => channel), ['show-quit-dialog'], 'the answered dialog is not hidden later');

  const next = sandbox.ask('processing', 1);
  assert.deepEqual(sent.map(([channel]) => channel), ['show-quit-dialog', 'show-quit-dialog'], 'a quit after the answer asks again');
  expire();
  assert.equal(await next, false);
});
