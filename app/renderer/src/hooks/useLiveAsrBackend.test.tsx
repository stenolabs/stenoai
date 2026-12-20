import { describe, test, expect, beforeEach, vi } from 'vitest';
import * as React from 'react';
import { renderHook, act, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

/**
 * Live transcription is set independently of the batch engine, and the CLI
 * refuses a backend whose model is missing. So the setter must fetch the model
 * first and only then save, and each backend fetches from its own source:
 * 'parakeet' through the shared batch Parakeet pull, 'fluidaudio-parakeet'
 * through the sidecar's CoreML prepare. These tests pin that order.
 */

const h = vi.hoisted(() => ({
  calls: [] as string[],
  status: vi.fn(),
  prepare: vi.fn(),
  set: vi.fn(),
  get: vi.fn(),
  pullParakeet: vi.fn(),
  getEngine: vi.fn(),
}));

vi.mock('@/lib/ipc', () => ({
  ipc: () => ({
    liveAsrBackend: {
      get: h.get,
      set: h.set,
      modelStatus: h.status,
      prepareModel: h.prepare,
    },
    parakeetModels: { pull: h.pullParakeet },
    transcriptionEngine: { get: h.getEngine },
  }),
}));

import { useLiveAsrBackendBusy, useLiveTranscriptAvailable, useSetLiveAsrBackend } from './useModels';

function wrapper() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  };
}

function record(name: string, result: unknown) {
  return async (...args: unknown[]) => {
    h.calls.push(`${name}(${args.join(',')})`);
    return result;
  };
}

beforeEach(() => {
  h.calls = [];
  vi.clearAllMocks();
  h.get.mockImplementation(record('get', { success: true, backend: 'parakeet', valid_backends: [] }));
  h.set.mockImplementation(async (backend: string) => {
    h.calls.push(`set(${backend})`);
    return { success: true, backend };
  });
  h.pullParakeet.mockImplementation(record('pullParakeet', { success: true }));
  h.prepare.mockImplementation(record('prepare', { success: true, ready: true }));
});

async function setBackend(backend: 'off' | 'parakeet' | 'fluidaudio-parakeet') {
  const { result } = renderHook(() => useSetLiveAsrBackend(), { wrapper: wrapper() });
  await act(async () => {
    await result.current.mutateAsync(backend).catch(() => undefined);
  });
  return result;
}

describe('useSetLiveAsrBackend', () => {
  test('downloads the Neural Engine model before saving', async () => {
    h.status.mockImplementation(record('status', { success: true, ready: false }));
    await setBackend('fluidaudio-parakeet');
    expect(h.calls).toEqual([
      'status(fluidaudio-parakeet)',
      'prepare(fluidaudio-parakeet)',
      'set(fluidaudio-parakeet)',
    ]);
  });

  test('uses the shared batch Parakeet download for the parakeet backend', async () => {
    h.status.mockImplementation(record('status', { success: true, ready: false }));
    await setBackend('parakeet');
    expect(h.calls).toEqual(['status(parakeet)', 'pullParakeet()', 'set(parakeet)']);
  });

  test('skips the download when the model is already there', async () => {
    h.status.mockImplementation(record('status', { success: true, ready: true }));
    await setBackend('fluidaudio-parakeet');
    expect(h.calls).toEqual(['status(fluidaudio-parakeet)', 'set(fluidaudio-parakeet)']);
  });

  test('off needs no model', async () => {
    await setBackend('off');
    expect(h.calls).toEqual(['set(off)']);
  });

  test('a failed download never saves the setting', async () => {
    h.status.mockImplementation(record('status', { success: true, ready: false }));
    h.prepare.mockImplementation(record('prepare', { success: false, ready: false, error: 'offline' }));
    const result = await setBackend('fluidaudio-parakeet');
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(h.set).not.toHaveBeenCalled();
  });

  test('a failed shared Parakeet download never saves the setting either', async () => {
    h.status.mockImplementation(record('status', { success: true, ready: false }));
    h.pullParakeet.mockImplementation(record('pullParakeet', { success: false, error: 'offline' }));
    const result = await setBackend('parakeet');
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(h.set).not.toHaveBeenCalled();
  });
});

describe('useLiveAsrBackendBusy', () => {
  test('a switch running in one control locks the other', async () => {
    h.status.mockImplementation(record('status', { success: true, ready: false }));
    let finish: (v: unknown) => void = () => undefined;
    h.prepare.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    // One QueryClient, like the app: Settings and the live panel each mount
    // their own useSetLiveAsrBackend.
    const { result } = renderHook(
      () => ({ settings: useSetLiveAsrBackend(), panelBusy: useLiveAsrBackendBusy() }),
      { wrapper: wrapper() },
    );
    expect(result.current.panelBusy).toBe(false);
    act(() => result.current.settings.mutate('fluidaudio-parakeet'));
    await waitFor(() => expect(result.current.panelBusy).toBe(true));
    await act(async () => finish({ success: true, ready: true }));
    await waitFor(() => expect(result.current.panelBusy).toBe(false));
  });
});

describe('useLiveTranscriptAvailable', () => {
  test('follows the live setting, not the batch engine', async () => {
    h.getEngine.mockResolvedValue({ success: true, engine: 'whisper', valid_engines: [] });
    h.get.mockResolvedValue({ success: true, backend: 'fluidaudio-parakeet', valid_backends: [] });
    const { result } = renderHook(() => useLiveTranscriptAvailable(), { wrapper: wrapper() });
    await waitFor(() => expect(h.get).toHaveBeenCalled());
    expect(result.current).toBe(true);
  });

  test('is false when live transcription is off', async () => {
    h.get.mockResolvedValue({ success: true, backend: 'off', valid_backends: [] });
    const { result } = renderHook(() => useLiveTranscriptAvailable(), { wrapper: wrapper() });
    await waitFor(() => expect(result.current).toBe(false));
  });
});
