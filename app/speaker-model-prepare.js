'use strict';

const { createModelPreparer } = require('./model-prepare');
const { parseSpeakerModelStatusOutput } = require('./speaker-model-status');

/**
 * Runs `prepare-speaker-models` and relays its SPEAKER_MODELS_PROGRESS lines
 * through `onProgress` ({ percent, phase }). `engine` (a validated engine name,
 * or omitted for the saved setting) picks whose models to download. Only one
 * download runs at a time, because every engine also writes the shared
 * embedding models: a second call for the same engine while one is in flight
 * (onboarding and Settings both offer the download) shares its promise, and a
 * call for a different engine waits for it to finish.
 */
function createSpeakerModelPreparer(deps) {
  return createModelPreparer({
    ...deps,
    command: 'prepare-speaker-models',
    keyFlag: '--engine',
    progressPrefix: 'SPEAKER_MODELS_PROGRESS:',
    parse: parseSpeakerModelStatusOutput,
    failed: { success: false, ready: false, error: 'Speaker diarization model setup failed' },
    unavailable: {
      success: false,
      ready: false,
      error: 'Speaker diarization is unavailable on this system',
    },
  });
}

module.exports = { createSpeakerModelPreparer };
