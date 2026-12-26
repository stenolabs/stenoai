import { expect, test, vi } from 'vitest';
import * as React from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

/**
 * A start can wait in main (the previous recording closes, the storage location
 * changes). When its detected meeting ends meanwhile, main cancels it, and the
 * next detected meeting must be recorded.
 */
type AutoRecord = (event: { sessionName: string; unattended: boolean }) => void;
const h = vi.hoisted(() => ({ detect: null as unknown, start: vi.fn() }));

vi.mock('@/routes/MeetingDetail', () => ({ composeShareBody: () => '', pickTranscriptForShare: () => '' }));
vi.mock('@/lib/ipc', () => ({
  ipc: () => ({
    recording: {
      getQueue: async () => ({ success: true, hasRecording: false, isProcessing: false, queueSize: 0 }),
      start: h.start,
      reportCaptureError: vi.fn(),
    },
    // Every other event is subscribed to and never fires.
    on: new Proxy({}, {
      get: (_target, name) => (callback: unknown) => {
        if (name === 'autoRecordRequested') h.detect = callback;
        return () => {};
      },
    }),
    // Whatever else the hook tells main on mount.
    shortcuts: new Proxy({}, { get: () => () => {} }),
    app: new Proxy({}, { get: () => () => {} }),
  }),
}));

import { useRecordingEvents, useRecordingShellState } from './useRecording';

test('the next detected meeting is recorded after main cancelled the waiting start of the first', async () => {
  let cancelFirst: (answer: unknown) => void = () => {};
  h.start
    .mockImplementationOnce(() => new Promise((resolve) => { cancelFirst = resolve; }))
    .mockResolvedValue({ success: true, sessionName: 'Second call', recordingId: '2' });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => {
    useRecordingEvents();
    return useRecordingShellState();
  }, { wrapper });
  const detect = (sessionName: string) =>
    act(async () => (h.detect as AutoRecord)({ sessionName, unattended: true }));

  await detect('First call');
  await waitFor(() => expect(result.current.status).toBe('recording'));
  await act(async () => cancelFirst({ success: false, cancelled: true }));
  await waitFor(() => expect(result.current.status).toBe('idle'));
  await detect('Second call');

  expect(h.start.mock.calls.map((call) => call[0])).toEqual(['First call', 'Second call']);
});
