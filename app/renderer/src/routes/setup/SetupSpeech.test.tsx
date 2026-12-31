import type { ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { checkSetupTranscription, saveSetupCloudAsr, type SetupTranscriptionChoice } from '@/lib/setupTranscription';
import type { TranscriptionEngine } from '@/lib/ipc';
import { unwrap } from '@/lib/result';
import { TranscriptionStatusError } from '@/lib/transcriptionReadiness';
import { useSetupSpeech } from './SetupSpeech';

const h = vi.hoisted(() => ({
  getEngine: vi.fn(),
  setEngine: vi.fn(),
  setWhisper: vi.fn(),
  listWhisper: vi.fn(),
  statusParakeet: vi.fn(),
  getCloud: vi.fn(),
  setConfig: vi.fn(),
  setKey: vi.fn(),
}));

vi.mock('@/lib/ipc', () => ({
  ipc: () => ({
    transcriptionEngine: { get: h.getEngine, set: h.setEngine },
    whisperModels: { list: h.listWhisper, set: h.setWhisper },
    parakeetModels: { status: h.statusParakeet },
    openaiAsr: { getConfig: h.getCloud, setConfig: h.setConfig, setKey: h.setKey },
    settings: { getLanguage: async () => ({ success: true, language: 'auto' }) },
  }),
}));

const defaultModel = 'large-v3-turbo';
const savedWhisper = 'saved-whisper';
const savedCloud = {
  success: true as const,
  api_url: 'https://api.openai.com/v1',
  model: 'whisper-1',
  api_key_set: true,
};
const replacementCloud = {
  success: true as const,
  api_url: 'https://speech.example/v1',
  model: 'test-model',
  api_key_set: false,
};
const failed = { success: false, error: 'mock failure' };
const engineChanged = { ...failed, error_code: 'transcription_engine_changed' };
const activateCloud = async (expectedEngine: TranscriptionEngine) => {
  unwrap(await h.setEngine('openai-asr', undefined, expectedEngine));
};
const whisperList = (current_model: string, installed: boolean) => ({
  success: true,
  current_model,
  supported_models: {
    [defaultModel]: { name: 'Whisper Large V3 Turbo', size: '1.6GB', installed: false },
    [current_model]: { name: current_model, size: '1GB', installed },
  },
});

beforeEach(() => {
  vi.resetAllMocks();
  h.getEngine.mockResolvedValue({ success: true, engine: 'parakeet' });
  h.setEngine.mockResolvedValue({ success: true });
  h.setWhisper.mockResolvedValue({ success: true });
  h.listWhisper.mockResolvedValue(whisperList(savedWhisper, false));
  h.statusParakeet.mockResolvedValue({ success: true, installed: false });
  h.getCloud.mockResolvedValue(savedCloud);
});

function renderSpeech() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(useSetupSpeech, { wrapper });
}

