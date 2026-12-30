import type { ReactNode } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { checkSetupTranscription, saveSetupCloudAsr } from '@/lib/setupTranscription';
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
const savedCloud = {
  success: true as const,
  api_url: 'https://api.openai.com/v1',
  model: 'whisper-1',
  api_key_set: true,
};
const failed = { success: false, error: 'mock failure' };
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
  h.listWhisper.mockResolvedValue(whisperList('saved-whisper', false));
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

  it('awaits the Whisper model and engine writes before returning an install choice', async () => {
    const { result } = renderSpeech();
    await waitFor(() => expect(result.current.canSave).toBe(true));
    act(() => result.current.choose('whisper'));
    await waitFor(() => expect(result.current.whisperModel?.name).toBe('Whisper Large V3 Turbo'));
    h.setWhisper.mockResolvedValueOnce(failed);

    await act(async () => { expect(await result.current.save()).toBeNull(); });
    expect(h.setEngine).not.toHaveBeenCalled();
    expect(result.current.saveError).toContain('Could not save');

    await act(async () => {
      expect(await result.current.save()).toEqual({ engine: 'whisper', model: defaultModel });
    });
    expect(h.setWhisper).toHaveBeenLastCalledWith(defaultModel);
    expect(h.setEngine).toHaveBeenCalledOnce();
    expect(h.setWhisper.mock.invocationCallOrder.at(-1)!).toBeLessThan(h.setEngine.mock.invocationCallOrder[0]);
  });

  it('retains the exact selected Whisper model on reentry', async () => {
    h.getEngine.mockResolvedValue({ success: true, engine: 'whisper' });
    h.listWhisper.mockResolvedValue(whisperList('saved-whisper', true));
    const { result } = renderSpeech();
    await waitFor(() => expect(result.current.canSave).toBe(true));
    await act(async () => {
      expect(await result.current.save()).toEqual({ engine: 'whisper', model: 'saved-whisper' });
    });
    expect(h.setWhisper).not.toHaveBeenCalled();
    expect(await checkSetupTranscription({ engine: 'whisper', model: 'saved-whisper' })).toEqual({ ready: true });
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

  it('does not replace a saved cloud key while using its existing endpoint', async () => {
    await expect(saveSetupCloudAsr(savedCloud, { ...savedCloud, key: '' })).resolves.toEqual(savedCloud);
    expect(h.setConfig).not.toHaveBeenCalled();
    expect(h.setKey).not.toHaveBeenCalled();
  });

  it('saves a new endpoint before binding its key and refuses to cross origins without a new key', async () => {
    const api_url = 'https://speech.example/v1';
    const model = 'test-model';
    const key = globalThis.crypto.randomUUID();
    await expect(saveSetupCloudAsr(savedCloud, { api_url, model, key: '' })).rejects.toMatchObject({ kind: 'missingKey' });
    expect(h.setConfig).not.toHaveBeenCalled();
    h.setConfig.mockResolvedValueOnce(failed);
    await expect(saveSetupCloudAsr(savedCloud, { api_url, model, key })).rejects.toMatchObject({ kind: 'config' });
    expect(h.setKey).not.toHaveBeenCalled();

    h.setConfig.mockResolvedValue({ success: true, api_url, model, api_key_set: false });
    h.setKey.mockResolvedValueOnce(failed);
    await expect(saveSetupCloudAsr(savedCloud, { api_url, model, key })).rejects.toMatchObject({ kind: 'key' });
    h.setKey.mockResolvedValue({ success: true, api_key_set: true });
    await expect(saveSetupCloudAsr(savedCloud, { api_url, model, key })).resolves.toMatchObject({ api_url, model, api_key_set: true });
    expect(h.setConfig).toHaveBeenLastCalledWith({ api_url, model });
    expect(h.setConfig.mock.invocationCallOrder.at(-1)!).toBeLessThan(h.setKey.mock.invocationCallOrder.at(-1)!);
  });
});
