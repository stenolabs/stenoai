import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import * as React from 'react';
import { renderHook, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

/**
 * A summary model download selects its model when it completes, unless the
 * user has chosen another model since. The selection a download owes does not
 * depend on Settings staying open.
 */

type CompleteListener = (e: { model: string; success: boolean }) => void | Promise<void>;
type PullResult = { success: boolean; error?: string };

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

import { usePullModel, useSetCurrentModel } from './useModels';

function wrapper({ children }: { children: React.ReactNode }) {
  const qc = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

const tick = () => new Promise((r) => setTimeout(r, 0));

let pulls = new Map<string, (r: PullResult) => void>();

// Main sends the completion event before it answers the pull request.
async function finish(model: string, result: PullResult = { success: true }) {
  await act(async () => {
    for (const cb of [...h.complete]) await cb({ model, success: result.success });
    pulls.get(model)?.(result);
    pulls.delete(model);
    await tick();
  });
}

async function startPull(tag: string) {
  const hook = renderHook(() => usePullModel(), { wrapper });
  await act(async () => {
    void hook.result.current.mutateAsync({ name: tag, pullTarget: tag }).catch(() => {});
    await tick();
  });
  expect(h.pull).toHaveBeenCalledWith(tag);
  return hook;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.complete.clear();
  h.set.mockResolvedValue({ success: true });
  h.pull.mockImplementation(
    (tag: string) => new Promise<PullResult>((resolve) => pulls.set(tag, resolve))
  );
});

afterEach(async () => {
  await act(async () => {
    for (const resolve of pulls.values()) resolve({ success: false, error: 'Cancelled' });
    await tick();
  });
  pulls = new Map();
});

describe('usePullModel and a later model choice', () => {
  test('a model chosen while another downloads stays chosen', async () => {
    await startPull('a:1b');
    const choose = renderHook(() => useSetCurrentModel(), { wrapper });
    await act(async () => {
      await choose.result.current.mutateAsync('b:1b');
    });

    await finish('a:1b');
    expect(h.set.mock.calls).toEqual([['b:1b']]);
  });

  test('a model chosen after Settings was reopened stays chosen', async () => {
    const first = await startPull('a:1b');
    first.unmount();
    const reopened = renderHook(
      () => ({ pull: usePullModel(), choose: useSetCurrentModel() }),
      { wrapper }
    );
    await act(async () => {
      await reopened.result.current.choose.mutateAsync('b:1b');
    });

    await finish('a:1b');
    expect(h.set.mock.calls).toEqual([['b:1b']]);
  });

  test('a download started before Settings was reopened still selects its model', async () => {
    const first = await startPull('a:1b');
    first.unmount();
    renderHook(() => usePullModel(), { wrapper });

    await finish('a:1b');
    expect(h.set.mock.calls).toEqual([['a:1b']]);
  });

  test('a download that completes while Settings is closed selects its model', async () => {
    const first = await startPull('a:1b');
    first.unmount();

    await finish('a:1b');
    expect(h.set.mock.calls).toEqual([['a:1b']]);
  });

  test('a download that fails while Settings is closed leaves no selection behind', async () => {
    const first = await startPull('a:1b');
    first.unmount();
    await finish('a:1b', { success: false, error: 'Ollama is not running' });

    // A later pull of the same tag that this hook did not start.
    renderHook(() => usePullModel(), { wrapper });
    await finish('a:1b');
    expect(h.set).not.toHaveBeenCalled();
  });

  test('a model chosen while the completion is still saving is saved last', async () => {
    await startPull('a:1b');
    let saved!: (r: PullResult) => void;
    h.set.mockReturnValueOnce(new Promise<PullResult>((resolve) => (saved = resolve)));
    let completing!: Promise<unknown>;
    act(() => {
      completing = Promise.all([...h.complete].map((cb) => cb({ model: 'a:1b', success: true })));
    });
    const choose = renderHook(() => useSetCurrentModel(), { wrapper });
    let chosen!: Promise<unknown>;
    await act(async () => {
      chosen = choose.result.current.mutateAsync('b:1b');
      await tick();
    });
    // Each save is its own backend process; a second one must not overtake.
    expect(h.set.mock.calls).toEqual([['a:1b']]);

    await act(async () => {
      saved({ success: true });
      await Promise.all([completing, chosen]);
    });
    expect(h.set.mock.calls).toEqual([['a:1b'], ['b:1b']]);
  });

  test('a selection applied while Settings is closed refreshes the chat model', async () => {
    const qc = new QueryClient();
    qc.setQueryData(['ai', 'provider'], { ai_provider: 'local', model: 'old:1b' });
    const hook = renderHook(() => usePullModel(), {
      wrapper: ({ children }: { children: React.ReactNode }) => (
        <QueryClientProvider client={qc}>{children}</QueryClientProvider>
      ),
    });
    await act(async () => {
      void hook.result.current.mutateAsync({ name: 'a:1b', pullTarget: 'a:1b' }).catch(() => {});
      await tick();
    });
    hook.unmount();

    await finish('a:1b');
    expect(qc.getQueryState(['ai', 'provider'])?.isInvalidated).toBe(true);
  });

  test('choosing a model, or a download completing with Settings open, refreshes the chat model', async () => {
    const qc = new QueryClient();
    const shared = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    h.set.mockResolvedValue({ success: true });
    qc.setQueryData(['ai', 'provider'], { ai_provider: 'local', model: 'old:1b' });
    const set = renderHook(() => useSetCurrentModel(), { wrapper: shared });
    await act(async () => {
      await set.result.current.mutateAsync('b:1b');
    });
    expect(qc.getQueryState(['ai', 'provider'])?.isInvalidated).toBe(true);

    qc.setQueryData(['ai', 'provider'], { ai_provider: 'local', model: 'b:1b' });
    const pull = renderHook(() => usePullModel(), { wrapper: shared });
    await act(async () => {
      void pull.result.current.mutateAsync({ name: 'a:1b', pullTarget: 'a:1b' }).catch(() => {});
      await tick();
    });
    await act(async () => {
      for (const cb of [...h.complete]) await cb({ model: 'a:1b', success: true });
      await tick();
    });
    expect(qc.getQueryState(['ai', 'provider'])?.isInvalidated).toBe(true);
  });

  test('a superseded download finishing with Settings closed still refreshes the list', async () => {
    const qc = new QueryClient();
    const shared = ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const hook = renderHook(
      () => ({ pull: usePullModel(), choose: useSetCurrentModel() }),
      { wrapper: shared }
    );
    await act(async () => {
      void hook.result.current.pull
        .mutateAsync({ name: 'a:1b', pullTarget: 'a:1b' })
        .catch(() => {});
      await tick();
      await hook.result.current.choose.mutateAsync('b:1b');
    });
    hook.unmount();
    qc.setQueryData(['models', 'list'], { models: [] });

    await finish('a:1b');
    expect(h.set.mock.calls).toEqual([['b:1b']]);
    expect(qc.getQueryState(['models', 'list'])?.isInvalidated).toBe(true);
  });
});
