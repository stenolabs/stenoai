'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const { createWhisperPullRegistry } = require('./whisper-pull-registry');

function deferred() {
  let resolve;
  const promise = new Promise((r) => { resolve = r; });
  return { promise, resolve };
}

function setup({ engine = 'parakeet' } = {}) {
  const calls = { runPull: [], selectModel: [], useWhisperEngine: 0 };
  const downloads = [];
  const state = { engine };
  const registry = createWhisperPullRegistry({
    runPull: (model, onProgress) => {
      calls.runPull.push(model);
      const d = deferred();
      downloads.push({ ...d, onProgress });
      return d.promise;
    },
    readEngine: async () => state.engine,
    selectModel: async (model) => { calls.selectModel.push(model); },
    useWhisperEngine: async () => { calls.useWhisperEngine += 1; state.engine = 'whisper'; },
  });
  return { registry, calls, downloads, state };
}

test('a selecting pull downloads, then uses the model and the Whisper engine', async () => {
  const { registry, calls, downloads } = setup();
  const result = registry.pull('large-v3-turbo', { select: true, expectEngine: 'parakeet' });
  downloads[0].resolve({ success: true, model: 'large-v3-turbo' });
  assert.deepStrictEqual(await result, { success: true, model: 'large-v3-turbo', selected: true });
  assert.deepStrictEqual(calls.selectModel, ['large-v3-turbo']);
  assert.strictEqual(calls.useWhisperEngine, 1);
});

test('a plain pull only downloads', async () => {
  const { registry, calls, downloads } = setup();
  const result = registry.pull('ivrit-large-v3-turbo');
  downloads[0].resolve({ success: true, model: 'ivrit-large-v3-turbo' });
  assert.deepStrictEqual(await result, { success: true, model: 'ivrit-large-v3-turbo' });
  assert.deepStrictEqual(calls.selectModel, []);
});

test('a second pull joins the running download instead of starting another', async () => {
  const { registry, calls, downloads } = setup();
  const first = registry.pull('large-v3-turbo', { select: true, expectEngine: 'parakeet' });
  const second = registry.pull('large-v3-turbo', { select: true, expectEngine: 'parakeet' });
  assert.strictEqual(first, second);
  downloads[0].resolve({ success: true });
  await first;
  assert.strictEqual(calls.runPull.length, 1);
  assert.strictEqual(calls.selectModel.length, 1);
});

test('join waits for the whole operation, selection included', async () => {
  const { registry, calls, downloads } = setup();
  registry.pull('large-v3-turbo', { select: true, expectEngine: 'parakeet' });
  const joined = registry.join('large-v3-turbo');
  downloads[0].resolve({ success: true });
  const result = await joined;
  assert.strictEqual(result.selected, true);
  assert.strictEqual(calls.useWhisperEngine, 1);
});

test('join never starts a download; right after one ended it reports how', async () => {
  let clock = 1000;
  const calls = [];
  const registry = createWhisperPullRegistry({
    runPull: async (model) => { calls.push(model); return { success: false, error: 'Download failed' }; },
    readEngine: async () => 'parakeet',
    selectModel: async () => {},
    useWhisperEngine: async () => {},
    now: () => clock,
  });
  await registry.pull('large-v3-turbo');
  assert.deepStrictEqual(await registry.join('large-v3-turbo'), { success: false, error: 'Download failed' });
  clock += 61_000;
  const later = await registry.join('large-v3-turbo');
  assert.strictEqual(later.error_code, 'not-running');
  assert.strictEqual(calls.length, 1);
});

test('an unreadable engine never switches to Whisper', async () => {
  const { registry, calls, downloads, state } = setup();
  const result = registry.pull('large-v3-turbo', { select: true, expectEngine: 'parakeet' });
  state.engine = null;
  downloads[0].resolve({ success: true });
  assert.deepStrictEqual(await result, { success: true, selected: false, skipped: 'engine-unknown' });
  assert.deepStrictEqual(calls.selectModel, []);
  assert.strictEqual(calls.useWhisperEngine, 0);
});

