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

async function run(lines, { raw, breakOff, status = 200, detail = '', signedIn = true, textReads } = {}) {
  let handler;
  const sent = [];
  const body = raw ?? lines.map((l) => `${JSON.stringify(l)}\n`).join('');
  const sandbox = {
    Map, JSON, TextDecoder, AbortController, Promise, Error,
    ...require('./chat-query'),
    ipcMain: { on: (_name, fn) => { handler = fn; } },
    loadOrgSession: () => (signedIn ? { adapterUrl: 'https://a', token: 't' } : null),
    sameOrgSession: () => false,
    clearOrgSession: () => {},
    restorePreAdapterProvider: async () => {},
    net: {
      fetch: async () => {
        let given = false;
        return {
          ok: status < 400,
          status,
          text: async () => { if (textReads) textReads.count++; return detail; },
          body: {
            getReader: () => ({
              cancel: async () => {},
              read: async () => {
                if (!given) { given = true; return { done: false, value: Buffer.from(body) }; }
                if (breakOff) throw new Error('net::ERR_CONNECTION_RESET');
                return { done: true };
              },
            }),
          },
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

test('a connection that breaks off mid-answer is a network failure without its raw text', async () => {
  const sent = await run([{ type: 'chunk', text: 'Hal' }], { breakOff: true });
  const done = sent.at(-1);
  assert.equal(done.success, false);
  assert.equal(done.errorCode, 'network');
  assert.equal(done.error, 'The answer was cut off. Please try again.');
});

test('a last "done" line without its newline still ends the answer when the connection then breaks', async () => {
  const sent = await run([], { raw: `${JSON.stringify({ type: 'chunk', text: 'Hallo' })}\n${JSON.stringify({ type: 'done' })}`, breakOff: true });
  assert.deepEqual(sent.map((e) => e.chunk).filter(Boolean), ['Hallo']);
  assert.equal(sent.at(-1).success, true);
});

test('a last "done" line without its newline still ends the answer', async () => {
  const sent = await run([], { raw: `${JSON.stringify({ type: 'chunk', text: 'Hallo' })}\n${JSON.stringify({ type: 'done' })}` });
  assert.deepEqual(sent.map((e) => e.chunk).filter(Boolean), ['Hallo']);
  assert.equal(sent.at(-1).success, true);
});

test('a connection that breaks off after "done" keeps the answer', async () => {
  const sent = await run([{ type: 'chunk', text: 'Hallo' }, { type: 'done' }], { breakOff: true });
  assert.equal(sent.at(-1).success, true);
});

// The chat shows a failure with a code as a fixed notice; one without a code
// would print the adapter's text as if it were the answer.
const FIXED = 'Unable to answer. Check your AI provider and try again.';

test('an error line is a failure with a code, not answer text', async () => {
  const sent = await run([{ type: 'chunk', text: 'Hal' }, { type: 'error', error: 'upstream said: secret detail' }, { type: 'done' }]);
  assert.deepEqual(sent.at(-1), { channel: 'query-done', queryId: 's1', success: false, error: FIXED, errorCode: 'unknown' });
});

test('an error line that names a known code keeps it', async () => {
  const sent = await run([{ type: 'error', error: 'over quota', code: 'quota' }, { type: 'done' }]);
  assert.equal(sent.at(-1).errorCode, 'quota');
});

test('an HTTP failure of the adapter has a code and none of its text', async () => {
  for (const [status, code] of [[401, 'auth'], [403, 'auth'], [402, 'quota'], [429, 'rate-limit'], [503, 'rate-limit'],
    [413, 'context-too-long'], [504, 'timeout'], [500, 'unknown'], [404, 'unknown']]) {
    const textReads = { count: 0 };
    const sent = await run([], { status, detail: 'adapter detail', textReads });
    assert.deepEqual(sent.at(-1), { channel: 'query-done', queryId: 's1', success: false, error: FIXED, errorCode: code }, `HTTP ${status}`);
    assert.equal(textReads.count, 0, `the body of HTTP ${status} is not read as text`);
  }
});

test('a chat without an org session is an auth failure', async () => {
  const sent = await run([], { signedIn: false });
  assert.deepEqual(sent.at(-1), { channel: 'query-done', queryId: 's1', success: false, error: FIXED, errorCode: 'auth' });
});

test('an adapter cannot point the person at the local Ollama or a model download', async () => {
  for (const code of ['ollama-unreachable', 'model-missing']) {
    const sent = await run([{ type: 'error', code }, { type: 'done' }]);
    assert.equal(sent.at(-1).errorCode, 'unknown', code);
  }
});

test('an error line keeps its code when the connection then breaks', async () => {
  for (const raw of [`${JSON.stringify({ type: 'error', code: 'quota' })}\n`, JSON.stringify({ type: 'error', code: 'quota' })]) {
    const sent = await run([], { raw, breakOff: true });
    assert.deepEqual(sent.at(-1), { channel: 'query-done', queryId: 's1', success: false, error: FIXED, errorCode: 'quota' });
  }
});
