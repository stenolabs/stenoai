import { beforeEach, describe, expect, test, vi } from 'vitest';
import * as React from 'react';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ProcessingCompleteEvent } from '@/lib/ipc';

/**
 * A recording whose automatic summary failed ends with its transcript saved.
 * The notification says the notes are missing and opens the note, which still
 * knows the cause. It is not the "Summarise?" prompt, whose click would start
 * the next attempt and drop that cause.
 */

const h = vi.hoisted(() => ({
  onComplete: null as ((e: ProcessingCompleteEvent) => void) | null,
  noteReady: vi.fn(async () => ({ success: true })),
  transcriptReady: vi.fn(async () => ({ success: true })),
}));

vi.mock('./useSpeakerSuggestions', () => ({
  meetingStemFromSummaryFile: () => null,
  refreshSpeakerSuggestions: vi.fn(),
}));
vi.mock('@/routes/MeetingDetail', () => ({
  composeShareBody: () => '',
  pickTranscriptForShare: () => '',
}));
vi.mock('@/lib/ipc', () => ({
  ipc: () => ({
    recording: {
      getQueue: async () => ({ success: true, hasRecording: false, isProcessing: false, queueSize: 0 }),
      reportCaptureError: vi.fn(),
    },
    meetings: { update: vi.fn(async () => ({ success: true })) },
    settings: {
      showNoteReadyNotification: h.noteReady,
      showTranscriptReadyNotification: h.transcriptReady,
    },
    on: {
      processingComplete: (cb: (e: ProcessingCompleteEvent) => void) => {
        h.onComplete = cb;
        return () => { h.onComplete = null; };
      },
      noteUpdated: () => () => {},
      summaryDiscarded: () => () => {},
      navigateToMeeting: () => () => {},
    },
  }),
}));

import { useRecordingProcessingEffects } from './useRecording';
import { summaryFailures } from '@/lib/meetingDetailState';

const NOTE = '/notes/weekly_summary.md';

function finish(extra: Partial<ProcessingCompleteEvent>) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  renderHook(() => useRecordingProcessingEffects(), {
    wrapper: ({ children }: { children: React.ReactNode }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
  act(() => {
    h.onComplete?.({
      success: true, sessionName: 'Weekly', summaryFile: NOTE, notesGenerated: false, ...extra,
    } as ProcessingCompleteEvent);
  });
}

describe('the notification after a recording without notes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    summaryFailures.clear();
  });

  test('a failed summary says so and keeps its cause for the note', () => {
    finish({ summaryFailed: true, error_code: 'generation_connection_failed' });
    expect(h.noteReady).toHaveBeenCalledWith({ title: 'Weekly', summaryFile: NOTE, summaryFailed: true });
    expect(h.transcriptReady).not.toHaveBeenCalled();
    expect(summaryFailures.get(NOTE)).toBe('generation_connection_failed');
  });

  test('a summary that was cut off says so as well, though it has no code', () => {
    finish({ summaryFailed: true });
    expect(h.noteReady).toHaveBeenCalledWith({ title: 'Weekly', summaryFile: NOTE, summaryFailed: true });
    expect(h.transcriptReady).not.toHaveBeenCalled();
  });

  test('with automatic notes off it still asks whether to summarise', () => {
    finish({});
    expect(h.transcriptReady).toHaveBeenCalledWith({ title: 'Weekly', summaryFile: NOTE, name: 'Weekly' });
    expect(h.noteReady).not.toHaveBeenCalled();
  });
});
