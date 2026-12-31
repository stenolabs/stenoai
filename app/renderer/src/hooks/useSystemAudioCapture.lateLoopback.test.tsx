import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import * as React from 'react';
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';

/**
 * System audio that is still being requested while the recording already runs
 * (#694): who owns the stream when the recording ends first, and what the user
 * is told. The audio path itself is covered by late-system-audio.t1.
 */

const h = vi.hoisted(() => ({
  rec: { status: 'idle', sessionName: 'Note', recordingId: null as string | null },
  systemAudioOn: true,
  supported: true,
  windows: false,
  getSystemAudio: vi.fn(),
  openFile: vi.fn(),
  micOnly: vi.fn(async (_payload?: unknown) => ({ success: true })),
  captureError: vi.fn(),
  heard: vi.fn(),
  stop: vi.fn(async () => ({ success: true })),
  reportState: vi.fn(),
  getUserMedia: vi.fn(),
  getDisplayMedia: vi.fn(),
}));

vi.mock('@/lib/utils', async (original) => ({
  ...(await original<typeof import('@/lib/utils')>()),
  get isMac() { return !h.windows; },
  isLinux: false,
  get isWindows() { return h.windows; },
}));
vi.mock('./useRecording', () => ({ useRecordingShellState: () => h.rec }));
vi.mock('./useModels', () => ({ useTranscriptionEngine: () => ({ data: 'whisper' }) }));
vi.mock('./useSettings', () => ({
  settingsKeys: {
    microphone: () => ['settings', 'microphone'],
    systemAudio: () => ['settings', 'systemAudio'],
  },
  useMicrophoneSetting: () => ({ data: { device_id: null, label: null } }),
  useSystemAudioSetting: () => ({ data: h.systemAudioOn }),
  useSystemAudioSupport: () => ({ data: { supported: h.supported } }),
  useSilenceAutoStopSetting: () => ({ data: { enabled: false, minutes: 15 } }),
}));
vi.mock('@/lib/ipc', () => ({
  ipc: () => ({
    settings: {
      getMicrophone: async () => ({ success: true, device_id: null, label: null }),
      getSystemAudio: h.getSystemAudio,
      showSystemAudioMicOnlyNotification: h.micOnly,
      showSystemAudioOnlyNotification: async () => ({ success: true }),
      showMicrophoneChangedNotification: async () => ({ success: true }),
    },
    recording: {
      reportSystemAudioState: h.reportState,
      reportLoopbackStatus: vi.fn(),
      reportSystemAudioHeard: h.heard,
      stop: h.stop,
      reportCaptureError: h.captureError,
      claimSystemAudioCapture: async () => ({ success: true }),
      enableLoopbackAudio: async () => ({ success: true }),
      disableLoopbackAudio: async () => ({ success: true }),
      openSystemAudioFile: h.openFile,
      appendSystemAudioChunk: async () => ({ success: true }),
      closeSystemAudioFile: async () => ({ success: true }),
      processSystemAudio: async () => ({ success: true }),
    },
    meetings: { saveNotes: async () => ({ success: true }) },
    on: { recordingStopRequested: () => () => {}, callMicrophone: () => () => {} },
    liveTranscript: { stop: vi.fn(), pushChunk: vi.fn() },
  }),
}));

import { useSystemAudioCapture } from './useSystemAudioCapture';

const fakeStream = (label = 'mic') => {
  const audio = {
    kind: 'audio', getSettings: () => ({}), stop: vi.fn(), onended: null as (() => void) | null,
  };
  return {
    label,
    audio,
    getTracks: () => [audio],
    getAudioTracks: () => [audio],
    getVideoTracks: () => [],
  };
};
const sources = vi.fn();
const fakeNode = () => ({
  connect: () => {}, disconnect: () => {}, gain: { value: 1 }, fftSize: 512,
  getByteTimeDomainData: () => {}, getFloatTimeDomainData: () => {},
});
class FakeAudioContext {
  state = 'running';
  createMediaStreamSource = (s: { label: string }) => { sources(s.label); return fakeNode(); };
  createGain = fakeNode;
  createChannelMerger = fakeNode;
  createAnalyser = fakeNode;
  createMediaStreamDestination = () => ({ ...fakeNode(), stream: fakeStream('mix') });
  close = async () => { this.state = 'closed'; };
}
class FakeMediaRecorder {
  static isTypeSupported = () => true;
  state = 'inactive';
  onstop: (() => void) | null = null;
  static failStart = false;
  start() {
    if (FakeMediaRecorder.failStart) throw new Error('recorder refused');
    this.state = 'recording';
  }
  pause() { this.state = 'paused'; }
  stop() { this.state = 'inactive'; queueMicrotask(() => this.onstop?.()); }
}

