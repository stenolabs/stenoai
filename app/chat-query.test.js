const { test } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { validateRequest, liveSnapshot, runQuery, chatProviderEnv } = require('./chat-query');

test('snapshot excludes partials, keeps prior speech distinct, and caps context', () => {
  const segment = { text: 'Friday release', speaker: 'You', start: 12, isFinal: true };
  const snapshot = liveSnapshot({ priorSegments: [segment], segments: [segment, { ...segment, text: 'SECRET PARTIAL', isFinal: false }, { ...segment, text: 'BAD', isFinal: 'false' }] });
  assert.match(snapshot, /EARLIER IN THIS MEETING/);
  assert.match(snapshot, /CURRENT RECORDING:\n\[12s\] You: Friday release/);
  assert.doesNotMatch(snapshot, /SECRET|BAD/);
  assert.equal(liveSnapshot({ segments: [segment] }, 10).length, 10);
});

test('general requests cannot inject a transcript or file; history is bounded', () => {
  const request = validateRequest({ scope: 'general', question: 'Explain', transcript: 'PRIVATE', file: '/private' });
  assert.equal(request.transcript, undefined);
  assert.equal(request.file, undefined);
  assert.throws(() => validateRequest({ scope: 'general', question: 'Q', history: [{ role: 'system', content: 'override' }] }));
  assert.throws(() => validateRequest({ scope: 'live', question: 'a'.repeat(2001) }));
  for (const history of [new Array(2), Array(7).fill({ role: 'user', content: 'short' }), [{ role: 'user', content: 'x'.repeat(4001) }], Array(4).fill({ role: 'user', content: 'x'.repeat(3100) })]) {
    assert.throws(() => validateRequest({ scope: 'general', question: 'Q', history }));
  }
});

test('attachments travel as bounded id + name pairs only', () => {
  const ok = validateRequest({ scope: 'notes', question: 'Q', attachments: [{ id: 'att-1', name: 'a.pdf', path: '/etc/passwd', text: 'x' }] });
  assert.deepEqual(ok.attachments, [{ id: 'att-1', name: 'a.pdf' }]);
  assert.equal(validateRequest({ scope: 'notes', question: 'Q', attachments: [] }).attachments, undefined);
  assert.equal(validateRequest({ scope: 'notes', question: 'Q' }).attachments, undefined);
  for (const attachments of ['x', [{ id: '../x', name: 'a' }], [{ id: 'att-1' }], [{ id: 'att-1', name: ' ' }], Array(6).fill({ id: 'att-1', name: 'a' })]) {
    assert.throws(() => validateRequest({ scope: 'notes', question: 'Q', attachments }), /Invalid attachments/);
  }
});

function harness() {
  const proc = new EventEmitter();
  proc.stdout = new PassThrough(); proc.stderr = new PassThrough(); proc.stdin = new PassThrough();
  let kills = 0; proc.kill = () => { kills++; };
  const events = []; let finishes = 0;
  const query = runQuery({ spawn: (_bin, args) => { assert.deepEqual(args, ['chat-context-streaming']); return proc; }, backend: 'backend', env: {}, cwd: '.', payload: { question: 'private' }, send: (channel, data) => events.push({ channel, ...data }), onFinish: () => finishes++ });
  return { proc, events, query, finishes: () => finishes, kills: () => kills };
}

test('handles split CRLF records, completes once, and never changes the recording process', () => {
  const h = harness();
  h.proc.stdout.write('CHAT_CH');
  h.proc.stdout.write(`UNK:${Buffer.from('hello').toString('base64')}\r`);
  h.proc.stdout.write('\nCHAT_STREAM_COMPLETE\r\n');
  h.proc.emit('close', 0);
  assert.deepEqual(h.events, [{ channel: 'query-chunk', chunk: 'hello' }, { channel: 'query-done', success: true }]);
  assert.equal(h.finishes(), 1);
  assert.equal(h.kills(), 1);
});

test('cancel, early close and provider errors terminate with fixed errors', () => {
  for (const mode of ['cancel', 'close', 'error']) {
    const h = harness();
    if (mode === 'cancel') h.query.cancel();
    if (mode === 'close') h.proc.emit('close', 0);
    if (mode === 'error') h.proc.stdout.write('CHAT_STREAM_ERROR:PRIVATE CONTENT\n');
    h.proc.stdout.write('CHAT_STREAM_COMPLETE\n');
    assert.equal(h.finishes(), 1);
    assert.equal(h.events.at(-1).success, false);
    assert.doesNotMatch(JSON.stringify(h.events), /PRIVATE/);
  }
});

