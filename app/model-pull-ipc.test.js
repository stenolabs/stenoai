'use strict';
// The backend CLI exits 0 after a failed model download, so only its JSON result
// line tells success from failure. Runs main.js's own pull-model handler.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { EventEmitter } = require('node:events');
const ts = require('typescript');
const { lastJsonResultLine } = require('./backend-stream');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const registration = file.statements.find((s) => ts.isExpressionStatement(s)
  && ts.isCallExpression(s.expression) && s.expression.expression.getText(file) === 'ipcMain.handle'
  && s.expression.arguments[0].text === 'pull-model');

// Feeds the handler these stdout chunks, then lets the process exit.
async function pull(chunks, code = 0) {
  let handler;
  const proc = new EventEmitter();
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  const events = [];
  const completedPulls = new Map();
  vm.runInNewContext(registration.getText(file), {
    ipcMain: { handle: (_name, fn) => { handler = fn; } },
    spawn: () => proc, getBackendPath: () => '/synthetic/backend', getBackendCwd: () => '/synthetic',
    activePulls: new Map(), completedPulls, activeProcs: new Map(), cancelledPulls: new Set(),
    lastJsonResultLine, sendDebugLog: () => {},
    mainWindow: { isDestroyed: () => false, webContents: { send: (name, data) => events.push([name, data]) } },
  });
  const promise = handler({}, 'synthetic-model');
  for (const chunk of chunks) proc.stdout.emit('data', Buffer.from(chunk));
  proc.emit('close', code, null);
  const result = await promise;
  const complete = events.find(([name]) => name === 'model-pull-complete')[1];
  return { result, complete, stored: completedPulls.get('synthetic-model') };
}

const FAILURE = '{"success": false, "error": "pull model manifest: file does not exist"}';
const SUCCESS = '{"success": true, "model": "synthetic-model"}';

for (const [name, chunks] of [
  ['on its own', ['pulling manifest\n', `${FAILURE}\n`]],
  ['in one chunk with progress', [`pulling manifest\n${FAILURE}\n`]],
  ['in one chunk with progress, CRLF', [`pulling manifest\r\n${FAILURE}\r\n`]],
  ['split across two chunks', ['pulling manifest\n', FAILURE.slice(0, 20), `${FAILURE.slice(20)}\n`]],
]) {
  test(`a failure result ${name} is reported as a failure`, async () => {
    const { result, complete, stored } = await pull(chunks);
    const error = 'pull model manifest: file does not exist';
    assert.equal(result.success, false);
    assert.equal(result.error, error);
    assert.equal(complete.success, false);
    assert.equal(complete.error, error);
    assert.equal(stored.success, false);
  });
}

test('an exit without any result line is not a success', async () => {
  const { result, complete, stored } = await pull(['pulling manifest\n']);
  assert.equal(result.success, false);
  assert.equal(result.error, 'The download ended without a result');
  assert.equal(complete.success, false);
  assert.equal(stored.success, false);
});

// Only a real true counts: a string or a number from a changed CLI is not a
// finished download.
for (const value of ['"true"', '1', '"yes"']) {
  test(`a result with success: ${value} is not a success`, async () => {
    const { result, complete, stored } = await pull(['pulling manifest\n', `{"success": ${value}}\n`]);
    assert.equal(result.success, false);
    assert.equal(complete.success, false);
    assert.equal(stored.success, false);
  });
}

test('a non-zero exit is a failure', async () => {
  const { result } = await pull(['pulling manifest\n'], 1);
  assert.equal(result.success, false);
  assert.equal(result.error, 'Process exited with code 1');
});

for (const [name, chunks] of [
  ['on its own', ['success\n', `${SUCCESS}\n`]],
  ['in one chunk with progress, CRLF', [`success\r\n${SUCCESS}\r\n`]],
  ['split across two chunks', ['success\n', SUCCESS.slice(0, 20), `${SUCCESS.slice(20)}\n`]],
]) {
  test(`a success result ${name} is reported as a success`, async () => {
    const { result, complete, stored } = await pull(chunks);
    assert.equal(result.success, true);
    assert.equal(complete.success, true);
    assert.equal(stored.success, true);
  });
}
