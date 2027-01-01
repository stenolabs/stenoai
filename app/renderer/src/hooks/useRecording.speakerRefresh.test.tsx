import { describe, test, expect, beforeEach, vi } from 'vitest';
import * as React from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ProcessingCompleteEvent } from '@/lib/ipc';

/**
 * A run that ends may have replaced the note's speaker clusters, also when it
 * failed: a re-transcription whose notes could not be written still saved
 * them. The App-level processing-complete listener refreshes the speaker
 * suggestions either way.
 */

const h = vi.hoisted(() => ({
  onComplete: null as ((e: ProcessingCompleteEvent) => void) | null,
  refresh: vi.fn(async () => {}),
}));

vi.mock('./useSpeakerSuggestions', () => ({
  meetingStemFromSummaryFile: (file: string | null | undefined) =>
    file ? (file.split('/').pop() ?? file).replace(/_summary\.(json|md)$/, '') : null,
  refreshSpeakerSuggestions: h.refresh,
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
      showNoteReadyNotification: async () => ({ success: true }),
      showTranscriptReadyNotification: async () => ({ success: true }),
    },
    on: {
      processingComplete: (cb: (e: ProcessingCompleteEvent) => void) => {
        h.onComplete = cb;
        return () => {
          h.onComplete = null;
        };
      },
      noteUpdated: () => () => {},
      summaryDiscarded: () => () => {},
      navigateToMeeting: () => () => {},
    },
  }),
}));

import { useRecordingProcessingEffects } from './useRecording';

function wrapper({ children }: { children: React.ReactNode }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

describe('speaker suggestions after a run', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test.each([true, false])('are refreshed when the run succeeded: %s', async (success) => {
    renderHook(() => useRecordingProcessingEffects(), { wrapper });
    act(() => {
      h.onComplete?.({
        success,
        sessionName: 'Note',
        summaryFile: '/notes/mtg001_summary.md',
        message: success ? 'Reprocessing completed successfully' : 'Reprocessing failed (exit 1)',
        ...(success ? {} : { error_code: 'generation_not_configured' }),
      } as ProcessingCompleteEvent);
    });
    await waitFor(() => expect(h.refresh).toHaveBeenCalledWith(expect.anything(), 'mtg001'));
  });
});
