import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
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
  getLanguage: vi.fn(),
  setLanguage: vi.fn(),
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
      getLanguage: h.getLanguage,
      setLanguage: h.setLanguage,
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

function deferred<T>() {
  let resolve: (v: T) => void = () => {};
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

// The running pulls are shared at module level. Every test settles its pull
// afterwards, so the next test starts a download of its own.
let pulls: Array<ReturnType<typeof deferred<{ success: boolean }>>> = [];
function pendingPull() {
  const d = deferred<{ success: boolean }>();
  pulls.push(d);
  return d.promise;
}

async function complete(success = true) {
  await act(async () => {
    for (const cb of [...h.complete]) await cb({ model: MODEL, success });
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  h.complete.clear();
  h.setEngine.mockResolvedValue({ success: true });
  h.getLanguage.mockResolvedValue({ success: true, language: 'auto' });
  h.setLanguage.mockResolvedValue({ success: true });
  h.pull.mockImplementation(pendingPull);
});

afterEach(async () => {
  await act(async () => {
    for (const d of pulls) d.resolve({ success: true });
    await new Promise((r) => setTimeout(r, 0));
  });
  pulls = [];
});

describe('usePullParakeetModel and a later engine choice', () => {
  test('a completed download selects Parakeet once, also for a second request', async () => {
    const pull = renderHook(() => usePullParakeetModel(), { wrapper });
    await act(async () => {
      void pull.result.current.mutateAsync(MODEL).catch(() => {});
      void pull.result.current.mutateAsync(MODEL).catch(() => {});
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(h.pull).toHaveBeenCalledTimes(1);

    await complete();
    expect(h.setEngine).toHaveBeenCalledTimes(1);
    expect(h.setEngine).toHaveBeenCalledWith('parakeet');
  });

  test('a download started before Settings was reopened still selects Parakeet', async () => {
    const pull = renderHook(() => usePullParakeetModel(), { wrapper });
    await act(async () => {
      void pull.result.current.mutateAsync(MODEL).catch(() => {});
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(h.pull).toHaveBeenCalledTimes(1);
    pull.unmount();
    renderHook(() => usePullParakeetModel(), { wrapper });

    await complete();
    expect(h.setEngine).toHaveBeenCalledWith('parakeet');
  });

  test('a download that completes while Settings is closed selects Parakeet and coerces the language', async () => {
    h.getLanguage.mockResolvedValue({ success: true, language: 'ja' });
    const pull = renderHook(() => usePullParakeetModel(), { wrapper });
    await act(async () => {
      void pull.result.current.mutateAsync(MODEL).catch(() => {});
      await new Promise((r) => setTimeout(r, 0));
    });
    pull.unmount();
    expect(h.complete.size).toBe(0);

    pulls[0].resolve({ success: true });
    await waitFor(() => expect(h.setEngine).toHaveBeenCalledWith('parakeet'));
    expect(h.setLanguage).toHaveBeenCalledWith('auto');
    expect(h.setEngine).toHaveBeenCalledTimes(1);
  });

  test('the event and the finished request together select Parakeet once', async () => {
    const pull = renderHook(() => usePullParakeetModel(), { wrapper });
    await act(async () => {
      void pull.result.current.mutateAsync(MODEL).catch(() => {});
      await new Promise((r) => setTimeout(r, 0));
    });
    await complete();
    await act(async () => {
      pulls[0].resolve({ success: true });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(h.setEngine).toHaveBeenCalledTimes(1);
  });

  test('an engine chosen after Settings was reopened wins over a download that ends once it is closed again', async () => {
    const pull = renderHook(() => usePullParakeetModel(), { wrapper });
    await act(async () => {
      void pull.result.current.mutateAsync(MODEL).catch(() => {});
      await new Promise((r) => setTimeout(r, 0));
    });
    pull.unmount();
    const reopened = renderHook(() => useSetActiveTranscription(), { wrapper });
    await act(async () => {
      await reopened.result.current.mutateAsync({ engine: 'openai-asr' });
    });
    reopened.unmount();
    h.setEngine.mockClear();

    await act(async () => {
      pulls[0].resolve({ success: true });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(h.setEngine).not.toHaveBeenCalled();
  });

  test.each([
    ['is refused', () => h.setEngine.mockResolvedValue({ success: false, error: 'busy' })],
    ['fails', () => h.setEngine.mockRejectedValue(new Error('bridge gone'))],
  ])('the download stays a success when the engine switch %s', async (_label, breakSwitch) => {
    breakSwitch();
    const pull = renderHook(() => usePullParakeetModel(), { wrapper });
    let request!: Promise<void>;
    act(() => {
      request = pull.result.current.mutateAsync(MODEL);
    });
    await waitFor(() => expect(h.pull).toHaveBeenCalled());
    await act(async () => {
      pulls[0].resolve({ success: true });
      await expect(request).resolves.toBeUndefined();
    });
    expect(h.setEngine).toHaveBeenCalledWith('parakeet');
  });

  test('Parakeet chosen again while an outdated selection is being dropped is selected', async () => {
    const language = deferred<{ success: boolean; language: string }>();
    h.getLanguage.mockReturnValueOnce(language.promise);
    const hook = renderHook(
      () => ({ pull: usePullParakeetModel(), setActive: useSetActiveTranscription() }),
      { wrapper }
    );
    await act(async () => {
      void hook.result.current.pull.mutateAsync(MODEL).catch(() => {});
      await new Promise((r) => setTimeout(r, 0));
      pulls[0].resolve({ success: true });
      await new Promise((r) => setTimeout(r, 0));
    });
    await act(async () => {
      await hook.result.current.setActive.mutateAsync({ engine: 'openai-asr' });
      void hook.result.current.pull.mutateAsync(MODEL).catch(() => {});
      await new Promise((r) => setTimeout(r, 0));
      language.resolve({ success: true, language: 'auto' });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(h.pull).toHaveBeenCalledTimes(2);
    expect(h.setEngine).not.toHaveBeenCalledWith('parakeet');
    await act(async () => {
      pulls[1].resolve({ success: true });
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(h.setEngine).toHaveBeenLastCalledWith('parakeet');
  });

  test('a download that completes after another engine was chosen does not select Parakeet', async () => {
    const pull = renderHook(() => usePullParakeetModel(), { wrapper });
    await act(async () => {
      void pull.result.current.mutateAsync(MODEL).catch(() => {});
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(h.pull).toHaveBeenCalledTimes(1);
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

    await complete();
    expect(h.setEngine).not.toHaveBeenCalledWith('parakeet');
  });

  test('starting a Whisper download after reopening Settings does not let Parakeet select itself', async () => {
    h.whisperPull.mockReturnValue(new Promise(() => {}));
    const pull = renderHook(() => usePullParakeetModel(), { wrapper });
    // Let the mutation reach pullAndSelect before Settings closes.
    await act(async () => {
      void pull.result.current.mutateAsync(MODEL).catch(() => {});
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(h.pull).toHaveBeenCalledTimes(1);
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

    await complete();
    expect(h.setEngine).not.toHaveBeenCalledWith('parakeet');
  });

  test.each([
    ['the cloud engine set directly', 'cloud'],
    ['a Whisper download', 'whisper'],
  ] as const)(
    '%s while the completion reads the language is not switched back',
    async (_label, choice) => {
      h.whisperPull.mockReturnValue(new Promise(() => {}));
      const hook = renderHook(
        () => ({
          pull: usePullParakeetModel(),
          setActive: useSetActiveTranscription(),
          whisper: usePullWhisperModel(),
        }),
        { wrapper }
      );
      await act(async () => {
        void hook.result.current.pull.mutateAsync(MODEL).catch(() => {});
        await new Promise((r) => setTimeout(r, 0));
      });
      expect(h.pull).toHaveBeenCalledTimes(1);

      // The completion's language read is still on its way when the user
      // makes another choice. The pin is Whisper-only, so a Parakeet switch
      // would reset it.
      const language = deferred<{ success: boolean; language: string }>();
      h.getLanguage.mockReturnValueOnce(language.promise);
      let completing!: Promise<void>;
      act(() => {
        completing = Promise.all(
          [...h.complete].map((cb) => cb({ model: MODEL, success: true }))
        ).then(() => undefined);
      });
      if (choice === 'cloud') {
        await act(async () => {
          await hook.result.current.setActive.mutateAsync({ engine: 'openai-asr' });
        });
        expect(h.setEngine).toHaveBeenCalledWith('openai-asr');
      } else {
        act(() => {
          hook.result.current.whisper.mutate('large-v3-turbo');
        });
        await waitFor(() => expect(h.whisperPull).toHaveBeenCalled());
      }
      await act(async () => {
        language.resolve({ success: true, language: 'ja' });
        await completing;
      });
      expect(h.setEngine).not.toHaveBeenCalledWith('parakeet');
      expect(h.setLanguage).not.toHaveBeenCalled();
    }
  );
});