test('a request without a known engine baseline never switches', async () => {
  const { registry, calls, downloads } = setup();
  const result = registry.pull('large-v3-turbo', { select: true, expectEngine: null });
  downloads[0].resolve({ success: true });
  assert.strictEqual((await result).skipped, 'engine-unknown');
  assert.strictEqual(calls.useWhisperEngine, 0);
});

test('an engine change while the model is being saved is not overwritten', async () => {
  let engine = 'parakeet';
  let switched = 0;
  const registry = createWhisperPullRegistry({
    runPull: async () => ({ success: true }),
    readEngine: async () => engine,
    selectModel: async () => { engine = 'openai-asr'; },
    useWhisperEngine: async () => { switched += 1; },
  });
  const result = await registry.pull('large-v3-turbo', { select: true, expectEngine: 'parakeet' });
  assert.strictEqual(result.skipped, 'engine-changed');
  assert.strictEqual(switched, 0);
  assert.strictEqual(engine, 'openai-asr');
});

test('a download that throws settles as a failure, not a rejection', async () => {
  const registry = createWhisperPullRegistry({
    runPull: async () => { throw new Error('spawn ENOENT'); },
    readEngine: async () => 'parakeet',
    selectModel: async () => {},
    useWhisperEngine: async () => {},
  });
  assert.deepStrictEqual(await registry.pull('large-v3-turbo'), { success: false, error: 'spawn ENOENT' });
  assert.deepStrictEqual(registry.snapshot(), {});
});

test('the selection is skipped when the engine was changed meanwhile', async () => {
  const { registry, calls, downloads, state } = setup();
  const result = registry.pull('large-v3-turbo', { select: true, expectEngine: 'parakeet' });
  state.engine = 'openai-asr';
  downloads[0].resolve({ success: true });
  assert.deepStrictEqual(await result, { success: true, selected: false, skipped: 'engine-changed' });
  assert.deepStrictEqual(calls.selectModel, []);
  assert.strictEqual(calls.useWhisperEngine, 0);
});

test('a failed download selects nothing', async () => {
  const { registry, calls, downloads } = setup();
  const result = registry.pull('large-v3-turbo', { select: true, expectEngine: 'parakeet' });
  downloads[0].resolve({ success: false, error: 'Download failed' });
  assert.deepStrictEqual(await result, { success: false, error: 'Download failed' });
  assert.deepStrictEqual(calls.selectModel, []);
});

test('a plain pull that a selecting one joins is upgraded to select', async () => {
  const { registry, calls, downloads } = setup();
  const plain = registry.pull('large-v3-turbo');
  registry.pull('large-v3-turbo', { select: true, expectEngine: 'parakeet' });
  downloads[0].resolve({ success: true });
  assert.strictEqual((await plain).selected, true);
  assert.deepStrictEqual(calls.selectModel, ['large-v3-turbo']);
});

test('a failed switch after the download is reported as a failure', async () => {
  const registry = createWhisperPullRegistry({
    runPull: async () => ({ success: true }),
    readEngine: async () => 'parakeet',
    selectModel: async () => { throw new Error('config is read-only'); },
    useWhisperEngine: async () => {},
  });
  const result = await registry.pull('large-v3-turbo', { select: true, expectEngine: 'parakeet' });
  assert.strictEqual(result.success, false);
  assert.strictEqual(result.downloaded, true);
  assert.match(result.error, /config is read-only/);
});

test('snapshot lists running downloads with their last progress line', async () => {
  const { registry, downloads } = setup();
  registry.pull('large-v3-turbo');
  downloads[0].onProgress('Downloading 42%');
  assert.deepStrictEqual(registry.snapshot(), { 'large-v3-turbo': 'Downloading 42%' });
  downloads[0].resolve({ success: true });
  await registry.join('large-v3-turbo');
  assert.deepStrictEqual(registry.snapshot(), {});
});
