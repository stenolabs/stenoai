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
// Where createWindow takes down the launch intent, if it does.
const intent = body.filter((s) => ts.isExpressionStatement(s)
  && /^shortcutHidesFirstShow\b/.test(s.expression.getText(file)));
const activate = findAll(file, (n) => ts.isCallExpression(n) && n.expression.getText(file) === 'app.on'
  && ts.isStringLiteral(n.arguments[0]) && n.arguments[0].text === 'activate')[0];

function launch({ byShortcut, beforeReadyToShow = () => {}, beforeRendererReady = () => {} }) {
  const shown = [];
  const mainWindow = new EventEmitter();
  mainWindow.isMinimized = () => false;
  const ipcMain = new EventEmitter();
  const sandbox = {
    mainWindow, ipcMain, setTimeout: () => 0, clearTimeout: () => {},
    windowReadyToShow: false, launchedHidden: false, launchedByShortcut: byShortcut,
    shortcutHidesFirstShow: false,
    exposeMainWindow: () => shown.push('show'),
    app: { isReady: () => true, on: (_name, fn) => { sandbox.onActivate = fn; } },
    quitHold: { isWaiting: () => false }, rewarmParakeet: () => {}, createWindow: () => {},
  };
  vm.runInNewContext([
    ...intent.map((s) => s.getText(file)),
    showWhenReady.getText(file), readyToShow.getText(file), `${activate.getText(file)};`,
  ].join('\n'), sandbox);
  beforeReadyToShow(sandbox);
  mainWindow.emit('ready-to-show');
  beforeRendererReady(sandbox);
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

test('a shortcut launch stays hidden when the action went out before ready-to-show', () => {
  // dispatchShortcutAction clears launchedByShortcut once the action is sent.
  const { shown } = launch({ byShortcut: true, beforeReadyToShow: (sb) => { sb.launchedByShortcut = false; } });
  assert.deepEqual(shown, []);
});

test('a Dock click while the interface is still loading shows the window once it is ready', () => {
  const { shown } = launch({ byShortcut: true, beforeRendererReady: (sb) => sb.onActivate() });
  assert.deepEqual(shown, ['show']);
});

test('a shortcut that marks the launch after the window was created still keeps it hidden', () => {
  const { shown } = launch({ byShortcut: false, beforeReadyToShow: (sb) => {
    // As where main.js sets launchedByShortcut, then the action goes out.
    sb.launchedByShortcut = true; sb.shortcutHidesFirstShow = true; sb.launchedByShortcut = false;
  } });
  assert.deepEqual(shown, []);
});

test('main.js marks the hidden start wherever it marks a shortcut launch', () => {
  const sets = source.match(/launchedByShortcut = true;\r?\n\s*shortcutHidesFirstShow = true;/g) || [];
  assert.equal(sets.length, (source.match(/launchedByShortcut = true;/g) || []).length);
  assert.ok(sets.length > 0);
});
