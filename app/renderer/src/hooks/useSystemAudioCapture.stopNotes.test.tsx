import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import * as React from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useLiveDraftStore } from './liveDraftStore';

/**
 * The notes flushed when a recording stops must be the ones typed during that
 * recording. Stopping hands the file over asynchronously (close, then flush,
 * then queue), and a new recording can start inside that window: its start
 * clears the draft under the shared default name 'Note' and the editor opens
 * an empty, not yet bound draft for it. Reading the draft after the handoff
 * would flush the new recording's empty notes over the stopped one's.
 */

const h = vi.hoisted(() => ({
  rec: { status: 'idle', sessionName: 'Note', recordingId: null as string | null },
  closeFile: vi.fn(),
  saveNotes: vi.fn(async () => ({ success: true })),
  processSystemAudio: vi.fn(async () => ({ success: true })),
}));

vi.mock('./useRecording', () => ({
  useRecordingShellState: () => h.rec,
}));
vi.mock('./useModels', () => ({
  // Whisper: no live transcription tap, so no placeholder note saves A's notes.
  useTranscriptionEngine: () => ({ data: 'whisper' }),
}));
vi.mock('./useSettings', () => ({
  settingsKeys: { microphone: () => ['settings', 'microphone'] },
  useMicrophoneSetting: () => ({ data: { device_id: null, label: null } }),
  useSystemAudioSetting: () => ({ data: false }),
  // No loopback: the capture records mic-only, which keeps the fakes small.
  useSystemAudioSupport: () => ({ data: { supported: false } }),
  useSilenceAutoStopSetting: () => ({ data: { enabled: false, minutes: 15 } }),
}));
vi.mock('@/lib/ipc', () => ({
  ipc: () => ({
    settings: {
      getMicrophone: async () => ({ success: true, device_id: null, label: null }),
    },
    recording: {
      reportSystemAudioState: vi.fn(),
      claimSystemAudioCapture: async () => ({ success: true }),
      disableLoopbackAudio: async () => ({ success: true }),
      openSystemAudioFile: async () => ({ success: true }),
      appendSystemAudioChunk: async () => ({ success: true }),
      closeSystemAudioFile: h.closeFile,
      processSystemAudio: h.processSystemAudio,
      reportCaptureError: vi.fn(),
    },
    meetings: { saveNotes: h.saveNotes },
    on: { recordingStopRequested: () => () => {}, callMicrophone: () => () => {} },
    liveTranscript: { stop: vi.fn(), pushChunk: vi.fn() },
  }),
}));

import { useSystemAudioCapture } from './useSystemAudioCapture';

const fakeStream = () => ({ getTracks: () => [{ stop: () => {} }], getAudioTracks: () => [] });
const fakeNode = () => ({
  connect: () => {},
  gain: { value: 1 },
  fftSize: 512,
  getByteTimeDomainData: () => {},
});

class FakeAudioContext {
  state = 'running';
  createMediaStreamSource = fakeNode;
  createGain = fakeNode;
  createChannelMerger = fakeNode;
  createAnalyser = fakeNode;
  createMediaStreamDestination = () => ({ ...fakeNode(), stream: fakeStream() });
  close = async () => {
    this.state = 'closed';
  };
}

class FakeMediaRecorder {
  static isTypeSupported = () => true;
  static last: FakeMediaRecorder | null = null;
  state = 'inactive';
  ondataavailable: ((e: unknown) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor() {
    FakeMediaRecorder.last = this;
  }
  start() {
    this.state = 'recording';
  }
  stop() {
    this.state = 'inactive';
    queueMicrotask(() => this.onstop?.());
  }
}

function wrapper({ children }: { children: React.ReactNode }) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

describe('useSystemAudioCapture stop handoff notes', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    h.rec = { status: 'idle', sessionName: 'Note', recordingId: null };
    FakeMediaRecorder.last = null;
    useLiveDraftStore.setState({ drafts: {} });
    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: Object.assign(new EventTarget(), { getUserMedia: vi.fn(async () => fakeStream()) }),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, 'mediaDevices');
  });

  test("a recording started during the stop handoff does not replace the stopped one's notes", async () => {
    let finishClose: (v: { success: boolean; filePath: string }) => void = () => {};
    h.closeFile.mockImplementation(
      () => new Promise((resolve) => { finishClose = resolve; }),
    );

    // Recording A, with notes typed into its bound draft.
    h.rec = { status: 'recording', sessionName: 'Note', recordingId: 'rec-a' };
    const store = useLiveDraftStore.getState();
    store.ensure('Note', { startedAtMs: 0, recordingId: 'rec-a' });
    store.setNotes('Note', 'notes from A');
    const { rerender } = renderHook(() => useSystemAudioCapture(), { wrapper });
    await waitFor(() => expect(FakeMediaRecorder.last?.state).toBe('recording'));

    // Stop A. The file close is still pending, so the handoff has not
    // flushed anything yet.
    h.rec = { status: 'processing', sessionName: 'Note', recordingId: null };
    rerender();
    await waitFor(() => expect(h.closeFile).toHaveBeenCalled());

    // New note B: startRecording clears the 'Note' draft, the editor opens an
    // empty one before B's recording id arrives.
    act(() => {
      const s = useLiveDraftStore.getState();
      s.clear('Note');
      s.ensure('Note', { startedAtMs: 1, recordingId: null });
    });

    await act(async () => {
      finishClose({ success: true, filePath: '/rec/a.webm' });
    });
    await waitFor(() => expect(h.processSystemAudio).toHaveBeenCalledWith('/rec/a.webm', 'Note'));

    expect(h.saveNotes).toHaveBeenCalledTimes(1);
    expect(h.saveNotes).toHaveBeenCalledWith('Note', 'notes from A');
  });
});
