import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import * as React from 'react';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

/**
 * Linux: a start that was stopped while pw-record was still coming up fails
 * late. Main has a single pw-record, so its cleanup must not reach into the
 * recording that has started in the meantime.
 */

const h = vi.hoisted(() => ({
  rec: { status: 'idle', sessionName: 'Note', recordingId: null as string | null },
  startLinux: vi.fn(),
  stopLinuxLoopback: vi.fn(async () => ({ success: true })),
  micOnly: vi.fn(async () => ({ success: true })),
}));

vi.mock('@/lib/utils', async (original) => ({
  ...(await original<typeof import('@/lib/utils')>()),
  isMac: false,
  isLinux: true,
  isWindows: false,
}));
vi.mock('@/lib/linuxLoopbackStream', () => ({ startLinuxLoopbackStream: h.startLinux }));
vi.mock('./useRecording', () => ({ useRecordingShellState: () => h.rec }));
vi.mock('./useModels', () => ({ useTranscriptionEngine: () => ({ data: 'whisper' }) }));
vi.mock('./useSettings', () => ({
  settingsKeys: { microphone: () => ['settings', 'microphone'] },
  useMicrophoneSetting: () => ({ data: { device_id: null, label: null } }),
  useSystemAudioSetting: () => ({ data: true }),
  useSystemAudioSupport: () => ({ data: { supported: true } }),
  useSilenceAutoStopSetting: () => ({ data: { enabled: false, minutes: 15 } }),
}));
vi.mock('@/lib/ipc', () => ({
  ipc: () => ({
    settings: {
      getMicrophone: async () => ({ success: true, device_id: null, label: null }),
      showSystemAudioMicOnlyNotification: h.micOnly,
    },
    recording: {
      reportSystemAudioState: vi.fn(),
      reportLoopbackStatus: vi.fn(),
      reportCaptureError: vi.fn(),
      claimSystemAudioCapture: async () => ({ success: true }),
      disableLoopbackAudio: async () => ({ success: true }),
      stopLinuxLoopback: h.stopLinuxLoopback,
      // Never resolves: the second recording stays in its start.
      openSystemAudioFile: () => new Promise(() => {}),
      closeSystemAudioFile: async () => ({ success: true }),
    },
    on: { recordingStopRequested: () => () => {}, callMicrophone: () => () => {} },
    liveTranscript: { stop: vi.fn(), pushChunk: vi.fn() },
  }),
}));

import { useSystemAudioCapture } from './useSystemAudioCapture';

const fakeStream = () => {
  const audio = { kind: 'audio', stop: vi.fn() };
  return { audio, getTracks: () => [audio], getAudioTracks: () => [audio] };
};
const fakeNode = () => ({ connect: () => {}, gain: { value: 1 } });
class FakeAudioContext {
  state = 'running';
  createMediaStreamSource = fakeNode;
  createGain = fakeNode;
  createChannelMerger = fakeNode;
  createMediaStreamDestination = () => ({ ...fakeNode(), stream: fakeStream() });
  close = async () => { this.state = 'closed'; };
}

function Wrapper({ children }: { children: React.ReactNode }) {
  const [qc] = React.useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

describe('useSystemAudioCapture on Linux', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('AudioContext', FakeAudioContext);
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: Object.assign(new EventTarget(), { getUserMedia: async () => fakeStream() }),
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, 'mediaDevices');
  });

  test("a stopped start that fails late leaves the next recording's pw-record alone", async () => {
    let failFirst: (e: Error) => void = () => {};
    const second = { stream: fakeStream(), stop: vi.fn(async () => {}) };
    h.startLinux
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { failFirst = reject; }))
      .mockResolvedValueOnce(second);

    h.rec = { status: 'recording', sessionName: 'Note', recordingId: 'a' };
    const { rerender } = renderHook(() => useSystemAudioCapture(), { wrapper: Wrapper });
    await settle();
    h.rec = { status: 'processing', sessionName: 'Note', recordingId: null };
    rerender();
    await settle();
    h.rec = { status: 'recording', sessionName: 'Note', recordingId: 'b' };
    rerender();
    await settle();
    expect(h.startLinux).toHaveBeenCalledTimes(2);

    failFirst(new Error('pw-record failed'));
    await settle();
    expect(second.stop).not.toHaveBeenCalled();
    expect(second.stream.audio.stop).not.toHaveBeenCalled();
    expect(h.stopLinuxLoopback).not.toHaveBeenCalled();
    expect(h.micOnly).not.toHaveBeenCalled();
  });
});
