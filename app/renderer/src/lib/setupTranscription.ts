import { ipc, type GetOpenAiAsrConfigResponse } from '@/lib/ipc';
import { unwrap } from '@/lib/result';
import { TranscriptionStatusError } from '@/lib/transcriptionReadiness';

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
    const { origin } = new URL(url);
    return origin !== 'null' && origin === new URL(savedUrl).origin;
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
  const configChanged = api_url !== saved.api_url || model !== saved.model;
  let config = saved;
  if (configChanged) {
    try {
      const result = await cloud.setConfig({ api_url, model });
      if (!result.success) throw new SetupCloudAsrError('config');
      config = result;
    } catch {
      throw new SetupCloudAsrError('config');
    }
  }
  if (!sameCloudAsrOrigin(api_url, config.api_url)) throw new SetupCloudAsrError('config');
  if (key) {
    try {
      const { api_key_set } = unwrap(await cloud.setKey(key, api_url));
      if (!api_key_set) throw new SetupCloudAsrError('key');
      config = { ...config, api_key_set: true };
    } catch {
      if (configChanged) {
        try {
          // safeStorage rolls back the credential. Restore its endpoint and
          // model unless Settings has already changed either value.
          const current = unwrap(await cloud.getConfig());
          if (current.api_url === config.api_url && current.model === config.model) {
            unwrap(await cloud.setConfig({ api_url: saved.api_url, model: saved.model }));
          }
        } catch {
          throw new SetupCloudAsrError('config');
        }
      }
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
    const bridge = ipc();
    const checkActiveEngine = async () => {
      const { engine } = unwrap(await bridge.transcriptionEngine.get());
      if (engine !== choice.engine) throw new TranscriptionStatusError();
    };
    await checkActiveEngine();
    if (choice.engine === 'openai-asr') {
      const { api_key_set } = unwrap(await bridge.openaiAsr.getConfig());
      await checkActiveEngine();
      if (!api_key_set) throw new SetupCloudAsrError('missingKey');
      return { ready: true };
    }
    if (choice.engine === 'parakeet') {
      const { installed } = unwrap(await bridge.parakeetModels.status());
      await checkActiveEngine();
      return installed ? { ready: true } : { ready: false, install: 'parakeet' };
    }
    const { current_model, supported_models } = unwrap(await bridge.whisperModels.list());
    const metadata = supported_models[choice.model];
    if (current_model !== choice.model || !metadata) throw new TranscriptionStatusError();
    await checkActiveEngine();
    return metadata.installed
      ? { ready: true }
      : { ready: false, install: 'whisper', model: choice.model, name: metadata.name, size: metadata.size };
  } catch (err) {
    if (err instanceof SetupCloudAsrError) throw err;
    throw new TranscriptionStatusError();
  }
}
