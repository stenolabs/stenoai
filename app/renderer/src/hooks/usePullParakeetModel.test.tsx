import { describe, test, expect, beforeEach, vi } from 'vitest';
import * as React from 'react';
import { renderHook, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

/**
 * A second request for a Parakeet model that is already downloading joins the
 * running download: it shares that download's outcome instead of reporting
 * success at once, and it does not start a second downloader in main.
 */

const MODEL = 'parakeet-tdt-0.6b-v3';

const h = vi.hoisted(() => ({
  pull: vi.fn(),
}));

vi.mock('@/lib/ipc', () => ({
  ipc: () => ({
    parakeetModels: { pull: h.pull, list: vi.fn() },
    transcriptionEngine: { set: vi.fn().mockResolvedValue({ success: true }) },
    settings: { getLanguage: vi.fn().mockResolvedValue({ success: true, language: 'auto' }) },
    on: {
      parakeetPullProgress: () => () => {},
      parakeetPullComplete: () => () => {},
    },
  }),
}));

import { usePullParakeetModel } from './useModels';

function setup() {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  function Wrapper({ children }: { children: React.ReactNode }) {
    return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
  }
  return { wrapper: Wrapper };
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
});

describe('usePullParakeetModel duplicate requests', () => {
  test('a second request waits for the running download and shares its success', async () => {
    const first = deferred<{ success: boolean }>();
    h.pull.mockReturnValueOnce(first.promise);
    const { wrapper } = setup();
    const { result } = renderHook(() => usePullParakeetModel(), { wrapper });

    let a!: Promise<void>;
    let b!: Promise<void>;
    act(() => {
      a = result.current.mutateAsync(MODEL);
      b = result.current.mutateAsync(MODEL);
    });
    let secondSettled = false;
    void b.then(() => {
      secondSettled = true;
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(secondSettled).toBe(false);
    expect(h.pull).toHaveBeenCalledTimes(1);

    await act(async () => {
      first.resolve({ success: true });
      await Promise.all([a, b]);
    });
    expect(secondSettled).toBe(true);
    expect(h.pull).toHaveBeenCalledTimes(1);
  });

  test('a second request fails when the running download fails', async () => {
    const first = deferred<{ success: boolean; error?: string }>();
    h.pull.mockReturnValueOnce(first.promise);
    const { wrapper } = setup();
    const { result } = renderHook(() => usePullParakeetModel(), { wrapper });

    let a!: Promise<void>;
    let b!: Promise<void>;
    act(() => {
      a = result.current.mutateAsync(MODEL);
      b = result.current.mutateAsync(MODEL);
    });
    await act(async () => {
      first.resolve({ success: false, error: 'network down' });
      await expect(a).rejects.toThrow();
      await expect(b).rejects.toThrow();
    });
    expect(h.pull).toHaveBeenCalledTimes(1);
  });

  test('a synchronous IPC failure does not block the next attempt', async () => {
    h.pull
      .mockImplementationOnce(() => {
        throw new Error('bridge gone');
      })
      .mockResolvedValueOnce({ success: true });
    const { wrapper } = setup();
    const { result } = renderHook(() => usePullParakeetModel(), { wrapper });
    await act(async () => {
      await expect(result.current.mutateAsync(MODEL)).rejects.toThrow('bridge gone');
    });
    await act(async () => {
      await result.current.mutateAsync(MODEL);
    });
    expect(h.pull).toHaveBeenCalledTimes(2);
  });

  test('a request after the download finished starts a new download', async () => {
    h.pull.mockResolvedValue({ success: true });
    const { wrapper } = setup();
    const { result } = renderHook(() => usePullParakeetModel(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync(MODEL);
      await result.current.mutateAsync(MODEL);
    });
    expect(h.pull).toHaveBeenCalledTimes(2);
  });

  test('a request from a remounted hook joins the download the first mount started', async () => {
    const first = deferred<{ success: boolean }>();
    h.pull.mockReturnValueOnce(first.promise);
    const { wrapper } = setup();
    const one = renderHook(() => usePullParakeetModel(), { wrapper });
    let a!: Promise<void>;
    act(() => {
      a = one.result.current.mutateAsync(MODEL);
    });
    // The user leaves Settings and comes back while the download runs.
    one.unmount();
    const two = renderHook(() => usePullParakeetModel(), { wrapper });
    let b!: Promise<void>;
    act(() => {
      b = two.result.current.mutateAsync(MODEL);
    });
    await act(async () => {
      first.resolve({ success: true });
      await Promise.all([a, b]);
    });
    expect(h.pull).toHaveBeenCalledTimes(1);
  });
});
