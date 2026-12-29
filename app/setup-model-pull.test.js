'use strict';
// The setup wizard waits for 'setup-ollama-and-model' to answer, so every way
// the model download can stop has to settle it (main.js). Runs main.js's own
// handler, extracted from the source. The download goes over Node's real http to
// a local server, so a dropped connection raises the events it really raises.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const setup = file.statements.find((s) => ts.isExpressionStatement(s)
  && ts.isCallExpression(s.expression) && s.expression.expression.getText(file) === 'ipcMain.handle'
  && s.expression.arguments[0].text === 'setup-ollama-and-model');

// Runs the handler against an Ollama whose /api/pull answer is written by
// `pull`. Returns what the wizard would get, or 'still waiting'.
async function run(t, pull) {
  const server = http.createServer((req, res) => pull(res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const fakeHttp = {
    // Ollama is already up, so nothing is spawned.
    get(url, _options, callback) {
      callback({ statusCode: 200, resume() {}, on() {} });
      return { on() {}, destroy() {} };
    },
    request: (options, callback) => http.request({ ...options, port: server.address().port }, callback),
  };
  const events = [];
  let handler;
  vm.runInNewContext(setup.getText(file), {
    ipcMain: { handle: (_name, f) => { handler = f; } },
    require: (name) => (name === 'http' ? fakeHttp : require(name)),
    process: { platform: 'linux' },
    mainWindow: null,
    DEFAULT_AI_MODEL: 'some-model',
    runPythonScript: async (_script, [command]) => {
      if (command === 'get-ai-provider') return '{"ai_provider":"local"}';
      if (command === 'list-models') return '{}';
      // set-model takes a while, so the response closes before it is done.
      await new Promise((resolve) => setTimeout(resolve, 50));
      return '';
    },
    findOllamaExecutable: async () => '/bundled/ollama',
    resolveSetupModel: () => ({ installed: null }),
    trackEvent: (name) => events.push(name),
    sendDebugLog() {},
    setTimeout,
  });
  let timer;
  const result = await Promise.race([
    handler(),
    new Promise((resolve) => { timer = setTimeout(resolve, 2000, 'still waiting'); }),
  ]);
  clearTimeout(timer);
  return { result: result === 'still waiting' ? result : { ...result }, events };
}

const line = (record) => `${JSON.stringify(record)}\n`;
const progress = line({ status: 'pulling sha256:abcd', digest: 'sha256:abcd', total: 100, completed: 42 });
const failed = (details) => ({
  result: { success: false, error: 'Failed to download AI model', details },
  events: ['setup_failed'],
});
const ready = {
  result: { success: true, message: 'Ollama and AI model ready' },
  events: ['setup_completed'],
};

test('a connection dropped mid-download fails the setup', async (t) => {
  const outcome = await run(t, (res) => res.write(progress, () => res.socket.destroy()));
  assert.deepEqual(outcome, failed('The connection closed before the download finished'));
});

test('an answer that ends without the success line is not a finished download', async (t) => {
  const outcome = await run(t, (res) => res.end(progress));
  assert.deepEqual(outcome, failed('The download ended before it was complete'));
});

for (const [name, last] of [
  ['with', line({ status: 'success' })],
  ['without a trailing newline after', JSON.stringify({ status: 'success' })],
]) {
  test(`a download ${name} the success line succeeds`, async (t) => {
    assert.deepEqual(await run(t, (res) => res.end(progress + last)), ready);
  });
}