function Wrapper({ children }: { children: React.ReactNode }) {
  const [qc] = React.useState(() => new QueryClient({ defaultOptions: { queries: { retry: 1 } } }));
  return <QueryClientProvider client={qc}>{children}</QueryClientProvider>;
}

/** getDisplayMedia calls that stay open until the test settles them. */
function holdRequests() {
  const open: { resolve: (s: unknown) => void; reject: (e: unknown) => void }[] = [];
  h.getDisplayMedia.mockImplementation(
    () => new Promise((resolve, reject) => { open.push({ resolve, reject }); }),
  );
  return open;
}
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const isLive = (id: string) => h.reportState.mock.calls.some(([on, rid]) => on === true && rid === id);
const timeout = () => new DOMException('Timeout starting video source', 'AbortError');

function record(id: string) {
  h.rec = { status: 'recording', sessionName: 'Note', recordingId: id };
}

let qc: QueryClient | null = null;

describe('useSystemAudioCapture with late system audio (#694)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
    vi.clearAllMocks();
    h.systemAudioOn = true;
    h.supported = true;
    h.windows = false;
    FakeMediaRecorder.failStart = false;
    h.getSystemAudio.mockImplementation(async () => ({ success: true, system_audio_enabled: true }));
    h.openFile.mockImplementation(async () => ({ success: true }));
    h.getUserMedia.mockImplementation(async () => fakeStream());
    vi.stubGlobal('AudioContext', FakeAudioContext);
    vi.stubGlobal('MediaRecorder', FakeMediaRecorder);
    Object.defineProperty(navigator, 'mediaDevices', {
      configurable: true,
      value: Object.assign(new EventTarget(), { getUserMedia: h.getUserMedia, getDisplayMedia: h.getDisplayMedia }),
    });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(navigator, 'mediaDevices');
  });

  test('waits 1.5 s for system audio, then records and lets it join', async () => {
    const open = holdRequests();
    record('a');
    renderHook(() => useSystemAudioCapture(), { wrapper: Wrapper });
    await advance(1_400);
    expect(isLive('a')).toBe(false);
    await advance(200);
    expect(isLive('a')).toBe(true);
    expect(sources).not.toHaveBeenCalledWith('system');

    open[0].resolve(fakeStream('system'));
    await advance(0);
    expect(sources).toHaveBeenCalledWith('system');
  });

  test('a setting that is still loading holds back system audio, not the microphone', async () => {
    let answer: (v: unknown) => void = () => {};
    h.getSystemAudio.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    record('a');
    renderHook(() => useSystemAudioCapture(), { wrapper: Wrapper });
    await advance(2_000);
    expect(isLive('a')).toBe(true);
    expect(h.getDisplayMedia).not.toHaveBeenCalled();
    answer({ success: true, system_audio_enabled: false });
    await advance(20_000);
    expect(h.getDisplayMedia).not.toHaveBeenCalled();
    expect(h.micOnly).not.toHaveBeenCalled();
  });

  test('a late "on" lets system audio join the running recording', async () => {
    let answer: (v: unknown) => void = () => {};
    h.getSystemAudio.mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    h.getDisplayMedia.mockImplementation(async () => fakeStream('system'));
    record('a');
    renderHook(() => useSystemAudioCapture(), { wrapper: Wrapper });
    await advance(2_000);
    expect(isLive('a')).toBe(true);
    answer({ success: true, system_audio_enabled: true });
    await advance(0);
    expect(sources).toHaveBeenCalledWith('system');
  });

  test('a settings read that keeps failing records the microphone only and says so', async () => {
    h.getSystemAudio.mockImplementation(async () => ({ success: false, error: 'spawn failed' }));
    record('a');
    renderHook(() => useSystemAudioCapture(), { wrapper: Wrapper });
    await advance(100);
    expect(isLive('a')).toBe(true);
    expect(h.getSystemAudio).toHaveBeenCalledTimes(2);
    expect(h.getDisplayMedia).not.toHaveBeenCalled();
    expect(h.micOnly.mock.calls).toEqual([[{ permissionDenied: false }]]);
  });

  test('a recording that has ended does not ask for the setting again', async () => {
    let fail: (v: unknown) => void = () => {};
    h.getSystemAudio.mockImplementationOnce(() => new Promise((resolve) => { fail = resolve; }));
    record('a');
    const { rerender } = renderHook(() => useSystemAudioCapture(), { wrapper: Wrapper });
    await advance(2_000);
    h.rec = { status: 'processing', sessionName: 'Note', recordingId: null };
    rerender();
    await advance(0);
    fail({ success: false, error: 'did not answer' });
    await advance(100);
    expect(h.getSystemAudio).toHaveBeenCalledTimes(1);
    expect(h.micOnly).not.toHaveBeenCalled();
  });

  test('a recording that joins a failing settings read asks again itself', async () => {
    let failFirst: (v: unknown) => void = () => {};
    h.getSystemAudio.mockImplementationOnce(() => new Promise((resolve) => { failFirst = resolve; }));
    h.getDisplayMedia.mockImplementation(async () => fakeStream('system'));
    record('a');
    const { rerender } = renderHook(() => useSystemAudioCapture(), { wrapper: Wrapper });
    await advance(2_000);
    h.rec = { status: 'processing', sessionName: 'Note', recordingId: null };
    rerender();
    await advance(0);
    record('b');
    rerender();
    await advance(100);
    expect(h.getSystemAudio).toHaveBeenCalledTimes(1); // shared
    failFirst({ success: false, error: 'did not answer' });
    await advance(100);
    expect(sources).toHaveBeenCalledWith('system');
    expect(h.micOnly).not.toHaveBeenCalled();
  });

  test('a Mac without support does not wait for the setting', async () => {
    h.supported = false;
    h.getSystemAudio.mockImplementation(() => new Promise(() => {}));
    record('a');
    renderHook(() => useSystemAudioCapture(), { wrapper: Wrapper });
    await advance(100);
    expect(isLive('a')).toBe(true);
    expect(h.micOnly).not.toHaveBeenCalled();
  });

  test('"not supported" that arrives during the start is respected', async () => {
    let grantMic: (s: unknown) => void = () => {};
    h.getUserMedia.mockImplementation(() => new Promise((resolve) => { grantMic = resolve; }));
    record('a');
    const { rerender } = renderHook(() => useSystemAudioCapture(), { wrapper: Wrapper });
    await advance(100);
    h.supported = false;
    rerender();
    grantMic(fakeStream());
    await advance(2_000);
    expect(isLive('a')).toBe(true);
    expect(h.getDisplayMedia).not.toHaveBeenCalled();
    expect(h.micOnly).not.toHaveBeenCalled();
  });

  test('the switch no longer matters once the recording has started', async () => {
    let grantMic: (s: unknown) => void = () => {};
    h.getUserMedia.mockImplementation(() => new Promise((resolve) => { grantMic = resolve; }));
    h.getDisplayMedia.mockImplementation(async () => fakeStream('system'));
    record('a');
    const { rerender } = renderHook(
      () => { qc = useQueryClient(); useSystemAudioCapture(); },
      { wrapper: Wrapper },
    );
    await advance(100);
    h.systemAudioOn = false;
    qc!.setQueryData(['settings', 'systemAudio'], false);
    rerender();
    grantMic(fakeStream());
    await advance(100);
    expect(sources).toHaveBeenCalledWith('system');
  });

  test('stopping during the grace period releases the audio and never records', async () => {
    const open = holdRequests();
    record('a');
    const { rerender } = renderHook(() => useSystemAudioCapture(), { wrapper: Wrapper });
    await advance(500);
    h.rec = { status: 'processing', sessionName: 'Note', recordingId: null };
    rerender();
    const late = fakeStream('system');
    open[0].resolve(late);
    await advance(2_000);
    expect(late.audio.stop).toHaveBeenCalled();
    expect(h.openFile).not.toHaveBeenCalled();
  });

  test('audio arriving for a stopped recording is released, not given to the next one', async () => {
    const open = holdRequests();
    record('a');
    const { rerender } = renderHook(() => useSystemAudioCapture(), { wrapper: Wrapper });
    await advance(2_000);
    h.rec = { status: 'processing', sessionName: 'Note', recordingId: null };
    rerender();
    await advance(0);
    record('b');
    rerender();
    await advance(2_000);
    expect(isLive('b')).toBe(true);

    const [forA, forB] = [fakeStream('system-a'), fakeStream('system-b')];
    open[0].resolve(forA);
    open[1].resolve(forB);
    await advance(0);
    expect(forA.audio.stop).toHaveBeenCalled();
    expect(sources).not.toHaveBeenCalledWith('system-a');
    expect(sources).toHaveBeenCalledWith('system-b');
    expect(forB.audio.stop).not.toHaveBeenCalled();
  });

  test('audio arriving after unmount is released', async () => {
    const open = holdRequests();
    record('a');
    const { unmount } = renderHook(() => useSystemAudioCapture(), { wrapper: Wrapper });
    await advance(2_000);
    unmount();
    const late = fakeStream('system');
    open[0].resolve(late);
    await advance(0);
    expect(late.audio.stop).toHaveBeenCalled();
  });

  test('a failed start releases late audio and shows no mic-only notice', async () => {
    const open = holdRequests();
    h.openFile.mockImplementation(async () => ({ success: false, error: 'disk full' }));
    record('a');
    renderHook(() => useSystemAudioCapture(), { wrapper: Wrapper });
    await advance(2_000);
    expect(h.captureError).toHaveBeenCalledTimes(1);
    const late = fakeStream('system');
    open[0].resolve(late);
    await advance(0);
    expect(late.audio.stop).toHaveBeenCalled();
    expect(h.micOnly).not.toHaveBeenCalled();
  });

  test('a denied permission is reported only once the recording runs', async () => {
    h.getDisplayMedia.mockRejectedValue(new DOMException('Permission denied', 'NotAllowedError'));
    FakeMediaRecorder.failStart = true;
    record('a');
    const { rerender } = renderHook(() => useSystemAudioCapture(), { wrapper: Wrapper });
    await advance(0);
    expect(h.captureError).toHaveBeenCalledTimes(1);
    expect(h.micOnly).not.toHaveBeenCalled();

    FakeMediaRecorder.failStart = false;
    record('b');
    rerender();
    await advance(0);
    expect(isLive('b')).toBe(true);
    expect(h.micOnly.mock.calls).toEqual([[{ permissionDenied: true }]]);
  });

  test('a lasting timeout does not blame the permission', async () => {
    h.getDisplayMedia.mockImplementation(async () => { throw timeout(); });
    record('a');
    renderHook(() => useSystemAudioCapture(), { wrapper: Wrapper });
    await advance(10_000);
    expect(h.getDisplayMedia).toHaveBeenCalledTimes(3);
    expect(h.micOnly.mock.calls).toEqual([[{ permissionDenied: false }]]);
  });

  test('without a microphone the request is repeated once before the start fails', async () => {
    h.getUserMedia.mockRejectedValue(new DOMException('Requested device not found', 'NotFoundError'));
    h.getDisplayMedia.mockImplementation(async () => { throw timeout(); });
    record('a');
    renderHook(() => useSystemAudioCapture(), { wrapper: Wrapper });
    await advance(10_000);
    expect(h.getDisplayMedia).toHaveBeenCalledTimes(2);
    // The error's name is covered by no-microphone.t1 (jsdom's DOMException
    // is not an Error, so the hook cannot read it here).
    expect(h.captureError).toHaveBeenCalledTimes(1);
    expect(h.micOnly).not.toHaveBeenCalled();
  });

  describe('system audio that ends for good during the recording', () => {
    const lose = async () => {
      const system = fakeStream('system');
      h.getDisplayMedia.mockResolvedValueOnce(system).mockImplementation(async () => { throw timeout(); });
      record('a');
      const { rerender } = renderHook(() => useSystemAudioCapture(), { wrapper: Wrapper });
      await advance(0);
      expect(isLive('a')).toBe(true);
      system.audio.onended!();
      await advance(9_000);
      return rerender;
    };
    const noMicrophone = () => {
      h.getUserMedia.mockRejectedValue(new DOMException('Requested device not found', 'NotFoundError'));
    };

    test('leaves the microphone, and says so', async () => {
      await lose();
      expect(h.micOnly).toHaveBeenCalledTimes(1);
      await advance(60_000);
      expect(h.stop).not.toHaveBeenCalled();
    });

    test('stops a recording without a microphone, which would go on in silence', async () => {
      noMicrophone();
      await lose();
      await advance(10_000);
      expect(h.stop).toHaveBeenCalledTimes(1);
      expect(h.captureError.mock.calls).toEqual([[expect.any(String), undefined, 'sources-lost']]);
      expect(h.micOnly).not.toHaveBeenCalled();
    });

    test('goes on with a microphone that comes back meanwhile', async () => {
      noMicrophone();
      await lose();
      h.getUserMedia.mockImplementation(async () => fakeStream());
      navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
      await advance(10_000);
      expect(h.stop).not.toHaveBeenCalled();
      expect(h.micOnly).toHaveBeenCalledTimes(1);
    });

    test('stops too when the microphone is lost after it', async () => {
      const microphone = fakeStream();
      h.getUserMedia.mockResolvedValueOnce(microphone);
      await lose();
      await advance(30_000);
      expect(h.micOnly).toHaveBeenCalledTimes(1);
      noMicrophone();
      microphone.audio.onended!();
      await advance(9_000);
      expect(h.stop).not.toHaveBeenCalled();
      await advance(1_000);
      expect(h.stop).toHaveBeenCalledTimes(1);
      await advance(30_000);
      expect(h.stop).toHaveBeenCalledTimes(1);
    });

    test('waits anew when that microphone goes away again', async () => {
      noMicrophone();
      await lose();
      const microphone = fakeStream();
      h.getUserMedia.mockImplementation(async () => microphone);
      navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
      await advance(4_000);
      noMicrophone();
      microphone.audio.onended!();
      await advance(9_000);
      expect(h.stop).not.toHaveBeenCalled();
      await advance(3_000);
      expect(h.stop).toHaveBeenCalledTimes(1);
    });

    test('does not wait longer for devices that are no microphone', async () => {
      noMicrophone();
      await lose();
      for (let i = 0; i < 6; i++) {
        navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
        await advance(2_000);
      }
      expect(h.stop).toHaveBeenCalledTimes(1);
    });

    test('does not claim to have stopped when that failed', async () => {
      noMicrophone();
      h.stop.mockResolvedValueOnce({ success: false });
      await lose();
      await advance(10_000);
      expect(h.captureError.mock.calls).toEqual([[expect.any(String), undefined, 'stop']]);
    });

    test('leaves the next recording alone when this one is stopped meanwhile', async () => {
      noMicrophone();
      const rerender = await lose();
      h.getDisplayMedia.mockImplementation(async () => fakeStream('system'));
      record('b');
      rerender();
      await advance(20_000);
      expect(isLive('b')).toBe(true);
      expect(h.stop).not.toHaveBeenCalled();
    });

    test('waits anew when it was back on another output meanwhile', async () => {
      h.windows = true;
      noMicrophone();
      let output = 'Headset';
      Object.assign(navigator.mediaDevices, {
        enumerateDevices: async () => [{ kind: 'audiooutput', deviceId: 'default', label: output, groupId: '' }],
      });
      await lose(); // for 3 s now
      const back = fakeStream('back');
      h.getDisplayMedia.mockResolvedValueOnce(back);
      output = 'Speakers';
      navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
      await advance(5_000);
      expect(sources).toHaveBeenCalledWith('back');
      back.audio.onended!();
      await advance(4_000);
      expect(h.stop).not.toHaveBeenCalled();
      await advance(20_000);
      expect(h.stop).toHaveBeenCalledTimes(1);
    });

    test('is asked for again when it comes back dead, which is no missing permission', async () => {
      const system = fakeStream('system');
      const dead = fakeStream('system');
      Object.assign(dead.audio, { readyState: 'ended' });
      const back = fakeStream('back');
      h.getDisplayMedia.mockResolvedValueOnce(system).mockResolvedValueOnce(dead).mockResolvedValueOnce(back);
      record('a');
      renderHook(() => useSystemAudioCapture(), { wrapper: Wrapper });
      await advance(0);
      system.audio.onended!();
      await advance(9_000);
      expect(sources).toHaveBeenCalledWith('back');
      expect(h.micOnly).not.toHaveBeenCalled();
    });
  });

  test('tells main of system audio in a pause too, since a call can end in it', async () => {
    h.getDisplayMedia.mockImplementation(async () => fakeStream('system'));
    record('a');
    const { rerender } = renderHook(() => useSystemAudioCapture(), { wrapper: Wrapper });
    await advance(0);
    h.rec = { ...h.rec, status: 'paused' };
    rerender();
    h.heard.mockClear();
    await advance(1_000);
    expect(h.heard).toHaveBeenCalledTimes(2);
  });
});
