import { ipc, type GetOpenAiAsrConfigResponse } from '@/lib/ipc';
import { unwrap } from '@/lib/result';
import { TranscriptionStatusError } from '@/lib/transcriptionReadiness';

export type SetupTranscriptionChoice =
  | { engine: 'parakeet' }
  | { engine: 'openai-asr' }
  | { engine: 'whisper'; model: string };

export type CloudAsrConfig = Extract<GetOpenAiAsrConfigResponse, { success: true }>;

export class SetupCloudAsrError extends Error {
  constructor(readonly kind: 'config' | 'engine' | 'key' | 'missingKey') {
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
 * Replace the credential last, so a failed engine switch leaves the previous
 * encrypted key intact. Main binds keys to an origin and verifies storage.
 */
export async function saveSetupCloudAsr(
  saved: CloudAsrConfig,
  { api_url, model, key }: Pick<CloudAsrConfig, 'api_url' | 'model'> & { key: string },
  activateCloud: () => Promise<void>,
): Promise<CloudAsrConfig> {
  if (!key && (!saved.api_key_set || !sameCloudAsrOrigin(api_url, saved.api_url))) {
    throw new SetupCloudAsrError('missingKey');
  }
  const { openaiAsr: cloud, transcriptionEngine } = ipc();
  const previousEngine = await transcriptionEngine.get().then(
    (result) => result.success ? result.engine : null,
    () => null,
  );
  if (!previousEngine) throw new SetupCloudAsrError('engine');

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
  let activationAttempted = false;
  try {
    if (!sameCloudAsrOrigin(api_url, config.api_url)) throw new SetupCloudAsrError('config');
    if (!key && !config.api_key_set) throw new SetupCloudAsrError('missingKey');
    if (previousEngine !== 'openai-asr') {
      activationAttempted = true;
      try {
        await activateCloud();
      } catch {
        throw new SetupCloudAsrError('engine');
      }
    }
    if (!key) return config;
    const stored = await cloud.setKey(key, api_url).catch(() => null);
    if (!stored?.success || !stored.api_key_set) throw new SetupCloudAsrError('key');
    return { ...config, api_key_set: true };
  } catch (error) {
    let rollbackFailed = false;
    if (activationAttempted) {
      try {
        const { engine } = unwrap(await transcriptionEngine.get());
        if (engine === 'openai-asr') unwrap(await transcriptionEngine.set(previousEngine));
      } catch {
        rollbackFailed = true;
      }
    }
    if (configChanged) {
      try {
        // The backend checks both values under its config lock before restoring.
        unwrap(await cloud.setConfig(
          { api_url: saved.api_url, model: saved.model },
          { api_url: config.api_url, model: config.model },
        ));
      } catch {
        rollbackFailed = true;
      }
    }
    if (rollbackFailed) throw new SetupCloudAsrError('config');
    throw error;
  }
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
