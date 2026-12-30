import { ipc, type GetOpenAiAsrConfigResponse } from '@/lib/ipc';
import { unwrap } from '@/lib/result';
import { TranscriptionStatusError } from '@/lib/transcriptionReadiness';

export const DEFAULT_SETUP_WHISPER_MODEL = 'large-v3-turbo';

export type SetupTranscriptionChoice =
  | { engine: 'parakeet' }
  | { engine: 'openai-asr' }
  | { engine: 'whisper'; model: string };

export type CloudAsrConfig = Extract<GetOpenAiAsrConfigResponse, { success: true }>;

export class SetupCloudAsrError extends Error {
  constructor(readonly kind: 'config' | 'key' | 'missingKey') {
    super(kind);
  }
}

export function sameCloudAsrOrigin(url: string, savedUrl: string): boolean {
  try {
    return new URL(url).origin === new URL(savedUrl).origin;
  } catch {
    return false;
  }
}

/**
 * Save non-secret fields before the key, which main binds to the endpoint
 * origin. All writes use the same IPC validation and storage as Settings.
 */
export async function saveSetupCloudAsr(
  saved: CloudAsrConfig,
  { api_url, model, key }: Pick<CloudAsrConfig, 'api_url' | 'model'> & { key: string },
): Promise<CloudAsrConfig> {
  if (!key && (!saved.api_key_set || !sameCloudAsrOrigin(api_url, saved.api_url))) {
    throw new SetupCloudAsrError('missingKey');
  }
  const cloud = ipc().openaiAsr;
  let config = saved;
  if (api_url !== saved.api_url || model !== saved.model) {
    try {
      const result = await cloud.setConfig({ api_url, model });
      if (!result.success) throw new SetupCloudAsrError('config');
      config = result;
    } catch {
      throw new SetupCloudAsrError('config');
    }
  }
  if (key) {
    try {
      const result = await cloud.setKey(key);
      if (!result.success || !result.api_key_set) throw new SetupCloudAsrError('key');
      config = { ...config, api_key_set: true };
    } catch {
      throw new SetupCloudAsrError('key');
    }
  }
  if (!config.api_key_set) throw new SetupCloudAsrError('missingKey');
  return config;
}

export type SetupTranscriptionStatus =
  | { ready: true }
  | { ready: false; install: 'parakeet' }
  | { ready: false; install: 'whisper'; model: string; name?: string; size?: string };

/**
 * Retry only the committed choice. If Settings changed it while setup was
 * open, ask the user to return to the chooser instead of pulling another model.
 */
export async function checkSetupTranscription(choice: SetupTranscriptionChoice): Promise<SetupTranscriptionStatus> {
  try {
    const { engine } = unwrap(await ipc().transcriptionEngine.get());
    if (engine !== choice.engine) throw new TranscriptionStatusError();
    if (choice.engine === 'openai-asr') {
      if (!unwrap(await ipc().openaiAsr.getConfig()).api_key_set) {
        throw new SetupCloudAsrError('missingKey');
      }
      return { ready: true };
    }
    if (choice.engine === 'parakeet') {
      const { installed } = unwrap(await ipc().parakeetModels.status());
      return installed ? { ready: true } : { ready: false, install: 'parakeet' };
    }
    const { current_model, supported_models } = unwrap(await ipc().whisperModels.list());
    const metadata = supported_models[choice.model];
    if (current_model !== choice.model || !metadata) throw new TranscriptionStatusError();
    return metadata.installed
      ? { ready: true }
      : { ready: false, install: 'whisper', model: choice.model, name: metadata.name, size: metadata.size };
  } catch (err) {
    if (err instanceof SetupCloudAsrError) throw err;
    throw new TranscriptionStatusError();
  }
}
