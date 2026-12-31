'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { install } = require('./e2e-mock-ipc');

function mockAsr(env = {}) {
  const handlers = {};
  const ipcMain = { on() {}, handle(channel, fn) { handlers[channel] = fn; } };
  const previous = Object.entries(env).map(([name, value]) => {
    const saved = process.env[name];
    process.env[name] = value;
    return [name, saved];
  });
  try {
    install({ ipcMain });
  } finally {
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
  for (const channel of ['get-openai-asr-config', 'set-openai-asr-config', 'set-openai-asr-key',
    'get-transcription-engine', 'set-transcription-engine', 'list-whisper-models']) {
    ipcMain.handle(channel, () => assert.fail('Unexpected backend call'));
  }
  return {
    setup: global.__setupSpeech,
    engine: () => handlers['get-transcription-engine']({}),
    models: () => handlers['list-whisper-models']({}),
    select: (engine, model, expectedEngine) => handlers['set-transcription-engine']({}, engine, model, expectedEngine),
    get: () => handlers['get-openai-asr-config']({}),
    set: (config, guard) => handlers['set-openai-asr-config']({}, config, guard),
    setKey: (key, url) => handlers['set-openai-asr-key']({}, key, url),
  };
}

test('a seeded ASR key belongs to the normalized initial endpoint origin', async () => {
  const asr = mockAsr({
    STENOAI_E2E_OAI_ASR_URL: ' https://ASR.EXAMPLE:443/v1/ ',
    STENOAI_E2E_OAI_ASR_KEY_SET: '1',
  });
  assert.deepEqual(await asr.get(), {
    success: true, api_url: 'https://asr.example/v1', api_key_set: true, model: 'whisper-1',
  });
  assert.equal((await asr.set({ api_url: 'https://asr.example/v2' })).api_key_set, true);
  assert.equal((await asr.set({ api_url: 'https://asr.example:8443/v2' })).api_key_set, false);
});

test('disabled and invalid initial endpoints do not seed an ASR key', async () => {
  for (const url of ['', 'bad URL', 'https://asr.example/v1?query=value']) {
    const asr = mockAsr({ STENOAI_E2E_OAI_ASR_URL: url, STENOAI_E2E_OAI_ASR_KEY_SET: '1' });
    assert.deepEqual(await asr.get(), { success: true, api_url: '', api_key_set: false, model: 'whisper-1' });
    assert.equal((await asr.setKey('synthetic-key')).success, false);
    assert.equal((await asr.set({ api_url: 'https://asr.example/v1' })).api_key_set, false);
  }
});

test('invalid model and endpoint pairs leave both ASR fields unchanged', async () => {
  const asr = mockAsr();
  const before = await asr.get();
  for (const model of [null, 42, '', '  ', '--help', 'two words', 'a'.repeat(257)]) {
    const result = await asr.set({ api_url: 'https://other.example/v1', model });
    assert.equal(result.success, false);
    assert.deepEqual(await asr.get(), before);
  }
  assert.equal((await asr.set({ api_url: 'bad URL', model: 'new-model' })).success, false);
  assert.deepEqual(await asr.get(), before);
  assert.equal((await asr.set({ model: '  speech-test  ' })).model, 'speech-test');
});

test('only an empty string clears a saved ASR key and invalid input cannot replace it', async () => {
  const asr = mockAsr();
  assert.equal((await asr.setKey('synthetic-key')).api_key_set, true);
  for (const key of [null, undefined, false, 0, 1, {}, ' ', 'a\nb', 'a'.repeat(4097)]) {
    assert.equal((await asr.setKey(key)).success, false);
    assert.equal((await asr.get()).api_key_set, true);
  }
  assert.equal((await asr.setKey('replacement', 'https://other.example/v1')).success, false);
  assert.equal((await asr.get()).api_key_set, true);
  assert.deepEqual(await asr.setKey(''), { success: true, api_key_set: false });
});

test('only a matching rollback can restore an empty endpoint', async () => {
  const asr = mockAsr();
  const before = await asr.get();
  const disabled = { api_url: '', model: 'whisper-1' };
  assert.equal((await asr.set(disabled)).success, false);
  assert.equal((await asr.set(disabled, {})).success, false);
  const updated = await asr.set({ model: 'second' });
  assert.deepEqual(await asr.set(disabled, before), updated);
  assert.deepEqual(await asr.get(), updated);
  assert.deepEqual(await asr.set(disabled, updated), { ...disabled, success: true, api_key_set: false });
});

test('invalid engine and Whisper pairs leave the previous selection intact', async () => {
  const asr = mockAsr();
  const engine = await asr.engine();
  const model = (await asr.models()).current_model;
  for (const pair of [['unknown'], ['parakeet', 'large-v3-turbo'], ['whisper', 'ivrit-large-v3-turbo'],
    ['whisper', ['large-v3-turbo']], ['whisper', null]]) {
    assert.equal((await asr.select(...pair)).success, false);
    assert.deepEqual(await asr.engine(), engine);
    assert.equal((await asr.models()).current_model, model);
  }
});

test('a held engine write checks the expected selection when it resumes', async () => {
  const asr = mockAsr({ STENOAI_E2E_MOCK_ENGINE: 'parakeet', STENOAI_E2E_MOCK_WHISPER_CURRENT: 'previous-model' });
  assert.equal((await asr.select('whisper', 'large-v3-turbo', null)).success, false);

  asr.setup.holdWrite = true;
  const pending = asr.select('whisper', 'large-v3-turbo', 'parakeet');
  asr.setup.holdWrite = false;
  assert.deepEqual(await asr.select('openai-asr'), { success: true, engine: 'openai-asr' });
  asr.setup.releaseWrite();

  assert.deepEqual(await pending, {
    success: false,
    error: 'Transcription engine changed before saving',
    error_code: 'transcription_engine_changed',
  });
  assert.deepEqual(await asr.engine(), { success: true, engine: 'openai-asr' });
  assert.equal((await asr.models()).current_model, 'previous-model');
  assert.deepEqual(await asr.select('whisper', 'large-v3-turbo', 'openai-asr'), { success: true, engine: 'whisper' });
  assert.equal((await asr.models()).current_model, 'large-v3-turbo');
});
