'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  isLiveAsrBackend,
  resolveLiveAsrBackend,
  parseLiveAsrStatusOutput,
  createLiveAsrModelPreparer,
} = require('./live-asr-backend');

test('allowlist accepts known backends and gates the macOS-only one', () => {
  assert.equal(isLiveAsrBackend('off', 'win32'), true);
  assert.equal(isLiveAsrBackend('parakeet', 'linux'), true);
  assert.equal(isLiveAsrBackend('fluidaudio-parakeet', 'darwin'), true);
  assert.equal(isLiveAsrBackend('fluidaudio-parakeet', 'win32'), false);
  for (const bad of ['whisper', '', '--help', null, undefined, 1, ['parakeet']]) {
    assert.equal(isLiveAsrBackend(bad, 'darwin'), false, String(bad));
  }
});

test('resolves the stored backend, independent of the batch engine', () => {
  assert.equal(
    resolveLiveAsrBackend({ transcription_engine: 'whisper', live_asr_backend: 'parakeet' }, 'darwin'),
    'parakeet',
  );
  assert.equal(
    resolveLiveAsrBackend({ transcription_engine: 'parakeet', live_asr_backend: 'off' }, 'darwin'),
    'off',
  );
  assert.equal(
    resolveLiveAsrBackend({ live_asr_backend: 'fluidaudio-parakeet' }, 'darwin'),
    'fluidaudio-parakeet',
  );
});

test('a config without the key follows the pre-split rule', () => {
  assert.equal(resolveLiveAsrBackend(null, 'darwin'), 'parakeet');
  // An existing config without an engine is an old install: Python migrates
  // it to Whisper, so live stays off.
  assert.equal(resolveLiveAsrBackend({}, 'darwin'), 'off');
  assert.equal(resolveLiveAsrBackend({ transcription_engine: 'parakeet' }, 'darwin'), 'parakeet');
  assert.equal(resolveLiveAsrBackend({ transcription_engine: 'whisper' }, 'darwin'), 'off');
  assert.equal(resolveLiveAsrBackend({ transcription_engine: 'openai-asr' }, 'darwin'), 'off');
});

test('invalid values re-seed from the batch engine; macOS-only values fall back off-darwin', () => {
  assert.equal(resolveLiveAsrBackend({ live_asr_backend: 'bogus' }, 'darwin'), 'off');
  assert.equal(
    resolveLiveAsrBackend({ live_asr_backend: 'bogus', transcription_engine: 'parakeet' }, 'darwin'),
    'parakeet',
  );
  assert.equal(resolveLiveAsrBackend({ live_asr_backend: 'fluidaudio-parakeet' }, 'win32'), 'parakeet');
});

test('parses the last valid status line and drops cache paths', () => {
  const payload = {
    success: true,
    ready: false,
    backend: 'fluidaudio-parakeet',
    cache_directory: '/Users/someone/Library/Application Support/stenoai/models/asr/parakeet-v3',
    required_models: ['a'],
    missing_models: ['a'],
  };
  const output = `E5RT noise\n{"not":"a status"}\n${JSON.stringify(payload)}\n`;
  assert.deepEqual(parseLiveAsrStatusOutput(output), {
    success: true,
    ready: false,
    backend: 'fluidaudio-parakeet',
  });
});

test('a failed status is never ready and keeps its error', () => {
  const output = JSON.stringify({ success: false, ready: true, error: 'sidecar missing' });
  assert.deepEqual(parseLiveAsrStatusOutput(output), {
    success: false,
    ready: false,
    error: 'sidecar missing',
  });
});

test('rejects output without a status', () => {
  assert.throws(() => parseLiveAsrStatusOutput('nothing here'));
  assert.throws(() => parseLiveAsrStatusOutput(undefined));
});

test('the live model download streams progress and returns the parsed status', async () => {
  const { EventEmitter } = require('node:events');
  const { makeLineReader } = require('./backend-stream');
  const procs = [];
  const progress = [];
  const prepare = createLiveAsrModelPreparer({
    platform: 'win32', // never short-circuits: the parakeet backend runs everywhere
    makeLineReader,
    getBackendPath: () => '/synthetic/backend',
    getBackendCwd: () => '/synthetic',
    spawn: (_bin, args) => {
      const proc = new EventEmitter();
      proc.args = args;
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      procs.push(proc);
      return proc;
    },
    onProgress: (event) => progress.push(event),
  });

  const first = prepare('fluidaudio-parakeet');
  const second = prepare('fluidaudio-parakeet');
  assert.equal(procs.length, 1);
  assert.deepEqual(procs[0].args, ['prepare-live-asr-models', '--backend', 'fluidaudio-parakeet']);
  procs[0].stdout.emit('data', Buffer.from(
    'LIVE_ASR_MODEL_PROGRESS:{"percent": 37, "phase": "downloading"}\n'
    + 'SPEAKER_MODELS_PROGRESS:{"percent": 90, "phase": "downloading"}\n'
    + '{"success": true, "ready": true, "backend": "fluidaudio-parakeet", "cache_directory": "/x"}\n',
  ));
  procs[0].emit('close', 0);
  assert.deepEqual(await first, { success: true, ready: true, backend: 'fluidaudio-parakeet' });
  assert.equal(await second, await first);
  assert.deepEqual(progress, [{ percent: 37, phase: 'downloading' }]);

  const failed = prepare('fluidaudio-parakeet');
  procs[1].stdout.emit('data', Buffer.from('Traceback: boom\n'));
  procs[1].emit('close', 1);
  assert.deepEqual(await failed, {
    success: false, ready: false, error: 'Live transcription model setup failed',
  });
});
