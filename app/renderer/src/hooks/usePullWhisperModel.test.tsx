import { describe, test, expect, beforeEach, vi } from 'vitest';
import * as React from 'react';
import { renderHook, act, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

/**
 * The main Whisper download survives Settings unmounting (#600). The main
 * process downloads and then selects the model as one operation; the hook
 * asks for that with `select`, rejoins a running download on mount through
 * join-whisper-pull (which never starts one), and runs one operation at a time.
 */

const MAIN = 'large-v3-turbo';
const HEBREW = 'ivrit-large-v3-turbo';

const h = vi.hoisted(() => ({
  list: vi.fn(),
  pull: vi.fn(),
  join: vi.fn(),
  activePulls: vi.fn(),
}));

vi.mock('@/lib/ipc', () => ({
  ipc: () => ({
    whisperModels: {
      list: h.list,
      pull: h.pull,
      join: h.join,
      activePulls: h.activePulls,
    },
    on: {
      whisperPullProgress: () => () => {},
      whisperPullComplete: () => () => {},
    },
  }),
}));

import { transcriptionEngineKeys, usePullWhisperModel } from './useModels';

function setup() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  qc.setQueryData(transcriptionEngineKeys.current(), 'parakeet');
  function Wrapper({ children }: { children: React.ReactNode }) {
    return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  }
  return { qc, wrapper: Wrapper };
}

function deferred<T>() {
  let resolve: (v: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

beforeEach(() => {
  vi.clearAllMocks();
  h.list.mockResolvedValue({
    success: true,
    supported_models: { [MAIN]: { name: 'Whisper Large V3 Turbo', size: '1.6GB', installed: false } },
    current_model: MAIN,
    language_models: {
      [HEBREW]: { name: 'ivrit.ai Hebrew Turbo', language: 'he', size: '1.6GB', installed: false },
    },
    language_models_enabled: true,
  });
  h.pull.mockResolvedValue({ success: true, model: MAIN, selected: true });
  h.join.mockResolvedValue({ success: false, error_code: 'not-running', error: 'none' });
  h.activePulls.mockResolvedValue({});
});

describe('usePullWhisperModel', () => {
  test('asks the main process to download and use the model, with the engine it saw', async () => {
    const { wrapper } = setup();
    const { result } = renderHook(() => usePullWhisperModel(), { wrapper });
    await waitFor(() => expect(h.activePulls).toHaveBeenCalled());

    act(() => result.current.mutate(MAIN));

    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(h.pull).toHaveBeenCalledWith(MAIN, { select: true, expectEngine: 'parakeet' });
    expect(h.pull).toHaveBeenCalledTimes(1);
  });

  test('a second click while one runs starts nothing', async () => {
    const pending = deferred<unknown>();
    h.pull.mockReturnValue(pending.promise);
    const { wrapper } = setup();
    const { result } = renderHook(() => usePullWhisperModel(), { wrapper });
    await waitFor(() => expect(h.activePulls).toHaveBeenCalled());

    act(() => {
      result.current.mutate(MAIN);
      result.current.mutate(MAIN);
    });
    await waitFor(() => expect(result.current.isPending).toBe(true));
    expect(h.pull).toHaveBeenCalledTimes(1);

    pending.resolve({ success: true, model: MAIN, selected: true });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
  });

  test('a remount joins the running download, shows its progress and starts none', async () => {
    const pending = deferred<unknown>();
    h.activePulls.mockResolvedValue({ [MAIN]: 'Downloading 42%' });
    h.join.mockReturnValue(pending.promise);
    const { wrapper } = setup();
    const { result } = renderHook(() => usePullWhisperModel(), { wrapper });

    await waitFor(() => expect(h.join).toHaveBeenCalledWith(MAIN));
    expect(result.current.isPending).toBe(true);
    expect(result.current.progress[MAIN]).toBe('Downloading 42%');
    expect(h.pull).not.toHaveBeenCalled();

    // A click while rejoined is ignored rather than racing it.
    act(() => result.current.mutate(MAIN));
    expect(h.pull).not.toHaveBeenCalled();

    pending.resolve({ success: true, model: MAIN, selected: true });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(result.current.progress[MAIN]).toBeUndefined();
  });

  test('a download that ended before the join leaves nothing pending and no error', async () => {
    h.activePulls.mockResolvedValue({ [MAIN]: 'Downloading 99%' });
    const { wrapper } = setup();
    const { result } = renderHook(() => usePullWhisperModel(), { wrapper });

    await waitFor(() => expect(h.join).toHaveBeenCalledWith(MAIN));
    await waitFor(() => expect(result.current.isPending).toBe(false));
    expect(result.current.isError).toBe(false);
    expect(h.pull).not.toHaveBeenCalled();
  });

  test('a download that failed just before the join shows its error', async () => {
    h.activePulls.mockResolvedValue({ [MAIN]: 'Downloading 99%' });
    h.join.mockResolvedValue({ success: false, error: 'Download failed' });
    const { wrapper } = setup();
    const { result } = renderHook(() => usePullWhisperModel(), { wrapper });

    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error?.message).toBe('Download failed');
    expect(h.pull).not.toHaveBeenCalled();
  });

  test('a failed download surfaces its error and frees the row', async () => {
    h.pull.mockResolvedValue({ success: false, error: 'Download failed' });
    const { wrapper } = setup();
    const { result } = renderHook(() => usePullWhisperModel(), { wrapper });
    await waitFor(() => expect(h.activePulls).toHaveBeenCalled());

    act(() => result.current.mutate(MAIN));
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.error?.message).toBe('Download failed');

    h.pull.mockResolvedValue({ success: true, model: MAIN, selected: true });
    act(() => result.current.mutate(MAIN));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(h.pull).toHaveBeenCalledTimes(2);
  });

  test('a running language-model download is not mistaken for the main model', async () => {
    h.activePulls.mockResolvedValue({ [HEBREW]: 'Downloading 10%' });
    const { wrapper } = setup();
    renderHook(() => usePullWhisperModel(), { wrapper });

    await waitFor(() => expect(h.activePulls).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 20));
    expect(h.join).not.toHaveBeenCalled();
  });
});
