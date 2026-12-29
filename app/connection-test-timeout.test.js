'use strict';
// The connection tests in setup and settings (main.js 'test-cloud-api',
// 'test-remote-ollama'). Setup runs them one after another, so one that never
// answers held up every later test: an endpoint that takes the connection and
// says nothing, or an address whose packets go nowhere. They now give up after
// a limit and fail as a network error.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const HANDLERS = ['test-cloud-api', 'test-remote-ollama'];
const pieces = file.statements.filter((s) => {
  const text = s.getText(file);
  return (ts.isExpressionStatement(s) && HANDLERS.some((h) => text.startsWith(`ipcMain.handle('${h}'`)))
    || (ts.isVariableStatement(s) && text.startsWith('const CONNECTION_TEST_TIMEOUT_MS'))
    || (ts.isFunctionDeclaration(s) && s.name?.text === 'connectionTestFailure');
}).map((s) => s.getText(file));

function app(runPythonScript) {
  const handlers = {};
  vm.runInNewContext(pieces.join('\n'), {
    JSON, Error, Object,
    ipcMain: { handle: (name, fn) => { handlers[name] = fn; } },
    sendDebugLog: () => {},
    cloudKeyEnv: () => ({ KEY: 'x' }),
    runPythonScript,
  });
  return handlers;
}

for (const [name, args] of [['test-cloud-api', []], ['test-remote-ollama', ['http://10.255.255.1:11434']]]) {
  test(`${name} gives up after a limit and fails as a network error`, async () => {
    let limit;
    const handlers = app((_script, _args, _silent, _env, _label, timeoutMs) => {
      limit = timeoutMs;
      return Promise.reject(Object.assign(new Error(`Python script did not answer within ${timeoutMs} ms`), { timedOut: true }));
    });
    const result = await handlers[name]({}, ...args);
    assert.ok(limit >= 30_000 && limit <= 60_000, `a limit that leaves a slow provider time (${limit})`);
    assert.equal(result.success, false);
    assert.equal(result.error_code, 'network');
  });

  test(`${name} keeps the backend's own answer`, async () => {
    const handlers = app(async () => '{"success": false, "error": "401 Unauthorized"}');
    assert.deepEqual(await handlers[name]({}, ...args), { success: false, error: '401 Unauthorized' });
  });
}