describe('onboarding transcription', () => {
  it('does not substitute Parakeet when the saved choice cannot be read', async () => {
    h.getEngine.mockResolvedValueOnce(failed);
    const { result } = renderSpeech();
    await waitFor(() => expect(result.current.readError).toContain('Could not read'));
    expect(result.current.selected).toBeUndefined();
    expect(await result.current.save()).toBeNull();
    expect(h.setEngine).not.toHaveBeenCalled();
    act(() => result.current.retryRead());
    await waitFor(() => expect(result.current.selected).toBe('parakeet'));
  });

  it('awaits the engine write before returning the default Whisper choice', async () => {
    h.listWhisper.mockResolvedValue(whisperList(defaultModel, false));
    const { result } = renderSpeech();
    await waitFor(() => expect(result.current.canSave).toBe(true));
    act(() => result.current.choose('whisper'));
    await waitFor(() => expect(result.current.whisperModel).toBeDefined());
    h.setEngine.mockResolvedValueOnce(failed);

    await act(async () => { expect(await result.current.save()).toBeNull(); });
    expect(result.current.saveError).toContain('Could not save');

    await act(async () => {
      expect(await result.current.save()).toEqual({ engine: 'whisper', model: defaultModel });
    });
    expect(h.setWhisper).not.toHaveBeenCalled();
    expect(h.setEngine.mock.calls).toEqual([['whisper'], ['whisper']]);
  });

  it.each(['whisper', 'parakeet', 'openai-asr'])('retains the saved Whisper model from %s', async (engine) => {
    h.getEngine.mockResolvedValue({ success: true, engine });
    h.listWhisper.mockResolvedValue(whisperList(savedWhisper, true));
    const { result } = renderSpeech();
    await waitFor(() => expect(result.current.selected).toBe(engine));
    act(() => result.current.choose('whisper'));
    await waitFor(() => expect(result.current.whisperModel?.installed).toBe(true));
    await act(async () => {
      expect(await result.current.save()).toEqual({ engine: 'whisper', model: savedWhisper });
    });
    expect(h.setWhisper).not.toHaveBeenCalled();
    h.getEngine.mockResolvedValue({ success: true, engine: 'whisper' });
    expect(await checkSetupTranscription({ engine: 'whisper', model: savedWhisper })).toEqual({ ready: true });
  });

  it('checks only the committed engine and never substitutes a different model', async () => {
    await expect(checkSetupTranscription({ engine: 'parakeet' })).resolves.toEqual({
      ready: false, install: 'parakeet',
    });
    expect(h.listWhisper).not.toHaveBeenCalled();
    h.getEngine.mockResolvedValue({ success: true, engine: 'whisper' });
    await expect(checkSetupTranscription({ engine: 'whisper', model: 'saved-whisper' })).resolves.toMatchObject({
      ready: false, install: 'whisper', model: 'saved-whisper',
    });
    await expect(checkSetupTranscription({ engine: 'parakeet' })).rejects.toBeInstanceOf(TranscriptionStatusError);
    expect(h.statusParakeet).toHaveBeenCalledOnce();
  });

  it('requires a cloud key and never checks local models for committed cloud transcription', async () => {
    h.getEngine.mockResolvedValue({ success: true, engine: 'openai-asr' });
    h.getCloud.mockResolvedValueOnce({ ...savedCloud, api_key_set: false });
    await expect(checkSetupTranscription({ engine: 'openai-asr' })).rejects.toMatchObject({ kind: 'missingKey' });
    await expect(checkSetupTranscription({ engine: 'openai-asr' })).resolves.toEqual({ ready: true });
    expect(h.statusParakeet).not.toHaveBeenCalled();
    expect(h.listWhisper).not.toHaveBeenCalled();
  });

  it.each([
    { choice: { engine: 'parakeet' }, query: h.statusParakeet, response: { success: true, installed: false } },
    { choice: { engine: 'whisper', model: savedWhisper }, query: h.listWhisper, response: whisperList(savedWhisper, false) },
    { choice: { engine: 'openai-asr' }, query: h.getCloud, response: savedCloud },
  ] satisfies Array<{ choice: SetupTranscriptionChoice; query: typeof h.getEngine; response: unknown }>)(
    'rejects a changed engine during $choice.engine readiness',
    async ({ choice, query, response }) => {
      h.getEngine.mockResolvedValue({ success: true, engine: choice.engine });
      query.mockImplementationOnce(async () => {
        await Promise.resolve();
        h.getEngine.mockResolvedValue({ success: true, engine: choice.engine === 'parakeet' ? 'whisper' : 'parakeet' });
        return response;
      });
      await expect(checkSetupTranscription(choice)).rejects.toBeInstanceOf(TranscriptionStatusError);
    },
  );

  it('does not replace a saved cloud key while using its existing endpoint', async () => {
    await expect(saveSetupCloudAsr(savedCloud, { ...savedCloud, key: '' }, activateCloud)).resolves.toEqual(savedCloud);
    expect(h.setEngine).toHaveBeenCalledWith('openai-asr', undefined, 'parakeet');
    expect(h.setConfig).not.toHaveBeenCalled();
    expect(h.setKey).not.toHaveBeenCalled();
  });

  it('saves a new endpoint before binding its key and refuses to cross origins without a new key', async () => {
    const { api_url, model } = replacementCloud;
    const key = globalThis.crypto.randomUUID();
    await expect(saveSetupCloudAsr(savedCloud, { api_url, model, key: '' }, activateCloud)).rejects.toMatchObject({ kind: 'missingKey' });
    expect(h.setConfig).not.toHaveBeenCalled();
    h.setConfig.mockResolvedValueOnce(failed);
    await expect(saveSetupCloudAsr(savedCloud, { api_url, model, key }, activateCloud)).rejects.toMatchObject({ kind: 'config' });
    expect(h.setKey).not.toHaveBeenCalled();

    h.setConfig.mockResolvedValue(replacementCloud);
    h.setKey.mockResolvedValue({ success: true, api_key_set: true });
    await expect(saveSetupCloudAsr(savedCloud, { api_url, model, key }, activateCloud)).resolves.toMatchObject({ api_url, model, api_key_set: true });
    expect(h.setConfig).toHaveBeenLastCalledWith({ api_url, model });
    expect(h.setKey.mock.calls).toEqual([[key, api_url]]);
    expect(h.setConfig.mock.invocationCallOrder.at(-1)!).toBeLessThan(h.setEngine.mock.invocationCallOrder[0]);
    expect(h.setEngine.mock.invocationCallOrder[0]).toBeLessThan(h.setKey.mock.invocationCallOrder[0]);
  });

  it('restores the previous engine, endpoint and model if the replacement key fails', async () => {
    let active = 'whisper';
    let activeWhenKeySaved: string | undefined;
    h.getEngine.mockImplementation(async () => ({ success: true, engine: active }));
    h.setEngine.mockImplementation(async (engine) => {
      active = engine;
      return { success: true, engine };
    });
    h.setConfig.mockResolvedValueOnce(replacementCloud).mockResolvedValueOnce(savedCloud);
    h.setKey.mockImplementationOnce(async () => {
      activeWhenKeySaved = active;
      return failed;
    });

    await expect(saveSetupCloudAsr(savedCloud, { ...replacementCloud, key: globalThis.crypto.randomUUID() }, activateCloud))
      .rejects.toMatchObject({ kind: 'key' });

    expect(activeWhenKeySaved).toBe('openai-asr');
    expect(active).toBe('whisper');
    expect(h.setEngine.mock.calls).toEqual([
      ['openai-asr', undefined, 'whisper'],
      ['whisper', undefined, 'openai-asr'],
    ]);
    expect(h.setConfig.mock.calls).toEqual([
      [{ api_url: replacementCloud.api_url, model: replacementCloud.model }],
      [
        { api_url: savedCloud.api_url, model: savedCloud.model },
        { api_url: replacementCloud.api_url, model: replacementCloud.model },
      ],
    ]);
  });

  it('preserves a concurrent endpoint update when key storage fails', async () => {
    let config = savedCloud;
    h.setConfig.mockImplementation(async (fields, expected) => {
      if (!expected || expected.api_url === config.api_url && expected.model === config.model) {
        config = { ...config, ...fields };
      }
      return config;
    });
    const changed = { ...replacementCloud, api_url: 'https://different.example/v1' };
    h.setKey.mockImplementationOnce(async () => {
      config = changed;
      return failed;
    });

    await expect(saveSetupCloudAsr(savedCloud, { ...replacementCloud, key: globalThis.crypto.randomUUID() }, activateCloud))
      .rejects.toMatchObject({ kind: 'key' });
    expect(config).toEqual(changed);
  });

  it('restores the prior engine and cloud settings if activation writes the engine before failing', async () => {
    let active = 'parakeet';
    let config = savedCloud;
    let storedKey = globalThis.crypto.randomUUID();
    const previousKey = storedKey;
    h.getCloud.mockImplementation(async () => config);
    h.setConfig.mockImplementation(async (fields) => {
      config = { ...config, ...fields };
      return config;
    });
    h.setKey.mockImplementation(async (key) => {
      storedKey = key;
      return { success: true, api_key_set: true };
    });
    h.getEngine.mockImplementation(async () => ({ success: true, engine: active }));
    h.setEngine
      .mockImplementationOnce(async (engine) => {
        active = engine;
        return failed;
      })
      .mockImplementationOnce(async (engine) => {
        active = engine;
        return { success: true, engine };
      });

    const { result } = renderSpeech();
    await waitFor(() => expect(result.current.selected).toBe('parakeet'));
    act(() => result.current.choose('openai-asr'));
    await waitFor(() => expect(result.current.cloudFields).not.toBeNull());
    const key = globalThis.crypto.randomUUID();
    act(() => {
      result.current.cloudFields?.onChange('api_url', replacementCloud.api_url);
      result.current.cloudFields?.onChange('model', replacementCloud.model);
      result.current.cloudFields?.onChange('key', key);
    });

    await act(async () => { expect(await result.current.save()).toBeNull(); });
    expect(result.current.saveError).toContain('Could not save your transcription choice');
    expect(result.current.cloudFields?.apiKey).toBe(key);
    expect([config.api_url, config.model, storedKey]).toEqual([savedCloud.api_url, savedCloud.model, previousKey]);
    expect(active).toBe('parakeet');
    expect(h.setEngine.mock.calls).toEqual([
      ['openai-asr', undefined, 'parakeet'],
      ['parakeet', undefined, 'openai-asr'],
    ]);
  });

  it('reports an engine error and restores the cloud settings when engine rollback fails', async () => {
    h.getEngine
      .mockResolvedValueOnce({ success: true, engine: 'parakeet' })
      .mockResolvedValueOnce({ success: true, engine: 'parakeet' })
      .mockResolvedValue({ success: true, engine: 'openai-asr' });
    h.setEngine.mockResolvedValueOnce({ success: true }).mockResolvedValueOnce(failed);
    h.setConfig.mockResolvedValueOnce(replacementCloud).mockResolvedValueOnce(savedCloud);
    h.setKey.mockResolvedValueOnce(failed);

    await expect(saveSetupCloudAsr(savedCloud, { ...replacementCloud, key: globalThis.crypto.randomUUID() }, activateCloud))
      .rejects.toMatchObject({ kind: 'engine' });
    expect(h.setEngine).toHaveBeenLastCalledWith('parakeet', undefined, 'openai-asr');
    expect(h.setConfig).toHaveBeenLastCalledWith(
      { api_url: savedCloud.api_url, model: savedCloud.model },
      { api_url: replacementCloud.api_url, model: replacementCloud.model },
    );
  });

  it('reports a config error when restoring the endpoint fails after a key failure', async () => {
    h.getEngine
      .mockResolvedValueOnce({ success: true, engine: 'parakeet' })
      .mockResolvedValueOnce({ success: true, engine: 'parakeet' })
      .mockResolvedValue({ success: true, engine: 'openai-asr' });
    h.setConfig.mockResolvedValueOnce(replacementCloud).mockResolvedValueOnce(failed);
    h.setKey.mockResolvedValueOnce(failed);

    await expect(saveSetupCloudAsr(savedCloud, { ...replacementCloud, key: globalThis.crypto.randomUUID() }, activateCloud))
      .rejects.toMatchObject({ kind: 'config' });
    expect(h.setEngine).toHaveBeenLastCalledWith('parakeet', undefined, 'openai-asr');
    expect(h.setConfig).toHaveBeenLastCalledWith(
      { api_url: savedCloud.api_url, model: savedCloud.model },
      { api_url: replacementCloud.api_url, model: replacementCloud.model },
    );
  });

  it('keeps an already active cloud engine when key verification fails', async () => {
    h.getEngine.mockResolvedValue({ success: true, engine: 'openai-asr' });
    h.setConfig.mockResolvedValueOnce(replacementCloud).mockResolvedValueOnce(savedCloud);
    h.setKey.mockResolvedValueOnce({ success: true, api_key_set: false });

    await expect(saveSetupCloudAsr(savedCloud, { ...replacementCloud, key: globalThis.crypto.randomUUID() }, activateCloud))
      .rejects.toMatchObject({ kind: 'key' });
    expect(h.setEngine).not.toHaveBeenCalled();
    expect(h.setConfig).toHaveBeenLastCalledWith(
      { api_url: savedCloud.api_url, model: savedCloud.model },
      { api_url: replacementCloud.api_url, model: replacementCloud.model },
    );
  });

  it('preserves an engine that changes while saving the cloud settings', async () => {
    h.setConfig.mockImplementationOnce(async () => {
      h.getEngine.mockResolvedValue({ success: true, engine: 'whisper' });
      return replacementCloud;
    }).mockResolvedValueOnce(savedCloud);

    await expect(saveSetupCloudAsr(savedCloud, { ...replacementCloud, key: globalThis.crypto.randomUUID() }, activateCloud))
      .rejects.toMatchObject({ kind: 'engine' });
    expect(h.setEngine).not.toHaveBeenCalled();
    expect(h.setKey).not.toHaveBeenCalled();
    expect(h.setConfig).toHaveBeenLastCalledWith(
      { api_url: savedCloud.api_url, model: savedCloud.model },
      { api_url: replacementCloud.api_url, model: replacementCloud.model },
    );
  });

  it('preserves a concurrent cloud activation when the activation guard rejects the write', async () => {
    h.setEngine.mockImplementationOnce(async () => {
      h.getEngine.mockResolvedValue({ success: true, engine: 'openai-asr' });
      return engineChanged;
    });

    await expect(saveSetupCloudAsr(savedCloud, { ...savedCloud, key: '' }, activateCloud))
      .rejects.toMatchObject({ kind: 'engine' });
    expect(h.setEngine.mock.calls).toEqual([['openai-asr', undefined, 'parakeet']]);
    expect(h.setKey).not.toHaveBeenCalled();
  });

  it('preserves a concurrent engine switch when the rollback guard rejects the write', async () => {
    let active = 'parakeet';
    h.getEngine.mockImplementation(async () => ({ success: true, engine: active }));
    h.setEngine.mockImplementationOnce(async (engine) => {
      active = engine;
      return { success: true };
    }).mockImplementationOnce(async (_engine, _model, expected) => {
      active = 'whisper';
      expect(expected).toBe('openai-asr');
      return engineChanged;
    });
    h.setKey.mockResolvedValueOnce(failed);

    await expect(saveSetupCloudAsr(savedCloud, { ...savedCloud, key: globalThis.crypto.randomUUID() }, activateCloud))
      .rejects.toMatchObject({ kind: 'key' });
    expect(active).toBe('whisper');
    expect(h.setEngine).toHaveBeenCalledTimes(2);
  });

  it('reports the key failure when the prior cloud endpoint was empty', async () => {
    const saved = { ...savedCloud, api_url: '', api_key_set: false };
    h.setConfig.mockImplementation(async (fields, expected) => {
      if (fields.api_url === '' && !expected) return failed;
      return { ...replacementCloud, ...fields };
    });
    h.setKey.mockResolvedValueOnce(failed);

    await expect(saveSetupCloudAsr(saved, { ...replacementCloud, key: globalThis.crypto.randomUUID() }, activateCloud))
      .rejects.toMatchObject({ kind: 'key' });
    expect(h.setConfig).toHaveBeenLastCalledWith(
      { api_url: '', model: saved.model },
      { api_url: replacementCloud.api_url, model: replacementCloud.model },
    );
  });

  it('retains key input on failed writes and clears it after saving the choice', async () => {
    const { result } = renderSpeech();
    await waitFor(() => expect(result.current.selected).toBe('parakeet'));
    act(() => result.current.choose('openai-asr'));
    await waitFor(() => expect(result.current.cloudFields).not.toBeNull());
    const key = globalThis.crypto.randomUUID();
    act(() => {
      result.current.cloudFields?.onChange('api_url', replacementCloud.api_url);
      result.current.cloudFields?.onChange('model', replacementCloud.model);
      result.current.cloudFields?.onChange('key', key);
    });

    h.setConfig.mockResolvedValueOnce(failed);
    await act(async () => { expect(await result.current.save()).toBeNull(); });
    expect(result.current.cloudFields?.apiKey).toBe(key);
    expect(h.setKey).not.toHaveBeenCalled();
    expect(h.setEngine).not.toHaveBeenCalled();

    h.setConfig.mockResolvedValue(replacementCloud);
    h.setKey.mockResolvedValue({ success: true, api_key_set: true });
    h.setEngine.mockResolvedValueOnce(failed);
    await act(async () => { expect(await result.current.save()).toBeNull(); });
    expect(result.current.cloudFields?.apiKey).toBe(key);
    expect(h.setKey).not.toHaveBeenCalled();

    await act(async () => { expect(await result.current.save()).toEqual({ engine: 'openai-asr' }); });
    expect(result.current.cloudFields?.apiKey).toBe('');
  });
});
