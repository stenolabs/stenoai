import { describe, test, expect, beforeEach, vi } from 'vitest';
import * as React from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ProcessingCompleteEvent } from '@/lib/ipc';
import { summaryFailures } from '@/lib/meetingDetailState';
import {
  noteManualRename,
  parkLiveTitle,
  resetLiveTitleState,
  takePendingTitle,
  useLiveDraftStore,
} from './liveDraftStore';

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
      summaryDiscarded: () => () => {},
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
    resetLiveTitleState();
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

  test.each([undefined, 'windows-meeting-token'])('a name with surrounding spaces gets its live title (token: %s)', async (meetingToken) => {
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
      started = result.current.startRecording('  Standup  ', 'manual', undefined, meetingToken);
    });
    await waitFor(() => expect(h.start).toHaveBeenCalled());
    // Main keeps the name it was sent: the queue, the editor's draft and the
    // completion all carry it.
    const sessionName = h.start.mock.calls[0][0] as string;
    expect(sessionName).toBe('Standup');
    expect(h.start.mock.calls[0]).toEqual(meetingToken === undefined
      ? ['Standup', 'manual', undefined]
      : ['Standup', 'manual', undefined, meetingToken]);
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

  test('a start refused while A still records does not freeze A\'s title', async () => {
    h.start.mockRejectedValue(new Error('Recording already in progress'));
    const { result } = renderHook(
      () => {
        useRecordingProcessingEffects();
        return useRecording();
      },
      { wrapper },
    );
    act(() => {
      const s = useLiveDraftStore.getState();
      s.ensure('Note', { startedAtMs: Date.now() - 60_000, recordingId: 'rec-p1' });
      s.setTitle('Note', 'Q3');
    });
    // A URL-scheme start arrives while A records; main refuses it and the
    // draft comes back.
    await act(async () => {
      await expect(result.current.startRecording(undefined, 'url_scheme')).rejects.toThrow();
    });
    expect(useLiveDraftStore.getState().drafts.Note?.title).toBe('Q3');
    // A keeps recording and the user finishes the title.
    act(() => useLiveDraftStore.getState().setTitle('Note', 'Q3 Planning'));

    complete('rec-p1', 'p1_summary.md');

    await waitFor(() => expect(h.update).toHaveBeenCalled());
    expect(h.update).toHaveBeenCalledTimes(1);
    expect(h.update).toHaveBeenCalledWith('p1_summary.md', { name: 'Q3 Planning' });
  });

  test('a start refused while A still records keeps A\'s title reverted to the default', async () => {
    h.start.mockRejectedValue(new Error('Recording already in progress'));
    const { result } = renderHook(
      () => {
        useRecordingProcessingEffects();
        return useRecording();
      },
      { wrapper },
    );
    act(() => {
      const s = useLiveDraftStore.getState();
      s.ensure('Note', { startedAtMs: Date.now() - 60_000, recordingId: 'rec-p1b' });
      s.setTitle('Note', 'Q3');
    });
    await act(async () => {
      await expect(result.current.startRecording(undefined, 'url_scheme')).rejects.toThrow();
    });
    act(() => useLiveDraftStore.getState().setTitle('Note', 'Note'));

    complete('rec-p1b', 'p1b_summary.md');

    await new Promise((r) => setTimeout(r, 20));
    expect(h.update).not.toHaveBeenCalled();
  });

  test('a failed start does not bring back a draft whose recording completed meanwhile', async () => {
    let fail: (e: Error) => void = () => {};
    h.start.mockImplementation(() => new Promise((_, reject) => { fail = reject; }));
    const { result } = renderHook(
      () => {
        useRecordingProcessingEffects();
        return useRecording();
      },
      { wrapper },
    );
    act(() => {
      const s = useLiveDraftStore.getState();
      s.ensure('Note', { startedAtMs: Date.now() - 60_000, recordingId: 'rec-p2' });
      s.setTitle('Note', 'Budget review');
    });
    let started: Promise<unknown> = Promise.resolve();
    act(() => {
      started = result.current.startRecording();
    });
    await waitFor(() => expect(h.start).toHaveBeenCalled());
    // A finishes while B's start is still waiting, then B's start fails.
    complete('rec-p2', 'p2_summary.md');
    await waitFor(() =>
      expect(h.update).toHaveBeenCalledWith('p2_summary.md', { name: 'Budget review' }),
    );
    await act(async () => {
      fail(new Error('start failed'));
      await started.catch(() => {});
    });

    expect(useLiveDraftStore.getState().drafts.Note).toBeUndefined();
  });

  test('a rename by hand since the recording started also wins over a parked title', async () => {
    renderHook(() => useRecordingProcessingEffects(), { wrapper });
    act(() => {
      const s = useLiveDraftStore.getState();
      s.ensure('Note', { startedAtMs: Date.now() - 60_000, recordingId: 'rec-m' });
      s.setTitle('Note', 'Budget review');
      s.ensure('Note', { startedAtMs: Date.now(), recordingId: 'rec-m2' });
    });
    noteManualRename('m_summary.md');

    complete('rec-m', 'm_summary.md');

    await new Promise((r) => setTimeout(r, 20));
    expect(h.update).not.toHaveBeenCalled();
  });

  test('a failed completion uses up the parked title without renaming', async () => {
    renderHook(() => useRecordingProcessingEffects(), { wrapper });
    act(() => {
      const s = useLiveDraftStore.getState();
      s.ensure('Note', { startedAtMs: Date.now() - 60_000, recordingId: 'rec-f' });
      s.setTitle('Note', 'Budget review');
      s.ensure('Note', { startedAtMs: Date.now(), recordingId: 'rec-f2' });
    });
    act(() => {
      h.onComplete?.({
        success: false,
        sessionName: 'Note',
        recordingId: 'rec-f',
        message: 'failed',
      } as ProcessingCompleteEvent);
    });
    complete('rec-f', 'f_summary.md');

    await new Promise((r) => setTimeout(r, 20));
    expect(h.update).not.toHaveBeenCalled();
  });

  test('the recording\'s own draft wins over a stale parked title', async () => {
    renderHook(() => useRecordingProcessingEffects(), { wrapper });
    act(() => {
      const s = useLiveDraftStore.getState();
      s.ensure('Note', { startedAtMs: Date.now() - 60_000, recordingId: 'rec-o' });
      s.setTitle('Note', 'Old title');
    });
    // A title was parked for this recording, and its draft still exists with
    // a newer title.
    parkLiveTitle('Note', useLiveDraftStore.getState().drafts.Note);
    act(() => useLiveDraftStore.getState().setTitle('Note', 'New title'));

    complete('rec-o', 'o_summary.md');

    await waitFor(() => expect(h.update).toHaveBeenCalled());
    expect(h.update).toHaveBeenCalledTimes(1);
    expect(h.update).toHaveBeenCalledWith('o_summary.md', { name: 'New title' });
    expect(takePendingTitle('rec-o')).toBeUndefined();
  });

  test('a refused start drops the title it parked', async () => {
    h.start.mockRejectedValue(new Error('Recording already in progress'));
    const { result } = renderHook(() => useRecording(), { wrapper });
    act(() => {
      const s = useLiveDraftStore.getState();
      s.ensure('Note', { startedAtMs: Date.now() - 60_000, recordingId: 'rec-r' });
      s.setTitle('Note', 'Q3');
    });
    await act(async () => {
      await expect(result.current.startRecording(undefined, 'url_scheme')).rejects.toThrow();
    });

    expect(useLiveDraftStore.getState().drafts.Note?.recordingId).toBe('rec-r');
    expect(takePendingTitle('rec-r')).toBeUndefined();
  });

  test('a failed start after the previous recording completed leaves no draft of its own behind', async () => {
    let fail: (e: Error) => void = () => {};
    h.start.mockImplementation(() => new Promise((_, reject) => { fail = reject; }));
    const { result } = renderHook(
      () => {
        useRecordingProcessingEffects();
        return useRecording();
      },
      { wrapper },
    );
    act(() => {
      const s = useLiveDraftStore.getState();
      s.ensure('Note', { startedAtMs: Date.now() - 60_000, recordingId: 'rec-p3' });
      s.setTitle('Note', 'Budget review');
    });
    let started: Promise<unknown> = Promise.resolve();
    act(() => {
      started = result.current.startRecording();
    });
    await waitFor(() => expect(h.start).toHaveBeenCalled());
    // B's editor is open and the user types before B's start answers.
    act(() => {
      const s = useLiveDraftStore.getState();
      s.ensure('Note', { startedAtMs: Date.now(), recordingId: null });
      s.setTitle('Note', 'Design sync');
      s.setNotes('Note', 'notes typed in B');
    });
    complete('rec-p3', 'p3_summary.md');
    await act(async () => {
      fail(new Error('start failed'));
      await started.catch(() => {});
    });

    // A later same-named start (the calendar toast) must not inherit B's draft.
    expect(useLiveDraftStore.getState().drafts.Note).toBeUndefined();
  });

  test('a cancelled start puts the previous draft back and parks nothing', async () => {
    h.start.mockResolvedValue({ success: false, cancelled: true });
    const { result } = renderHook(
      () => {
        useRecordingProcessingEffects();
        return useRecording();
      },
      { wrapper },
    );
    act(() => {
      const s = useLiveDraftStore.getState();
      s.ensure('Note', { startedAtMs: Date.now() - 60_000, recordingId: 'rec-c' });
      s.setTitle('Note', 'Budget review');
    });
    await act(async () => {
      await result.current.startRecording();
    });

    expect(h.start).toHaveBeenCalledTimes(1);
    expect(useLiveDraftStore.getState().drafts.Note).toMatchObject({
      recordingId: 'rec-c',
      title: 'Budget review',
    });
    expect(takePendingTitle('rec-c')).toBeUndefined();

    complete('rec-c', 'c_summary.md');

    await waitFor(() =>
      expect(h.update).toHaveBeenCalledWith('c_summary.md', { name: 'Budget review' }),
    );
    expect(h.update).toHaveBeenCalledTimes(1);
  });

  test('an older start failing after a newer one succeeded leaves the newer draft alone', async () => {
    let failOlder: (e: Error) => void = () => {};
    let answerNewer: (v: unknown) => void = () => {};
    h.start
      .mockImplementationOnce(() => new Promise((_, reject) => { failOlder = reject; }))
      .mockImplementationOnce(() => new Promise((resolve) => { answerNewer = resolve; }));
    const { result } = renderHook(
      () => {
        useRecordingProcessingEffects();
        return useRecording();
      },
      { wrapper },
    );
    act(() => {
      const s = useLiveDraftStore.getState();
      s.ensure('Note', { startedAtMs: Date.now() - 60_000, recordingId: 'rec-x' });
      s.setTitle('Note', 'Q3');
    });
    let older: Promise<unknown> = Promise.resolve();
    act(() => {
      older = result.current.startRecording();
    });
    await waitFor(() => expect(h.start).toHaveBeenCalledTimes(1));
    let newer: Promise<unknown> = Promise.resolve();
    act(() => {
      newer = result.current.startRecording();
    });
    await waitFor(() => expect(h.start).toHaveBeenCalledTimes(2));
    // The newer recording's editor opens and the user types its title.
    act(() => {
      const s = useLiveDraftStore.getState();
      s.ensure('Note', { startedAtMs: Date.now(), recordingId: null });
      s.setTitle('Note', 'Design sync');
    });
    await act(async () => {
      answerNewer({ success: true, recordingId: 'rec-new' });
      await newer;
    });
    await act(async () => {
      failOlder(new Error('Recording already in progress'));
      await expect(older).rejects.toThrow();
    });

    expect(useLiveDraftStore.getState().drafts.Note).toMatchObject({
      recordingId: 'rec-new',
      title: 'Design sync',
    });

    // The first recording's title stayed parked and is still applied.
    complete('rec-x', 'x_summary.md');

    await waitFor(() =>
      expect(h.update).toHaveBeenCalledWith('x_summary.md', { name: 'Q3' }),
    );
    expect(h.update).toHaveBeenCalledTimes(1);
    expect(useLiveDraftStore.getState().drafts.Note?.recordingId).toBe('rec-new');
  });
});

test('a failed summary is remembered for its note until notes are generated', () => {
  summaryFailures.clear();
  window.location.hash = '#/meetings/processing';
  renderHook(() => useRecordingProcessingEffects(), { wrapper });
  const finish = (extra: Partial<ProcessingCompleteEvent>) => act(() => {
    h.onComplete?.({ success: true, sessionName: 'Note', summaryFile: 'a_summary.md', message: '', ...extra });
  });

  finish({ notesGenerated: false, error_code: 'generation_connection_failed' });
  expect(summaryFailures.get('a_summary.md')).toBe('generation_connection_failed');
  expect(window.location.hash).toBe('#/meetings/a_summary.md');
  // A template report is not the missing summary.
  finish({ report: true });
  expect(summaryFailures.get('a_summary.md')).toBe('generation_connection_failed');
  finish({ notesGenerated: true });
  expect(summaryFailures.has('a_summary.md')).toBe(false);
});
