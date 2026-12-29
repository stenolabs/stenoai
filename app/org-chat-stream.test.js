'use strict';
// The org chat stream (main.js 'org-chat-stream'): an answer whose stream ends
// before the adapter's "done" line was cut off, not finished.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const pieces = file.statements.filter((s) => {
  const text = s.getText(file);
  return (ts.isExpressionStatement(s) && text.startsWith("ipcMain.on('org-chat-stream'"))
    || (ts.isVariableStatement(s) && text.startsWith('const orgStreamAborters'));
}).map((s) => s.getText(file));

async function run(lines) {
  let handler;
  const sent = [];
  const body = lines.map((l) => `${JSON.stringify(l)}\n`).join('');
  const sandbox = {
    Map, JSON, TextDecoder, AbortController, Promise, Error,
    ipcMain: { on: (_name, fn) => { handler = fn; } },
    loadOrgSession: () => ({ adapterUrl: 'https://a', token: 't' }),
    clearOrgSession: () => {},
    restorePreAdapterProvider: async () => {},
    net: {
      fetch: async () => {
        let given = false;
        return {
          ok: true,
          status: 200,
          body: { getReader: () => ({ read: async () => (given ? { done: true } : (given = true, { done: false, value: Buffer.from(body) })) }) },
        };
      },
    },
  };
  vm.runInNewContext(pieces.join('\n'), sandbox);
  const sender = { isDestroyed: () => false, send: (channel, data) => sent.push({ channel, ...data }), once: () => {}, removeListener: () => {} };
  await handler({ sender }, 's1', {});
  return sent;
}

test('a stream that ends with "done" is an answer', async () => {
  const sent = await run([{ type: 'chunk', text: 'Hal' }, { type: 'chunk', text: 'lo' }, { type: 'done' }]);
  assert.deepEqual(sent.at(-1), { channel: 'query-done', queryId: 's1', success: true, error: null });
});

test('a stream that ends without "done" is cut off, not an answer', async () => {
  const sent = await run([{ type: 'chunk', text: 'Hal' }]);
  const done = sent.at(-1);
  assert.equal(done.channel, 'query-done');
  assert.equal(done.success, false);
  assert.equal(done.errorCode, 'network');
});

test('an error line stays a failure', async () => {
  const sent = await run([{ type: 'chunk', text: 'Hal' }, { type: 'error', error: 'quota' }, { type: 'done' }]);
  assert.equal(sent.at(-1).success, false);
});
