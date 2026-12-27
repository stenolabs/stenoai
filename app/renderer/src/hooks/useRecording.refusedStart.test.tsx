import { expect, test, vi } from 'vitest';
import * as React from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

/** Main refuses a start while the storage location changes. */
const h = vi.hoisted(() => ({ start: vi.fn(), report: vi.fn() }));
vi.mock('@/routes/MeetingDetail', () => ({ composeShareBody: () => '', pickTranscriptForShare: () => '' }));
vi.mock('@/lib/ipc', () => ({
  ipc: () => ({
    recording: {
      getQueue: async () => ({ success: true, hasRecording: false, isProcessing: false, queueSize: 0 }),
      start: h.start,
      reportCaptureError: h.report,
    },
  }),
}));

import { useRecordingActions, useRecordingShellState } from './useRecording';

const REFUSED = 'Steno is still changing the storage location. Try again in a moment.';

test.each([
  ['manual', undefined], ['manual', '/a/output/x_summary.md'], ['hotkey', undefined], ['tray', undefined],
  ['url_scheme', undefined], ['auto_record', undefined], ['notification_click', undefined],
] as const)('%s (continued note: %s): a refused start is reported and no longer shown as a recording', async (trigger, appendTo) => {
  h.report.mockClear();
  h.start.mockClear();
  let answer: (response: unknown) => void = () => {};
  h.start.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { result } = renderHook(() => ({ ...useRecordingActions(), ...useRecordingShellState() }), {
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    ),
  });
  let started: Promise<unknown> = Promise.resolve();
  await act(async () => {
    started = result.current.startRecording('Call', trigger, appendTo, 7).catch(() => {});
  });
  await waitFor(() => expect(result.current.status).toBe('recording'));
  expect(h.start.mock.calls).toEqual([['Call', trigger, appendTo, 7]]);
  await act(async () => {
    answer({ success: false, error: REFUSED });
    await started;
  });
  await waitFor(() => expect(result.current.status).toBe('idle'));
  expect(h.report.mock.calls).toEqual([[REFUSED, undefined, 'request']]);
});
