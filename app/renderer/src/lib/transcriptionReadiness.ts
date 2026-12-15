import type {
  GetTranscriptionEngineResponse,
  ListWhisperModelsResponse,
  ParakeetStatusResponse,
} from '@/lib/ipc';
import { ipc } from '@/lib/ipc';

/**
 * Whether the selected speech-to-text engine can transcribe, and if not, what
 * onboarding has to download.
 *
 * Readiness follows the engine in config.json, not "any model on disk": an
 * installed Parakeet model does not make the app ready while Whisper is the
 * selected engine, because recordings are transcribed by the selected one.
 * The cloud engine needs no local model, so it keeps the old rule (any local
 * model counts) and onboarding behaves as before for it. When the engine
 * cannot be read the old rule applies as well, so a failed lookup never sends
 * a working install back through setup.
 */
export type TranscriptionReadiness =
  | { ready: true }
  | { ready: false; install: 'parakeet' }
  | { ready: false; install: 'whisper'; model: string };

export interface TranscriptionReadinessInput {
  engine: GetTranscriptionEngineResponse | null;
  parakeet: ParakeetStatusResponse | null;
  whisper: ListWhisperModelsResponse | null;
}

function anyWhisperInstalled(whisper: ListWhisperModelsResponse | null): boolean {
  return (
    whisper?.success === true &&
    Object.values(whisper.supported_models ?? {}).some((m) => m?.installed === true)
  );
}

export function transcriptionReadiness({
  engine,
  parakeet,
  whisper,
}: TranscriptionReadinessInput): TranscriptionReadiness {
  const parakeetInstalled = parakeet?.success === true && parakeet.installed === true;
  const selected = engine?.success === true ? engine.engine : null;

  if (selected === 'whisper' && whisper?.success === true && whisper.current_model) {
    const model = whisper.current_model;
    if (whisper.supported_models?.[model]?.installed === true) return { ready: true };
    return { ready: false, install: 'whisper', model };
  }
  if (selected === 'parakeet' && parakeet?.success === true) {
    return parakeetInstalled ? { ready: true } : { ready: false, install: 'parakeet' };
  }
  // Cloud engine, or the engine or its model list could not be read.
  if (parakeetInstalled || anyWhisperInstalled(whisper)) return { ready: true };
  return { ready: false, install: 'parakeet' };
}

/** Reads the three inputs over IPC. A failed call counts as unknown. */
export async function checkTranscriptionReadiness(): Promise<TranscriptionReadiness> {
  const settle = <T,>(p: Promise<T>) => p.catch(() => null);
  const [engine, parakeet, whisper] = await Promise.all([
    settle(ipc().transcriptionEngine.get()),
    settle(ipc().parakeetModels.status()),
    settle(ipc().whisperModels.list()),
  ]);
  if (parakeet === null && whisper === null) {
    throw new Error('Could not read the installed transcription models');
  }
  return transcriptionReadiness({ engine, parakeet, whisper });
}
