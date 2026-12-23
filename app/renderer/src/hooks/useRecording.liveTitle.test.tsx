import { describe, test, expect, beforeEach, vi } from 'vitest';
import * as React from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ProcessingCompleteEvent } from '@/lib/ipc';
import { noteManualRename, useLiveDraftStore } from './liveDraftStore';

/**
 * The live title typed during a recording is applied by the App-level
 * processing-complete listener to that recording's own note. These cases
 * drive the real start and completion code with a stubbed bridge.
 */

const h = vi.hoisted(() => ({
  onComplete: null as ((e: ProcessingCompleteEvent) => void) | null,
  start: vi.fn(),
  update: vi.fn(async () => ({ success: true })),
}));

vi.mock('./useSpeakerSuggestions', () => ({
  meetingStemFromSummaryFile: () => null,
  refreshSpeakerSuggestions: async () => {},
}));
vi.mock('@/routes/MeetingDetail', () => ({
  composeShareBody: () => '',
  pickTranscriptForShare: () => '',
}));
vi.mock('@/lib/ipc', () => ({
  ipc: () => ({
    recording: {
      getQueue: async () => ({ success: true, hasRecording: false, isProcessing: false, queueSize: 0 }),
      start: h.start,
      reportCaptureError: vi.fn(),
    },
    meetings: { update: h.update },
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
      navigateToMeeting: () => () => {},
    },
  }),
}));

import { useRecording, useRecordingProcessingEffects } from './useRecording';

