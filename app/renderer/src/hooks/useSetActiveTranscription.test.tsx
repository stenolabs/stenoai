import type { ReactNode } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, expectTypeOf, test, vi } from 'vitest';
import type { StenoaiBridge, TranscriptionEngine } from '@/lib/ipc';
import { useSetActiveTranscription, useTranscriptionEngine, useWhisperModels } from './useModels';

const OLD_MODEL = 'previous-model';
const NEW_MODEL = 'large-v3-turbo';

const h = vi.hoisted(() => ({
  getEngine: vi.fn(),
  setEngine: vi.fn(),
  listWhisper: vi.fn(),
  setWhisper: vi.fn(),
}));

vi.mock('@/lib/ipc', () => ({
  ipc: () => ({
    transcriptionEngine: { get: h.getEngine, set: h.setEngine },
    whisperModels: { list: h.listWhisper, set: h.setWhisper },
  }),
}));

let savedEngine: TranscriptionEngine;
let savedModel: string;
let failure: 'invalid-model' | 'write-error' | undefined;

beforeEach(() => {
  vi.resetAllMocks();
  savedEngine = 'parakeet';
  savedModel = OLD_MODEL;
  failure = undefined;

  h.getEngine.mockImplementation(async () => ({ success: true, engine: savedEngine }));
  h.listWhisper.mockImplementation(async () => ({
    success: true,
    current_model: savedModel,
    supported_models: {
      [OLD_MODEL]: { name: 'Previous model', installed: true },
      [NEW_MODEL]: { name: 'Whisper Large V3 Turbo', installed: true },
    },
  }));
  h.setEngine.mockImplementation(async (engine: TranscriptionEngine, model?: string) => {
    if (failure === 'write-error') return { success: false, error: 'Could not save setting' };
    if (model && failure === 'invalid-model') return { success: false, error: 'Unsupported model' };
    savedEngine = engine;
    if (model) savedModel = model;
    return { success: true, engine };
  });
  h.setWhisper.mockImplementation(async (model: string) => {
    if (failure === 'invalid-model') return { success: false, error: 'Unsupported model' };
    savedModel = model;
    return { success: true };
  });
});

async function setup() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function Wrapper({ children }: { children: ReactNode }) {
    return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  }
  const { result } = renderHook(
    () => ({
      activate: useSetActiveTranscription(),
      engine: useTranscriptionEngine(),
      whisper: useWhisperModels(),
    }),
    { wrapper: Wrapper },
  );
  await waitFor(() => {
    expect(result.current.engine.data).toBe('parakeet');
    expect(result.current.whisper.data?.current).toBe(OLD_MODEL);
  });
  return result;
}

// Checked by typecheck:renderer. The mock accepts arbitrary arguments.
test('only Whisper accepts a model in the engine IPC call', () => {
  type Selection = Parameters<StenoaiBridge['transcriptionEngine']['set']>;
  expectTypeOf<['whisper', string]>().toMatchTypeOf<Selection>();
  expectTypeOf<[TranscriptionEngine, undefined, TranscriptionEngine]>().toMatchTypeOf<Selection>();
  expectTypeOf<['parakeet', string]>().not.toMatchTypeOf<Selection>();
  expectTypeOf<['openai-asr', string, 'whisper']>().not.toMatchTypeOf<Selection>();
});

describe('useSetActiveTranscription', () => {
  test.each([
    ['invalid-model', 'Unsupported model'],
    ['write-error', 'Could not save setting'],
  ] as const)('leaves both saved values unchanged on %s and refreshes the UI', async (mode, message) => {
    failure = mode;
    const result = await setup();

    await act(async () => {
      await expect(
        result.current.activate.mutateAsync({ engine: 'whisper', whisperModel: NEW_MODEL }),
      ).rejects.toThrow(message);
    });

    expect(savedEngine).toBe('parakeet');
    expect(savedModel).toBe(OLD_MODEL);
    await waitFor(() => {
      expect(h.getEngine).toHaveBeenCalledTimes(2);
      expect(h.listWhisper).toHaveBeenCalledTimes(2);
      expect(result.current.activate.isError).toBe(true);
      expect(result.current.engine.data).toBe('parakeet');
      expect(result.current.whisper.data?.current).toBe(OLD_MODEL);
    });
  });

  test('saves Whisper and its model together and refreshes both queries', async () => {
    const result = await setup();

    await act(async () => {
      await result.current.activate.mutateAsync({ engine: 'whisper', whisperModel: NEW_MODEL });
    });

    expect(h.setEngine.mock.calls).toEqual([['whisper', NEW_MODEL]]);
    expect(h.setWhisper).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(result.current.engine.data).toBe('whisper');
      expect(result.current.whisper.data?.current).toBe(NEW_MODEL);
    });
  });
});