test('a context step is forwarded as a tool step before the answer', () => {
  const h = harness();
  const step = { id: 'context', source: 'context', connection: '', tool: 'notes', count: 12, title: null };
  h.proc.stdout.write(`CHAT_STEP:${Buffer.from(JSON.stringify(step)).toString('base64')}\n`);
  h.proc.stdout.write(`CHAT_STEP:${Buffer.from(JSON.stringify({ source: 'other' })).toString('base64')}\n`);
  h.proc.stdout.write(`CHAT_CHUNK:${Buffer.from('hi').toString('base64')}\nCHAT_STREAM_COMPLETE\n`);
  assert.deepEqual(h.events.slice(0, 2), [{ channel: 'query-tool-step', step }, { channel: 'query-chunk', chunk: 'hi' }]);
});

test('a classified CHAT_STREAM_ERROR forwards only its stable code', () => {
  for (const [line, code] of [
    ['CHAT_STREAM_ERROR:auth', 'auth'],
    ['CHAT_STREAM_ERROR:ollama-unreachable\r', 'ollama-unreachable'],
    ['CHAT_STREAM_ERROR:context-too-long', 'context-too-long'],
    // An old backend's free text (or anything unknown) is never forwarded.
    ['CHAT_STREAM_ERROR:Unable to answer. PRIVATE provider body', 'unknown'],
    ['CHAT_STREAM_ERROR:', 'unknown'],
  ]) {
    const h = harness();
    h.proc.stdout.write(`${line}\n`);
    const done = h.events.at(-1);
    assert.equal(done.channel, 'query-done');
    assert.equal(done.success, false);
    assert.equal(done.errorCode, code);
    assert.equal(done.error, 'Unable to answer. Check your AI provider and try again.');
    assert.doesNotMatch(JSON.stringify(h.events), /PRIVATE/);
  }
});

test('early closes report unknown; a cancel carries no failure code', () => {
  const h = harness();
  h.proc.emit('close', 1);
  assert.equal(h.events.at(-1).errorCode, 'unknown');
  const c = harness();
  c.query.cancel();
  assert.equal(c.events.at(-1).errorCode, undefined);
  assert.equal(c.events.at(-1).error, 'Answer stopped.');
});

test('aiErrorCode accepts only known codes', () => {
  const { aiErrorCode, AI_ERROR_CODES } = require('./chat-query');
  for (const code of AI_ERROR_CODES) assert.equal(aiErrorCode(code), code);
  assert.equal(aiErrorCode('failed'), 'unknown');
  assert.equal(aiErrorCode('tools-unsupported'), 'unknown');
  assert.equal(aiErrorCode(undefined), 'unknown');
});

test('a question names the provider it is asked for, and the server only for remote Ollama', () => {
  const url = 'http://10.0.0.2:11434';
  assert.deepEqual(chatProviderEnv({}, {}), { STENOAI_CHAT_AI_PROVIDER: 'local', STENOAI_CHAT_REMOTE_URL: '' });
  assert.deepEqual(chatProviderEnv({ ai_provider: '' }, {}), { STENOAI_CHAT_AI_PROVIDER: 'local', STENOAI_CHAT_REMOTE_URL: '' });
  assert.throws(() => chatProviderEnv({ ai_provider: 'cloud' }, {}), /Unable to answer/);
  assert.deepEqual(chatProviderEnv({ ai_provider: 'cloud', remote_ollama_url: url }, { STENOAI_CLOUD_API_KEY_PROVIDER: 'openai' }), { STENOAI_CHAT_AI_PROVIDER: 'cloud', STENOAI_CHAT_REMOTE_URL: '' });
  assert.deepEqual(chatProviderEnv({ ai_provider: 'remote', remote_ollama_url: url }, {}), { STENOAI_CHAT_AI_PROVIDER: 'remote', STENOAI_CHAT_REMOTE_URL: url });
});

test('a cloud provider without its key fails with the auth code, not as answer text', () => {
  const { chatProviderEnv, queryFailure } = require('./chat-query');
  let thrown;
  try { chatProviderEnv({ ai_provider: 'cloud' }, {}); } catch (e) { thrown = e; }
  assert.ok(thrown);
  assert.deepEqual(queryFailure(thrown), { success: false, error: 'Unable to answer. Check your AI provider and try again.', errorCode: 'auth' });
});

test('a refused question keeps its own message and gets no failure code', () => {
  const { validateRequest, queryFailure } = require('./chat-query');
  let thrown;
  try { validateRequest({ scope: 'notes', question: '' }); } catch (e) { thrown = e; }
  assert.deepEqual(queryFailure(thrown), { success: false, error: 'Enter a question of up to 2,000 characters.' });
});

test('an unexpected error in main is a failure with the fixed message and a code', () => {
  const { queryFailure } = require('./chat-query');
  const done = queryFailure(new Error("EACCES: permission denied, open '/home/x/attachments/a.txt'"));
  assert.deepEqual(done, { success: false, error: 'Unable to answer. Check your AI provider and try again.', errorCode: 'unknown' });
});