function wrapper({ children }: { children: React.ReactNode }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

function complete(recordingId: string, summaryFile: string, sessionName = 'Note') {
  act(() => {
    h.onComplete?.({
      success: true,
      sessionName,
      recordingId,
      summaryFile,
      message: 'Processing completed successfully',
    } as ProcessingCompleteEvent);
  });
}

describe('live title applied at processing-complete', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useLiveDraftStore.setState({ drafts: {} });
    window.location.hash = '#/';
  });

  test('a draft typed before the start answered belongs to that recording even after the editor closed', async () => {
    let answer: (v: unknown) => void = () => {};
    h.start.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    const { result } = renderHook(
      () => {
        useRecordingProcessingEffects();
        return useRecording();
      },
      { wrapper },
    );

    let started: Promise<unknown> = Promise.resolve();
    act(() => {
      started = result.current.startRecording();
    });
    // The editor opened and the user typed a title before the start
    // answered, then left the editor, so nothing bound the draft afterwards.
    await waitFor(() => expect(h.start).toHaveBeenCalled());
    act(() => {
      const s = useLiveDraftStore.getState();
      s.ensure('Note', { startedAtMs: Date.now(), recordingId: null });
      s.setTitle('Note', 'Budget review');
    });
    await act(async () => {
      answer({ success: true, recordingId: 'rec-a' });
      await started;
    });

    complete('rec-a', 'a_summary.md');

    await waitFor(() =>
      expect(h.update).toHaveBeenCalledWith('a_summary.md', { name: 'Budget review' }),
    );
    // Done with: the draft is dropped, so a later recording under the same
    // name starts without this title.
    expect(useLiveDraftStore.getState().drafts.Note).toBeUndefined();
  });

  test("an earlier recording finishing leaves a later same-named recording's draft alone", async () => {
    renderHook(() => useRecordingProcessingEffects(), { wrapper });
    // rec-a stopped and is still processing; rec-b started under the same
    // default name and the user typed its title.
    act(() => {
      const s = useLiveDraftStore.getState();
      s.ensure('Note', { startedAtMs: Date.now(), recordingId: 'rec-b' });
      s.setTitle('Note', 'Second meeting');
    });

    complete('rec-a', 'a_summary.md');

    await new Promise((r) => setTimeout(r, 20));
    expect(h.update).not.toHaveBeenCalled();
    expect(useLiveDraftStore.getState().drafts.Note).toMatchObject({
      recordingId: 'rec-b',
      title: 'Second meeting',
    });
  });

  test('a name with surrounding spaces gets its live title', async () => {
    let answer: (v: unknown) => void = () => {};
    h.start.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    const { result } = renderHook(
      () => {
        useRecordingProcessingEffects();
        return useRecording();
      },
      { wrapper },
    );

    let started: Promise<unknown> = Promise.resolve();
    act(() => {
      started = result.current.startRecording('  Standup  ');
    });
    await waitFor(() => expect(h.start).toHaveBeenCalled());
    // Main keeps the name it was sent: the queue, the editor's draft and the
    // completion all carry it.
    const sessionName = h.start.mock.calls[0][0] as string;
    act(() => {
      const s = useLiveDraftStore.getState();
      s.ensure(sessionName, { startedAtMs: Date.now(), recordingId: null });
      s.setTitle(sessionName, 'Daily standup');
    });
    await act(async () => {
      answer({ success: true, recordingId: 'rec-s' });
      await started;
    });

    complete('rec-s', 's_summary.md', sessionName);

    await waitFor(() =>
      expect(h.update).toHaveBeenCalledWith('s_summary.md', { name: 'Daily standup' }),
    );
  });

  test('a rename by hand made before the recording started does not block its live title', async () => {
    renderHook(() => useRecordingProcessingEffects(), { wrapper });
    // The note was renamed by hand earlier in the session...
    noteManualRename('x_summary.md');
    // ...and a later recording continued into it with a title typed live.
    act(() => {
      const s = useLiveDraftStore.getState();
      s.ensure('Note', { startedAtMs: Date.now() + 1_000, recordingId: 'rec-c' });
      s.setTitle('Note', 'Quarterly plan');
    });

    complete('rec-c', 'x_summary.md');

    await waitFor(() =>
      expect(h.update).toHaveBeenCalledWith('x_summary.md', { name: 'Quarterly plan' }),
    );
  });

  test('a rename by hand made during the recording still wins over the live title', async () => {
    renderHook(() => useRecordingProcessingEffects(), { wrapper });
    act(() => {
      const s = useLiveDraftStore.getState();
      s.ensure('Note', { startedAtMs: Date.now() - 1_000, recordingId: 'rec-d' });
      s.setTitle('Note', 'Live title');
    });
    noteManualRename('d_summary.md');

    complete('rec-d', 'd_summary.md');

    await new Promise((r) => setTimeout(r, 20));
    expect(h.update).not.toHaveBeenCalled();
    expect(useLiveDraftStore.getState().drafts.Note).toBeUndefined();
  });

  test('a rename by hand counts when the note page saw the path through a symlink', async () => {
    renderHook(() => useRecordingProcessingEffects(), { wrapper });
    act(() => {
      const s = useLiveDraftStore.getState();
      s.ensure('Note', { startedAtMs: Date.now() - 1_000, recordingId: 'rec-e' });
      s.setTitle('Note', 'Live title');
    });
    // The note page holds the resolved path (get-meeting realpaths it), the
    // completion the path the backend saved under.
    noteManualRename('/private/var/steno/output/e_summary.md');

    complete('rec-e', '/var/steno/output/e_summary.md');

    await new Promise((r) => setTimeout(r, 20));
    expect(h.update).not.toHaveBeenCalled();
  });

  test('a new recording started while the previous one processes keeps its live title', async () => {
    h.start.mockResolvedValue({ success: true, recordingId: 'rec-b' });
    const { result } = renderHook(
      () => {
        useRecordingProcessingEffects();
        return useRecording();
      },
      { wrapper },
    );
    // A was titled live, stopped, and is still processing.
    act(() => {
      const s = useLiveDraftStore.getState();
      s.ensure('Note', { startedAtMs: Date.now() - 60_000, recordingId: 'rec-a' });
      s.setTitle('Note', 'Budget review');
    });
    // New note B under the same default name clears the 'Note' draft.
    await act(async () => {
      await result.current.startRecording();
    });
    expect(useLiveDraftStore.getState().drafts.Note?.title).not.toBe('Budget review');

    complete('rec-a', 'a_summary.md');

    await waitFor(() =>
      expect(h.update).toHaveBeenCalledWith('a_summary.md', { name: 'Budget review' }),
    );
  });

  test('a recording that takes over the name without startRecording leaves the earlier live title intact', async () => {
    renderHook(() => useRecordingProcessingEffects(), { wrapper });
    act(() => {
      const s = useLiveDraftStore.getState();
      s.ensure('Note', { startedAtMs: Date.now() - 60_000, recordingId: 'rec-a' });
      s.setTitle('Note', 'Budget review');
      // A start from the calendar toast: B's editor replaces A's draft.
      s.ensure('Note', { startedAtMs: Date.now(), recordingId: 'rec-b' });
      s.setTitle('Note', 'Design sync');
    });

    complete('rec-a', 'a_summary.md');
    await waitFor(() =>
      expect(h.update).toHaveBeenCalledWith('a_summary.md', { name: 'Budget review' }),
    );
    // B's own draft is untouched and still gets its title later.
    expect(useLiveDraftStore.getState().drafts.Note?.title).toBe('Design sync');
    complete('rec-b', 'b_summary.md');
    await waitFor(() =>
      expect(h.update).toHaveBeenCalledWith('b_summary.md', { name: 'Design sync' }),
    );
  });

  test('a parked live title is used once', async () => {
    renderHook(() => useRecordingProcessingEffects(), { wrapper });
    act(() => {
      const s = useLiveDraftStore.getState();
      s.ensure('Note', { startedAtMs: Date.now() - 60_000, recordingId: 'rec-a' });
      s.setTitle('Note', 'Budget review');
      s.ensure('Note', { startedAtMs: Date.now(), recordingId: 'rec-b' });
    });

    complete('rec-a', 'a_summary.md');
    await waitFor(() => expect(h.update).toHaveBeenCalledTimes(1));
    complete('rec-a', 'a_summary.md');
    await new Promise((r) => setTimeout(r, 20));
    expect(h.update).toHaveBeenCalledTimes(1);
  });
});
