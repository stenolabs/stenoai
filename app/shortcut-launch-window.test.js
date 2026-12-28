'use strict';
// A launch by a Shortcuts deep link keeps the window hidden at first, but a
// later Dock click must still bring it up: activate shows the window only once
// windowReadyToShow is set, so the hidden start has to set it too.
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
const createWindow = file.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === 'createWindow');
const body = createWindow.body.statements;
const showWhenReady = body.find((s) => ts.isVariableStatement(s)
  && s.declarationList.declarations[0].name.getText(file) === 'showWhenReady');
const readyToShow = body.find((s) => ts.isExpressionStatement(s)
  && s.expression.getText(file).startsWith("mainWindow.once('ready-to-show'"));
const activate = findAll(file, (n) => ts.isCallExpression(n) && n.expression.getText(file) === 'app.on'
  && ts.isStringLiteral(n.arguments[0]) && n.arguments[0].text === 'activate')[0];

function launch({ byShortcut }) {
  const shown = [];
  const mainWindow = new EventEmitter();
  mainWindow.isMinimized = () => false;
  const ipcMain = new EventEmitter();
  const sandbox = {
    mainWindow, ipcMain, setTimeout: () => 0, clearTimeout: () => {},
    windowReadyToShow: false, launchedHidden: false, launchedByShortcut: byShortcut,
    exposeMainWindow: () => shown.push('show'),
    app: { isReady: () => true, on: (_name, fn) => { sandbox.onActivate = fn; } },
    quitHold: { isWaiting: () => false }, rewarmParakeet: () => {}, createWindow: () => {},
  };
  vm.runInNewContext([
    showWhenReady.getText(file), readyToShow.getText(file), `${activate.getText(file)};`,
  ].join('\n'), sandbox);
  mainWindow.emit('ready-to-show');
  ipcMain.emit('renderer-ready-to-show');
  return { sandbox, shown };
}

test('a normal launch shows the window once the interface is ready', () => {
  const { shown } = launch({ byShortcut: false });
  assert.deepEqual(shown, ['show']);
});

test('a shortcut launch stays hidden, and a Dock click then shows the window', () => {
  const { sandbox, shown } = launch({ byShortcut: true });
  assert.deepEqual(shown, [], 'not shown by itself');
  sandbox.onActivate();
  assert.deepEqual(shown, ['show']);
});
