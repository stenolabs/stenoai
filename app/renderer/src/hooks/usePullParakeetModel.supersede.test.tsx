import { describe, test, expect, beforeEach, vi } from 'vitest';
import * as React from 'react';
import { renderHook, act, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

/**
 * A Parakeet download selects Parakeet when it completes, unless the user has
 * chosen an engine since: Settings left and reopened mid-download shows the
 * picker again, and a choice made there must not be undone by the download.
 */

const MODEL = 'parakeet-tdt-0.6b-v3';
type CompleteListener = (e: { model?: string; success: boolean }) => void | Promise<void>;

const h = vi.hoisted(() => ({
  pull: vi.fn(),
  setEngine: vi.fn(),
  whisperPull: vi.fn(),
  complete: new Set<CompleteListener>(),
}));

vi.mock('@/lib/ipc', () => ({
  ipc: () => ({
    parakeetModels: { pull: h.pull, list: vi.fn() },
    transcriptionEngine: { set: h.setEngine },
    whisperModels: {
      set: vi.fn(),
      list: vi.fn().mockReturnValue(new Promise(() => {})),
      pull: h.whisperPull,
      join: vi.fn(),
      activePulls: vi.fn().mockResolvedValue({}),
    },
    settings: {
      getLanguage: vi.fn().mockResolvedValue({ success: true, language: 'auto' }),
      setLanguage: vi.fn().mockResolvedValue({ success: true }),
    },
    on: {
      parakeetPullProgress: () => () => {},
      whisperPullProgress: () => () => {},
      whisperPullComplete: () => () => {},
      parakeetPullComplete: (cb: CompleteListener) => {
        h.complete.add(cb);
        return () => h.complete.delete(cb);
      },
    },
  }),
}));

import {
  transcriptionEngineKeys,
  usePullParakeetModel,
  usePullWhisperModel,
  useSetActiveTranscription,
} from './useModels';

function wrapper({ children }: { children: React.ReactNode }) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  qc.setQueryData(transcriptionEngineKeys.current(), 'openai-asr');
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.complete.clear();
  h.setEngine.mockResolvedValue({ success: true });
});

describe('usePullParakeetModel and a later engine choice', () => {
  test('a download that completes after another engine was chosen does not select Parakeet', async () => {
    h.pull.mockReturnValue(new Promise(() => {}));
    const pull = renderHook(() => usePullParakeetModel(), { wrapper });
    act(() => {
      void pull.result.current.mutateAsync(MODEL).catch(() => {});
    });
    pull.unmount();

    // Settings reopened: the user picks the cloud engine while it downloads.
    const reopened = renderHook(
      () => ({ pull: usePullParakeetModel(), setActive: useSetActiveTranscription() }),
      { wrapper }
    );
    await act(async () => {
      await reopened.result.current.setActive.mutateAsync({ engine: 'openai-asr' });
    });
    h.setEngine.mockClear();

    await act(async () => {
      for (const cb of [...h.complete]) await cb({ model: MODEL, success: true });
    });
    expect(h.setEngine).not.toHaveBeenCalledWith('parakeet');
  });

  test('starting a Whisper download after reopening Settings does not let Parakeet select itself', async () => {
    h.pull.mockReturnValue(new Promise(() => {}));
    h.whisperPull.mockReturnValue(new Promise(() => {}));
    const pull = renderHook(() => usePullParakeetModel(), { wrapper });
    // Let the mutation reach pullAndSelect before Settings closes.
    await act(async () => {
      void pull.result.current.mutateAsync(MODEL).catch(() => {});
      await new Promise((r) => setTimeout(r, 0));
    });
    pull.unmount();

    // Settings reopened: the user picks Whisper, which is not installed yet,
    // so the choice starts a Whisper download instead of setting the engine.
    const reopened = renderHook(
      () => ({ pull: usePullParakeetModel(), whisper: usePullWhisperModel() }),
      { wrapper }
    );
    act(() => {
      reopened.result.current.whisper.mutate('large-v3-turbo');
    });
    await waitFor(() => expect(h.whisperPull).toHaveBeenCalled());

    await act(async () => {
      for (const cb of [...h.complete]) await cb({ model: MODEL, success: true });
    });
    expect(h.setEngine).not.toHaveBeenCalledWith('parakeet');
  });
});
