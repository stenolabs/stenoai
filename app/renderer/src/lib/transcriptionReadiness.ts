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
 * The cloud engine needs no local model, so it is ready as it stands. When
 * the engine itself cannot be read the old rule applies (any local model
 * counts), so a failed lookup never sends a working install back through
 * setup. When the engine is known but its model status cannot be read,
 * readiness is unknown and TranscriptionStatusError is thrown: guessing
 * would either skip a missing model or download the wrong engine's.
 */
export type TranscriptionReadiness =
  | { ready: true }
  | { ready: false; install: 'parakeet' }
  | {
      ready: false;
      install: 'whisper';
      model: string;
      /** Catalog display name and download size, when the catalog has them. */
      name?: string;
      size?: string;
    };

/** The selected engine is known, but whether its model is installed is not. */
export class TranscriptionStatusError extends Error {
  constructor(message = 'Could not read the installed transcription models') {
    super(message);
    this.name = 'TranscriptionStatusError';
  }
}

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

  if (selected === 'openai-asr') return { ready: true };
  if (selected === 'whisper') {
    if (whisper?.success !== true || !whisper.current_model) throw new TranscriptionStatusError();
    const model = whisper.current_model;
    const entry = whisper.supported_models?.[model];
    if (entry?.installed === true) return { ready: true };
    return {
      ready: false,
      install: 'whisper',
      model,
      ...(entry?.name ? { name: entry.name } : {}),
      ...(entry?.size ? { size: entry.size } : {}),
    };
  }
  if (selected === 'parakeet') {
    if (parakeet?.success !== true) throw new TranscriptionStatusError();
    return parakeetInstalled ? { ready: true } : { ready: false, install: 'parakeet' };
  }
  // The engine could not be read: any local model counts.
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
  if (parakeet === null && whisper === null) throw new TranscriptionStatusError();
  return transcriptionReadiness({ engine, parakeet, whisper });
}
