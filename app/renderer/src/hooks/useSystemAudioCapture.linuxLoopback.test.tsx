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
  openFile: vi.fn(),
  stop: vi.fn(async () => ({ success: true })),
  captureError: vi.fn(),
  getUserMedia: vi.fn(),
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
      showSystemAudioOnlyNotification: async () => ({ success: true }),
      showMicrophoneChangedNotification: async () => ({ success: true }),
    },
    recording: {
      reportSystemAudioState: vi.fn(),
      reportLoopbackStatus: vi.fn(),
      reportCaptureError: h.captureError,
      stop: h.stop,
      getCallMicrophone: async () => ({ success: true, label: null }),
      claimSystemAudioCapture: async () => ({ success: true }),
      disableLoopbackAudio: async () => ({ success: true }),
      stopLinuxLoopback: h.stopLinuxLoopback,
      openSystemAudioFile: h.openFile,
      closeSystemAudioFile: async () => ({ success: true }),
    },
    on: { recordingStopRequested: () => () => {}, callMicrophone: () => () => {} },
    liveTranscript: { stop: vi.fn(), pushChunk: vi.fn() },
  }),
}));

import { useSystemAudioCapture } from './useSystemAudioCapture';

const fakeStream = () => {
  const audio = {
    kind: 'audio', stop: vi.fn(), getSettings: () => ({}), onended: null as (() => void) | null,
  };
  return { audio, getTracks: () => [audio], getAudioTracks: () => [audio] };
};
const fakeNode = () => ({
  connect: () => {}, disconnect: () => {}, gain: { value: 1 }, getByteTimeDomainData: () => {},
});
class FakeAudioContext {
  state = 'running';
  createMediaStreamSource = fakeNode;
  createGain = fakeNode;
  createChannelMerger = fakeNode;
  createAnalyser = fakeNode;
  createMediaStreamDestination = () => ({ ...fakeNode(), stream: fakeStream() });
  close = async () => { this.state = 'closed'; };
}
class FakeMediaRecorder {
  static isTypeSupported = () => true;
  state = 'inactive';
  onstop: (() => void) | null = null;
  start() { this.state = 'recording'; }
  stop() { this.state = 'inactive'; queueMicrotask(() => this.onstop?.()); }
}

function Wrapper({ children }: { children: React.ReactNode }) {
  const [qc] = React.useState(() => new QueryClient({ defaultOptions: { queries: { retry: false } } }));
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

describe('useSystemAudioCapture on Linux', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Never resolves: the recording stays in its start.
    h.openFile.mockImplementation(() => new Promise(() => {}));
    h.getUserMedia.mockImplementation(async () => fakeStream());
    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: Object.assign(new EventTarget(), { getUserMedia: h.getUserMedia }),
    });
  });
  afterEach(() => {
    vi.useRealTimers();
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

  describe('pw-record that ends during the recording', () => {
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const noMicrophone = () => {
      h.getUserMedia.mockRejectedValue(new DOMException('Requested device not found', 'NotFoundError'));
    };
    const start = async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
      h.openFile.mockResolvedValue({ success: true });
      h.startLinux.mockResolvedValueOnce({ stream: fakeStream(), stop: vi.fn(async () => {}) });
      h.rec = { status: 'recording', sessionName: 'Note', recordingId: 'a' };
      const view = renderHook(() => useSystemAudioCapture(), { wrapper: Wrapper });
      await advance(0);
      const { onEnded } = h.startLinux.mock.calls[0][0];
      return { view, end: () => onEnded({ code: 1, signal: null }) };
    };

    test('leaves the microphone, and says so', async () => {
      const { end } = await start();
      end();
      await advance(60_000);
      expect(h.micOnly).toHaveBeenCalledTimes(1);
      expect(h.stop).not.toHaveBeenCalled();
    });

    test('stops a recording that has lost its microphone before', async () => {
      const microphone = fakeStream();
      h.getUserMedia.mockResolvedValueOnce(microphone);
      const { end } = await start();
      noMicrophone();
      microphone.audio.onended!();
      await advance(30_000);
      end();
      await advance(9_000);
      expect(h.stop).not.toHaveBeenCalled();
      await advance(1_000);
      expect(h.stop).toHaveBeenCalledTimes(1);
      expect(h.captureError.mock.calls).toEqual([[expect.any(String), undefined, 'sources-lost']]);
      expect(h.micOnly).not.toHaveBeenCalled();
    });

    test('stops a recording that loses its microphone after', async () => {
      const microphone = fakeStream();
      h.getUserMedia.mockResolvedValueOnce(microphone);
      const { end } = await start();
      end();
      await advance(30_000);
      expect(h.micOnly).toHaveBeenCalledTimes(1);
      noMicrophone();
      microphone.audio.onended!();
      await advance(5_000);
      expect(h.stop).not.toHaveBeenCalled();
      await advance(20_000);
      expect(h.stop).toHaveBeenCalledTimes(1);
    });

    test.each([
      ['after', ['system', 'microphone']],
      ['before', ['microphone', 'system']],
    ])('stops once while devices keep coming and going, the microphone lost %s', async (_when, order) => {
      const microphone = fakeStream();
      h.getUserMedia.mockResolvedValueOnce(microphone);
      const { end } = await start();
      noMicrophone();
      for (const source of order) {
        if (source === 'system') end();
        else microphone.audio.onended!();
        await advance(1_000);
      }
      for (let i = 0; i < 10; i++) {
        navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
        await advance(2_000);
        if (i === 3) expect(h.stop).not.toHaveBeenCalled(); // 9 s
      }
      expect(h.stop).toHaveBeenCalledTimes(1);
      await advance(30_000);
      expect(h.stop).toHaveBeenCalledTimes(1);
    });

    test('goes on with a microphone that comes after a failed stop', async () => {
      h.stop.mockResolvedValueOnce({ success: false });
      const microphone = fakeStream();
      h.getUserMedia.mockResolvedValueOnce(microphone);
      const { end } = await start();
      end();
      noMicrophone();
      microphone.audio.onended!();
      await advance(30_000);
      expect(h.stop).toHaveBeenCalledTimes(1);
      h.getUserMedia.mockImplementation(async () => fakeStream());
      navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
      await advance(30_000);
      expect(h.stop).toHaveBeenCalledTimes(1);
    });

    test('goes on when a microphone lost after it comes back in time', async () => {
      const microphone = fakeStream();
      h.getUserMedia.mockResolvedValueOnce(microphone);
      const { end } = await start();
      end();
      noMicrophone();
      microphone.audio.onended!();
      await advance(5_000);
      h.getUserMedia.mockImplementation(async () => fakeStream());
      navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
      await advance(30_000);
      expect(h.stop).not.toHaveBeenCalled();
    });

    test('goes on with a microphone that comes back in time', async () => {
      noMicrophone();
      const { end } = await start();
      end();
      h.getUserMedia.mockImplementation(async () => fakeStream());
      navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
      await advance(20_000);
      expect(h.stop).not.toHaveBeenCalled();
      expect(h.micOnly).toHaveBeenCalledTimes(1);
    });

    test('leaves the next recording alone when this one is stopped meanwhile', async () => {
      noMicrophone();
      const { view, end } = await start();
      end();
      h.rec = { status: 'processing', sessionName: 'Note', recordingId: null };
      view.rerender();
      await advance(20_000);
      expect(h.stop).not.toHaveBeenCalled();
      expect(h.captureError).not.toHaveBeenCalled();
    });
  });
});
