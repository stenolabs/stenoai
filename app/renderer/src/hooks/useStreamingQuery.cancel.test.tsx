import { act, renderHook } from '@testing-library/react';
import { beforeEach, expect, test, vi } from 'vitest';
import type { ChatRequest } from '@/lib/ipc';
import { useStreamingQuery } from './useStreamingQuery';

/**
 * preload's subscribeQueryStream unsubscribe sends query-cancel for a stream
 * that has not finished. The hook must not send a second one on top of it.
 */

const bridge = vi.hoisted(() => {
  const cancel = vi.fn();
  return {
    cancel,
    // Like preload: unsubscribing an unsettled stream cancels it once.
    subscribeQueryStream: vi.fn((id: string) => {
      let settled = false;
      return () => {
        if (!settled) {
          settled = true;
          cancel(id);
        }
      };
    }),
    query: { cancel, chatContext: vi.fn() },
  };
});
vi.mock('@/lib/ipc', () => ({ ipc: () => bridge }));
beforeEach(() => vi.clearAllMocks());

const request = { scope: 'general', question: 'Explain DNS' } as unknown as ChatRequest;

test('stopping a context stream sends query-cancel once', () => {
  const { result } = renderHook(() => useStreamingQuery());
  let id = '';
  act(() => {
    id = result.current.startContextStream(request);
  });
  act(() => result.current.cancelStream(id));
  expect(bridge.cancel).toHaveBeenCalledTimes(1);
});

test('unmounting with a running stream sends query-cancel once', () => {
  const { result, unmount } = renderHook(() => useStreamingQuery());
  act(() => {
    result.current.startContextStream(request);
  });
  unmount();
  expect(bridge.cancel).toHaveBeenCalledTimes(1);
});
