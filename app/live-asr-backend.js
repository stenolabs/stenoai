'use strict';

const { createModelPreparer } = require('./model-prepare');

// Live (during-recording) transcription backend, set independently of the
// batch transcription engine. Mirrors src.config.VALID_LIVE_ASR_BACKENDS:
//   off                  no live transcript
//   parakeet             src.parakeet (parakeet-mlx on macOS, onnx-asr elsewhere)
//   fluidaudio-parakeet  Parakeet v3 on CoreML via the steno-diarize sidecar, macOS only
const LIVE_ASR_BACKENDS = ['off', 'parakeet', 'fluidaudio-parakeet'];
const MACOS_ONLY_LIVE_ASR_BACKENDS = ['fluidaudio-parakeet'];

// Allowlist check before a value reaches the CLI argv. A macOS-only backend is
// rejected elsewhere so a crafted renderer call can't persist it on Windows.
function isLiveAsrBackend(value, platform = process.platform) {
  if (typeof value !== 'string' || !LIVE_ASR_BACKENDS.includes(value)) return false;
  return platform === 'darwin' || !MACOS_ONLY_LIVE_ASR_BACKENDS.includes(value);
}

// Resolve the backend from a parsed config.json (or null when there is none or
// it is unreadable), matching the Python side so main.js can decide whether to
// spawn the live sidecar without a subprocess:
//   - no/unreadable config: Python runs on its defaults, where live is 'parakeet';
//   - a config whose key is missing or invalid: the old rule (live exactly when
//     the batch engine is Parakeet), the seed Config._migrate_live_asr_backend
//     writes. An existing config without an engine is migrated to Whisper
//     first, so off.
function resolveLiveAsrBackend(cfg, platform = process.platform) {
  if (!cfg || typeof cfg !== 'object') return 'parakeet';
  const value = cfg.live_asr_backend;
  if (!LIVE_ASR_BACKENDS.includes(value)) {
    return cfg.transcription_engine === 'parakeet' ? 'parakeet' : 'off';
  }
  if (MACOS_ONLY_LIVE_ASR_BACKENDS.includes(value) && platform !== 'darwin') return 'parakeet';
  return value;
}

// Parse live-asr-model-status / prepare-live-asr-models output. Model loaders
// may print noise to stdout, so take the last line that is a well-formed status.
// Only the fields the renderer needs are returned; cache paths stay in main.
function parseLiveAsrStatusOutput(stdout) {
  if (typeof stdout !== 'string') {
    throw new Error('live transcription model command produced no valid JSON status');
  }
  for (const rawLine of stdout.split('\n').reverse()) {
    const line = rawLine.trim();
    if (!line.startsWith('{')) continue;
    let payload;
    try {
      payload = JSON.parse(line);
    } catch (_) {
      continue;
    }
    if (!payload || typeof payload.success !== 'boolean' || typeof payload.ready !== 'boolean') {
      continue;
    }
    const status = { success: payload.success, ready: payload.success && payload.ready };
    if (typeof payload.backend === 'string') status.backend = payload.backend;
    if (!payload.success && typeof payload.error === 'string') status.error = payload.error;
    return status;
  }
  throw new Error('live transcription model command produced no valid JSON status');
}

/**
 * Runs `prepare-live-asr-models --backend <backend>` and relays its
 * LIVE_ASR_MODEL_PROGRESS lines through `onProgress` ({ percent, phase }), so
 * the Neural Engine model's download shows a real progress bar. Settings and
 * the live panel's Download share one download per backend. Callers pass only
 * backends isLiveAsrBackend accepted.
 */
function createLiveAsrModelPreparer(deps) {
  return createModelPreparer({
    ...deps,
    command: 'prepare-live-asr-models',
    keyFlag: '--backend',
    progressPrefix: 'LIVE_ASR_MODEL_PROGRESS:',
    parse: parseLiveAsrStatusOutput,
    failed: { success: false, ready: false, error: 'Live transcription model setup failed' },
  });
}

module.exports = {
  LIVE_ASR_BACKENDS,
  isLiveAsrBackend,
  resolveLiveAsrBackend,
  parseLiveAsrStatusOutput,
  createLiveAsrModelPreparer,
};
