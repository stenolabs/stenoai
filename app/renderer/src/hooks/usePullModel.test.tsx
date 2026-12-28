import { describe, test, expect, beforeEach, vi } from 'vitest';
import * as React from 'react';
import { renderHook, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

/**
 * main refuses a second pull of a tag that is already downloading. When the
 * hook that started the first pull has unmounted (the user left Settings and
 * came back), the remounted hook's request is that duplicate: its refusal
 * must not drop the selection, so the running pull still selects the model
 * when it completes.
 */

type CompleteListener = (e: { model: string; success: boolean }) => void | Promise<void>;

const h = vi.hoisted(() => ({
  pull: vi.fn(),
  set: vi.fn(),
  complete: new Set<CompleteListener>(),
}));

vi.mock('@/lib/ipc', () => ({
  ipc: () => ({
    models: { pull: h.pull, set: h.set, cancelPull: vi.fn() },
    on: {
      modelPullProgress: () => () => {},
      modelPullComplete: (cb: CompleteListener) => {
        h.complete.add(cb);
        return () => h.complete.delete(cb);
      },
    },
  }),
}));

import { usePullModel } from './useModels';

function wrapper({ children }: { children: React.ReactNode }) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

async function emitComplete(e: { model: string; success: boolean }) {
  await act(async () => {
    for (const cb of [...h.complete]) await cb(e);
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  h.complete.clear();
  h.set.mockResolvedValue({ success: true });
});

describe('usePullModel selection', () => {
  test('a refused duplicate request keeps the selection for the running pull', async () => {
    h.pull.mockResolvedValue({
      success: false,
      error: 'A pull for qwen3:8b is already in progress.',
    });
    const { result } = renderHook(() => usePullModel(), { wrapper });
    await act(async () => {
      await expect(
        result.current.mutateAsync({ name: 'qwen3:8b', pullTarget: 'qwen3:8b' })
      ).rejects.toThrow('already in progress');
    });
    await emitComplete({ model: 'qwen3:8b', success: true });
    expect(h.set).toHaveBeenCalledWith('qwen3:8b');
  });

  test('a pull that failed for another reason does not select on a later completion', async () => {
    h.pull.mockResolvedValue({ success: false, error: 'Ollama is not running' });
    const { result } = renderHook(() => usePullModel(), { wrapper });
    await act(async () => {
      await expect(
        result.current.mutateAsync({ name: 'qwen3:8b', pullTarget: 'qwen3:8b' })
      ).rejects.toThrow();
    });
    await emitComplete({ model: 'qwen3:8b', success: true });
    expect(h.set).not.toHaveBeenCalled();
  });

  test('the last model asked for is selected, also when it repeats a running pull', async () => {
    // A, then B, then A again before either pull finishes: main refuses the
    // second A as a duplicate, but A is still what the user chose last.
    h.pull.mockImplementation((tag: string) =>
      h.pull.mock.calls.filter(([t]) => t === tag).length > 1
        ? Promise.resolve({ success: false, error: `A pull for ${tag} is already in progress.` })
        : new Promise(() => {})
    );
    const { result } = renderHook(() => usePullModel(), { wrapper });
    act(() => {
      void result.current.mutateAsync({ name: 'a:1b', pullTarget: 'a:1b' }).catch(() => {});
      void result.current.mutateAsync({ name: 'b:1b', pullTarget: 'b:1b' }).catch(() => {});
      void result.current.mutateAsync({ name: 'a:1b', pullTarget: 'a:1b' }).catch(() => {});
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 10));
    });
    await emitComplete({ model: 'b:1b', success: true });
    await emitComplete({ model: 'a:1b', success: true });
    expect(h.set).toHaveBeenCalledTimes(1);
    expect(h.set).toHaveBeenCalledWith('a:1b');
  });
});
