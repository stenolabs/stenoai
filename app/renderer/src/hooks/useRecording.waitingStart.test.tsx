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

function setup() {
  h.start.mockReset();
  let answerFirst: (answer: unknown) => void = () => {};
  h.start
    .mockImplementationOnce(() => new Promise((resolve) => { answerFirst = resolve; }))
    .mockResolvedValue({ success: true, sessionName: 'Second call', recordingId: '2' });
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => {
    useRecordingEvents();
    return useRecordingShellState();
  }, { wrapper });
  const detect = (sessionName: string) => (h.detect as AutoRecord)({ sessionName, unattended: true });
  return { result, detect, answerFirst: (answer: unknown) => answerFirst(answer) };
}

const started = () => h.start.mock.calls.map((call) => call[0]);

test.each([
  ['before main answered', true],
  ['right after main cancelled the first', false],
])('the next detected meeting is recorded when it is detected %s', async (_when, detectFirst) => {
  const { result, detect, answerFirst } = setup();
  await act(async () => detect('First call'));
  await waitFor(() => expect(result.current.status).toBe('recording'));
  // No render in between: the status the hook rendered still says recording.
  await act(async () => {
    if (detectFirst) detect('Second call');
    answerFirst({ success: false, cancelled: true });
    if (!detectFirst) detect('Second call');
  });
  await waitFor(() => expect(started()).toEqual(['First call', 'Second call']));
});

test('a meeting detected while an accepted start is unanswered starts nothing', async () => {
  const { result, detect, answerFirst } = setup();
  await act(async () => detect('First call'));
  await waitFor(() => expect(result.current.status).toBe('recording'));
  await act(async () => {
    detect('Second call');
    answerFirst({ success: true, sessionName: 'First call', recordingId: '1' });
  });
  expect(started()).toEqual(['First call']);
});
