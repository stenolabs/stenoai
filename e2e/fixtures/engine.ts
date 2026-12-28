import type { Page } from '@playwright/test';

/**
 * Transcription-engine selection for T2 specs that run the real pipeline.
 *
 * parakeet locally (the Mac-divergent path), whisper.cpp in CI — GitHub-hosted
 * macOS runners have no Metal GPU, so parakeet-mlx can't load there. Set via
 * STENOAI_E2E_ENGINE so the specs are unchanged either way.
 *
 * The model must already be installed: the transcriber AUTO-DOWNLOADS a missing
 * model (1.6 GB for whisper) on first use, so a spec that runs without the model
 * present would silently pull weights mid-test. isEngineModelReady() lets specs
 * skip instead; CI installs the model before the model-bearing job.
 *
 * A model name the backend does not know is a different case: that is drift
 * between this file and src/whisper_models.py, not a missing download, so
 * selectEngine() and isEngineModelReady() throw instead of skipping.
 */
export const E2E_ENGINE: 'parakeet' | 'whisper' =
  process.env.STENOAI_E2E_ENGINE === 'whisper' ? 'whisper' : 'parakeet';
// The only main model in SUPPORTED_WHISPER_MODELS (src/whisper_models.py). The
// t2-pipeline-macos job pulls and caches the same name; tests/test_e2e_whisper_model.py
// keeps the three in step.
export const WHISPER_MODEL = 'large-v3-turbo';

/**
 * Multiplier for the transcription waits of the @pipeline specs. On the
 * GPU-less 3-vCPU macOS runner the backend runs large-v3-turbo on one thread
 * (cpu_count() - 2), and each channel costs two full encoder passes (language
 * detection, then transcription): about 43 s each on one modern x86 core
 * without BLAS, so ~90 s for a mono file and ~175 s for the stereo
 * diarization spec, against waits sized for Parakeet. Only the time budget
 * grows; no expectation changes.
 */
export const ENGINE_TIME_FACTOR = E2E_ENGINE === 'whisper' ? 3 : 1;

type EngineWindow = Window & {
  stenoai: {
    parakeetModels: { status: () => Promise<{ installed?: boolean; success?: boolean; error?: string }> };
    whisperModels: {
      list: () => Promise<{ supported_models?: Record<string, { installed?: boolean }>; error?: string }>;
      set: (name: string) => Promise<{ success?: boolean; error?: string }>;
    };
    transcriptionEngine: { set: (engine: string) => Promise<{ success?: boolean; error?: string }> };
  };
};

/** Select the engine in the per-test config (the backend reads it at process
 *  time). For whisper, also pin WHISPER_MODEL; a refusal means the name has
 *  drifted from the backend registry, so it fails the test. */
export async function selectEngine(page: Page): Promise<void> {
  const engineRes = await page.evaluate(
    (e) => (window as EngineWindow).stenoai.transcriptionEngine.set(e),
    E2E_ENGINE,
  );
  if (engineRes?.success !== true) {
    throw new Error(`e2e engine '${E2E_ENGINE}' was not set: ${engineRes?.error ?? 'no error given'}`);
  }
  if (E2E_ENGINE === 'whisper') {
    const res = await page.evaluate(
      (m) => (window as EngineWindow).stenoai.whisperModels.set(m),
      WHISPER_MODEL,
    );
    if (res?.success !== true) {
      throw new Error(`e2e WHISPER_MODEL '${WHISPER_MODEL}' was refused by the backend: ${res.error ?? 'no error given'}`);
    }
  }
}

/** Whether the active engine's model is installed (no auto-download). Throws when
 *  the backend does not list WHISPER_MODEL at all, so drift fails instead of
 *  reading as "not installed" and skipping. */
export async function isEngineModelReady(page: Page): Promise<boolean> {
  if (E2E_ENGINE === 'whisper') {
    const res = await page.evaluate(async () => (window as EngineWindow).stenoai.whisperModels.list());
    const models = res?.supported_models;
    if (!models) {
      throw new Error(`list-whisper-models failed: ${res?.error ?? 'no supported_models in the reply'}`);
    }
    if (!(WHISPER_MODEL in models)) {
      throw new Error(
        `e2e WHISPER_MODEL '${WHISPER_MODEL}' is not a backend Whisper model (known: ${Object.keys(models).join(', ')})`,
      );
    }
    return models[WHISPER_MODEL]?.installed === true;
  }
  const status = await page.evaluate(async () => (window as EngineWindow).stenoai.parakeetModels.status());
  if (status?.success === false) {
    throw new Error(`parakeet-status failed: ${status.error ?? 'no error given'}`);
  }
  return status?.installed === true;
}
