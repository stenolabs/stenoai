'use strict';
// A restart into an update whose quitAndInstall throws is a failed install: it
// reaches the updater's 'error' handling, which keeps the app open and gives the
// queue back. Runs main.js's own install-update handler.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { createWindowBuilds } = require('./window-builds');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const find = (node, match) => (match(node) ? node : ts.forEachChild(node, (c) => find(c, match)));
const installUpdateNow = file.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === 'installUpdateNow');
const handler = find(file, (node) => ts.isCallExpression(node) && node.expression.getText(file) === 'ipcMain.on'
  && ts.isStringLiteral(node.arguments[0]) && node.arguments[0].text === 'install-update');

test('install-update: a quitAndInstall that throws is reported as an updater error', async () => {
  assert.ok(installUpdateNow && handler);
  const errors = [];
  let listener;
  const sandbox = {
    ipcMain: { on: (_name, fn) => { listener = fn; } },
    autoUpdater: {
      quitAndInstall: () => { throw new Error('No update available, can\'t quit and install'); },
      emit: (name, err) => errors.push([name, err.message]),
    },
    autoUpdateOSEligible: () => true,
    confirmQuit: async () => true,
    installingUpdate: false, updateHoldsQueue: false, isQuitting: false,
    mainWindow: { isDestroyed: () => false },
    app: { quit() {} },
    windowBuilds: createWindowBuilds(),
    sendDebugLog() {},
  };
  vm.runInNewContext(`${installUpdateNow.getText(file)}\n${handler.getText(file)}`, sandbox);
  await listener();
  assert.deepEqual(errors, [['error', 'No update available, can\'t quit and install']]);
  assert.equal(sandbox.updateHoldsQueue, true, 'the error handling gives the queue back');
  assert.equal(sandbox.installingUpdate, true, 'so the error counts as a failed install');
});
