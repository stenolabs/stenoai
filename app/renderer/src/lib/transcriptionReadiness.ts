import type {
  GetOpenAiAsrConfigResponse,
  GetTranscriptionEngineResponse,
  ListWhisperModelsResponse,
  ParakeetStatusResponse,
} from '@/lib/ipc';
import { ipc } from '@/lib/ipc';

/**
 * Whether the selected speech-to-text engine can transcribe, and if not, what
 * onboarding has to download.
 *
 * The selected engine must have its own model or a saved cloud key. If the
 * engine cannot be read, an installed local model lets the app avoid sending
 * a working install through setup. Unknown status never picks a download.
 */
export type TranscriptionReadiness =
  | { ready: true }
  | { ready: false; install: null }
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
  /** Cloud transcription config; only consulted when that engine is selected. */
  cloud?: GetOpenAiAsrConfigResponse | null;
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
  cloud = null,
}: TranscriptionReadinessInput): TranscriptionReadiness {
  const parakeetInstalled = parakeet?.success === true && parakeet.installed === true;
  const selected = engine?.success === true ? engine.engine : null;

  if (selected === 'openai-asr') {
    if (cloud?.success !== true) throw new TranscriptionStatusError();
    return cloud.api_key_set ? { ready: true } : { ready: false, install: null };
  }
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
  // The engine could not be read: any local model counts. Without one, a
  // model list that could not be read either leaves readiness unknown.
  if (parakeetInstalled || anyWhisperInstalled(whisper)) return { ready: true };
  throw new TranscriptionStatusError();
}

/**
 * Reads the inputs over IPC. A call that rejects or answers success: false
 * counts as unknown (the handlers report backend failures as success: false
 * rather than rejecting).
 */
export async function checkTranscriptionReadiness(): Promise<TranscriptionReadiness> {
  const settle = <T extends { success: boolean }>(p: Promise<T>) =>
    p.then((r) => (r && r.success === true ? r : null)).catch(() => null);
  const [engine, parakeet, whisper] = await Promise.all([
    settle(ipc().transcriptionEngine.get()),
    settle(ipc().parakeetModels.status()),
    settle(ipc().whisperModels.list()),
  ]);
  const cloud =
    engine?.success === true && engine.engine === 'openai-asr'
      ? await settle(ipc().openaiAsr.getConfig())
      : null;
  return transcriptionReadiness({ engine, parakeet, whisper, cloud });
}
