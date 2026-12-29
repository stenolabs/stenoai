import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { acquireLoopback, isPermissionDenied, keepLoopbackAlive, type LoopbackResult } from './displayLoopback';

const platform = vi.hoisted(() => ({ isMac: false }));
vi.mock('./utils', () => ({
  get isMac() {
    return platform.isMac;
  },
}));

type FakeTrack = { kind: string; readyState: 'live' | 'ended'; stop: ReturnType<typeof vi.fn> };

const fakeStream = (kinds: string[]) => {
  let tracks: FakeTrack[] = kinds.map((kind) => ({ kind, readyState: 'live', stop: vi.fn() }));
  const all = [...tracks];
  return {
    all,
    getTracks: () => tracks,
    getAudioTracks: () => tracks.filter((t) => t.kind === 'audio'),
    getVideoTracks: () => tracks.filter((t) => t.kind === 'video'),
    removeTrack: (t: FakeTrack) => { tracks = tracks.filter((x) => x !== t); },
  };
};

const timeout = () => new DOMException('Timeout starting video source', 'AbortError');

describe('acquireLoopback', () => {
  const getDisplayMedia = vi.fn();
  const enableLoopback = vi.fn(async () => undefined);

  beforeEach(() => {
    vi.useFakeTimers();
    getDisplayMedia.mockReset();
    enableLoopback.mockClear();
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getDisplayMedia } });
  });
  afterEach(() => {
    vi.useRealTimers();
    Reflect.deleteProperty(navigator, 'mediaDevices');
  });

  test('retries a video source timeout and returns the audio (#694)', async () => {
    const stream = fakeStream(['audio', 'video']);
    getDisplayMedia.mockRejectedValueOnce(timeout()).mockResolvedValueOnce(stream);
    const onAttemptFailed = vi.fn();

    const result = acquireLoopback({ enableLoopback, isCancelled: () => false, onAttemptFailed });
    await vi.runAllTimersAsync();

    expect(await result).toEqual({ kind: 'stream', stream });
    expect(onAttemptFailed.mock.calls.map(([, n, retry]) => [n, retry])).toEqual([[1, true]]);
    expect(stream.getVideoTracks()).toEqual([]);
    expect(stream.all[1].stop).toHaveBeenCalled();
    expect(stream.all[0].stop).not.toHaveBeenCalled();
  });

  test('gives up after the last retry and reports the error', async () => {
    getDisplayMedia.mockImplementation(async () => { throw timeout(); });
    const result = acquireLoopback({ enableLoopback, isCancelled: () => false });
    await vi.runAllTimersAsync();

    expect(await result).toMatchObject({ kind: 'failed', error: { name: 'AbortError' } });
    expect(getDisplayMedia).toHaveBeenCalledTimes(3);
  });

  test('does not ask again after a denied permission', async () => {
    getDisplayMedia.mockRejectedValue(new DOMException('Permission denied', 'NotAllowedError'));
    const result = await acquireLoopback({ enableLoopback, isCancelled: () => false });

    expect(result.kind).toBe('failed');
    expect(getDisplayMedia).toHaveBeenCalledTimes(1);
  });

  test('stops a stream that arrives after the recording ended', async () => {
    const stream = fakeStream(['audio', 'video']);
    let cancelled = false;
    getDisplayMedia.mockImplementation(async () => { cancelled = true; return stream; });
    const result = await acquireLoopback({ enableLoopback, isCancelled: () => cancelled });

    expect(result).toEqual({ kind: 'cancelled' });
    expect(stream.all.every((t) => t.stop.mock.calls.length > 0)).toBe(true);
  });

  test('stops retrying once cancelled', async () => {
    let cancelled = false;
    getDisplayMedia.mockRejectedValue(timeout());
    const result = acquireLoopback({
      enableLoopback,
      isCancelled: () => cancelled,
      onAttemptFailed: () => { cancelled = true; },
    });
    await vi.runAllTimersAsync();

    expect(await result).toEqual({ kind: 'cancelled' });
    expect(getDisplayMedia).toHaveBeenCalledTimes(1);
  });

  test('a throwing status callback does not change the outcome', async () => {
    getDisplayMedia.mockRejectedValue(timeout());
    const result = await acquireLoopback({
      enableLoopback,
      isCancelled: () => false,
      onAttemptFailed: () => { throw new Error('report failed'); },
      retryDelaysMs: [],
    });
    expect(result).toMatchObject({ kind: 'failed', error: { name: 'AbortError' } });
  });

  test('treats a stream without audio as a failure and stops its video', async () => {
    const silent = fakeStream(['video']);
    getDisplayMedia.mockResolvedValue(silent);
    const result = await acquireLoopback({ enableLoopback, isCancelled: () => false, retryDelaysMs: [] });

    expect(result).toMatchObject({ kind: 'failed', error: { message: 'No audio track in loopback stream' } });
    expect(silent.all[0].stop).toHaveBeenCalled();
  });

  // On macOS that is how a missing permission looks: say so at once, asking
  // again cannot fix it.
  test.each([
    { isMac: true, requests: 1 },
    { isMac: false, requests: 2 },
  ])('an audio track that has already ended is a failure (macOS: $isMac)', async ({ isMac, requests }) => {
    platform.isMac = isMac;
    const dead = fakeStream(['audio', 'video']);
    dead.all[0].readyState = 'ended';
    getDisplayMedia.mockResolvedValue(dead);
    const pending = acquireLoopback({ enableLoopback, isCancelled: () => false, retryDelaysMs: [1_000] });
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await pending;

    expect(result).toMatchObject({ kind: 'failed', error: { message: 'Loopback audio track had already ended' } });
    expect(result.kind === 'failed' && isPermissionDenied(result.error)).toBe(isMac);
    expect(getDisplayMedia).toHaveBeenCalledTimes(requests);
    expect(dead.all.every((t) => t.stop.mock.calls.length > 0)).toBe(true);
  });

  test('requests nothing when cancelled while loopback is being enabled', async () => {
    let cancelled = false;
    const result = await acquireLoopback({
      enableLoopback: async () => { cancelled = true; },
      isCancelled: () => cancelled,
    });

    expect(result).toEqual({ kind: 'cancelled' });
    expect(getDisplayMedia).not.toHaveBeenCalled();
  });

  test('an ended track is no missing permission once system audio was captured', async () => {
    platform.isMac = true;
    const dead = fakeStream(['audio', 'video']);
    dead.all[0].readyState = 'ended';
    const stream = fakeStream(['audio', 'video']);
    getDisplayMedia.mockResolvedValueOnce(dead).mockResolvedValueOnce(stream);
    const result = acquireLoopback({ enableLoopback, isCancelled: () => false, permissionGranted: true });
    await vi.runAllTimersAsync();
    platform.isMac = false;
    expect(await result).toEqual({ kind: 'stream', stream });
  });
});

describe('keepLoopbackAlive', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  type Track = FakeTrack & { onended?: () => void };
  const audio = () => fakeStream(['audio']) as ReturnType<typeof fakeStream> & { all: Track[] };
  const end = async (stream: { all: Track[] }) => {
    stream.all[0].readyState = 'ended';
    stream.all[0].onended?.();
    await vi.advanceTimersByTimeAsync(0);
  };
  const setUp = (acquire: () => Promise<LoopbackResult>, followsOutput = true) => {
    const stream = audio();
    // What is in the recording, by the calls that put it there and took it out.
    const recorded: unknown[] = [stream];
    const seen = {
      active: true,
      recorded,
      attach: vi.fn((s: unknown) => { recorded.push(s); }),
      detach: vi.fn((s: unknown) => { recorded.splice(recorded.indexOf(s), 1); }),
      onAcquire: vi.fn(),
      onLost: vi.fn(),
      acquire: vi.fn(acquire),
    };
    keepLoopbackAlive({
      stream: stream as unknown as MediaStream,
      isActive: () => seen.active,
      attach: seen.attach,
      detach: seen.detach,
      followsOutput,
      onAcquire: seen.onAcquire,
      onLost: seen.onLost,
      acquire: seen.acquire,
    });
    return { ...seen, seen, stream };
  };
  const got = (stream: unknown) => ({ kind: 'stream', stream }) as LoopbackResult;

  test('a stream that ends is replaced, again and again, without a notice', async () => {
    const streams = [audio(), audio(), audio(), audio()];
    let next = 0;
    const { stream, recorded, onLost } = setUp(async () => got(streams[next++]));
    for (const s of [stream, ...streams.slice(0, 3)]) {
      await vi.advanceTimersByTimeAsync(60_000);
      await end(s);
      expect(recorded).toEqual([streams[next - 1]]);
    }
    expect(next).toBe(4);
    expect(onLost).not.toHaveBeenCalled();
  });

  test('says so once when it cannot be had again', async () => {
    const error = timeout();
    const { stream, recorded, acquire, onLost } = setUp(async () => ({ kind: 'failed', error }));
    await end(stream);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(recorded).toEqual([]);
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(onLost.mock.calls).toEqual([[error]]);
  });

  test('gives up on a stream that keeps ending at once', async () => {
    const dead = () => { const s = audio(); s.all[0].readyState = 'ended'; return s; };
    const { stream, acquire, onLost } = setUp(async () => got(dead()));
    await end(stream);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(onLost).toHaveBeenCalledTimes(1);
  });

  test('gives up on a stream that never delivers, which Chromium ends after up to 17 s', async () => {
    const streams = [audio(), audio()];
    let next = 0;
    const { stream, onLost } = setUp(async () => got(streams[next++]));
    for (const s of [stream, ...streams]) {
      await vi.advanceTimersByTimeAsync(17_000);
      await end(s);
    }
    expect(onLost).toHaveBeenCalledTimes(1);
  });

  test('does nothing once the recording is over, and stops what still arrives', async () => {
    const late = audio();
    let answer: (r: LoopbackResult) => void = () => {};
    const during = setUp(() => new Promise((resolve) => { answer = resolve; }));
    await end(during.stream);
    during.seen.active = false;
    answer(got(late));
    await vi.advanceTimersByTimeAsync(0);
    expect(late.all[0].stop).toHaveBeenCalled();
    expect(during.attach).not.toHaveBeenCalled();

    const after = setUp(async () => got(audio()));
    after.seen.active = false;
    await end(after.stream);
    expect(after.acquire).not.toHaveBeenCalled();
    expect(after.onLost).not.toHaveBeenCalled();
  });

  describe('when the default output changes', () => {
    let output: string | null = '';
    const change = async (label: string | null) => {
      output = label;
      navigator.mediaDevices.dispatchEvent(new Event('devicechange'));
      await vi.advanceTimersByTimeAsync(0);
    };
    beforeEach(async () => {
      output = 'Headset';
      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: Object.assign(new EventTarget(), {
          enumerateDevices: vi.fn(async () => [
            { kind: 'audioinput', deviceId: 'default', label: `Mic of ${output}`, groupId: 'm' },
            ...(output ? [{ kind: 'audiooutput', deviceId: 'default', label: output, groupId: 'g' }] : []),
          ]),
        }),
      });
    });

    test('the new one is captured too, and each only once', async () => {
      const speakers = audio();
      const { stream, recorded, acquire, onAcquire, onLost } = setUp(async () => got(speakers), false);
      await vi.advanceTimersByTimeAsync(0);
      for (const label of ['Speakers', 'Headset', 'Speakers', 'Headset']) await change(label);
      // An app that is set to one of them is still heard.
      expect(recorded).toEqual([stream, speakers]);
      expect(acquire).toHaveBeenCalledTimes(1);
      expect(onAcquire.mock.calls).toEqual([['output changed']]);
      expect(onLost).not.toHaveBeenCalled();
    });

    test('the end of the earlier one, unplugged, needs no other', async () => {
      const streams = [audio(), audio()];
      let next = 0;
      const { stream, recorded, acquire, onLost } = setUp(async () => got(streams[next++]), false);
      await vi.advanceTimersByTimeAsync(0);
      await change('Speakers');
      await end(stream);
      expect(recorded).toEqual([streams[0]]);
      expect(acquire).toHaveBeenCalledTimes(1);
      // Plugged in again.
      await change('Headset');
      expect(recorded).toEqual(streams);
      expect(onLost).not.toHaveBeenCalled();
    });

    test('nothing happens when another device comes or goes, or the capture follows', async () => {
      const stays = setUp(async () => got(audio()), false);
      const follows = setUp(async () => got(audio()));
      await vi.advanceTimersByTimeAsync(0);
      await change('Headset');
      expect(stays.acquire).not.toHaveBeenCalled();
      stays.seen.active = false;
      await change('Speakers');
      expect(stays.acquire).not.toHaveBeenCalled();
      expect(follows.acquire).not.toHaveBeenCalled();
    });

    test('a change while a new one is asked for is not missed', async () => {
      const answers: ((r: LoopbackResult) => void)[] = [];
      const { stream, recorded } = setUp(() => new Promise((resolve) => { answers.push(resolve); }), false);
      await vi.advanceTimersByTimeAsync(0);
      await end(stream);
      await change('Speakers');
      const [first, second] = [audio(), audio()];
      answers[0](got(first));
      await vi.advanceTimersByTimeAsync(0);
      answers[1](got(second));
      await vi.advanceTimersByTimeAsync(0);
      expect(first.all[0].stop).toHaveBeenCalled();
      expect(recorded).toEqual([second]);
    });

    test('a change and back while a new one is asked for may have caught the other', async () => {
      const answers: ((r: LoopbackResult) => void)[] = [];
      const { stream, recorded } = setUp(() => new Promise((resolve) => { answers.push(resolve); }), false);
      await vi.advanceTimersByTimeAsync(0);
      await change('Speakers');
      await change('Headset');
      await change('Speakers');
      const [first, second] = [audio(), audio()];
      answers[0](got(first));
      await vi.advanceTimersByTimeAsync(0);
      answers[1](got(second));
      await vi.advanceTimersByTimeAsync(0);
      expect(first.all[0].stop).toHaveBeenCalled();
      expect(recorded).toEqual([stream, second]);
    });

    test('a request that fails as another is due is no loss yet', async () => {
      const answers: ((r: LoopbackResult) => void)[] = [];
      const { stream, recorded, onLost } = setUp(
        () => new Promise((resolve) => { answers.push(resolve); }), false,
      );
      await vi.advanceTimersByTimeAsync(0);
      await change('Speakers');
      await end(stream);
      answers[0]({ kind: 'failed', error: timeout() });
      await vi.advanceTimersByTimeAsync(0);
      const back = audio();
      answers[1](got(back));
      await vi.advanceTimersByTimeAsync(0);
      expect(recorded).toEqual([back]);
      expect(onLost).not.toHaveBeenCalled();
    });

    test('one that cannot be captured is no loss while the earlier one goes on', async () => {
      const third = audio();
      const answers: LoopbackResult[] = [{ kind: 'failed', error: timeout() }, got(third)];
      const { stream, recorded, onLost } = setUp(async () => answers.shift()!, false);
      await vi.advanceTimersByTimeAsync(0);
      await change('Speakers');
      expect(recorded).toEqual([stream]);
      expect(onLost).not.toHaveBeenCalled();
      await change('Monitor');
      expect(recorded).toEqual([stream, third]);
    });

    test('it is one once the earlier one ends too, said once, and can still come back', async () => {
      const back = audio();
      let answer: LoopbackResult = { kind: 'failed', error: timeout() };
      const { stream, recorded, onLost } = setUp(async () => answer, false);
      await vi.advanceTimersByTimeAsync(0);
      await change('Speakers');
      await end(stream);
      await change('Speakers');
      expect(onLost).toHaveBeenCalledTimes(1);
      answer = got(back);
      await change('Monitor');
      expect(recorded).toEqual([back]);
    });

    test('a moment without any output does not hide the change', async () => {
      const speakers = audio();
      const { stream, recorded, acquire } = setUp(async () => got(speakers), false);
      await vi.advanceTimersByTimeAsync(0);
      await change(null);
      expect(acquire).not.toHaveBeenCalled();
      await change('Speakers');
      expect(recorded).toEqual([stream, speakers]);
    });

    test('is captured once when the end of the earlier one is seen first', async () => {
      const speakers = audio();
      const { stream, recorded, acquire } = setUp(async () => got(speakers), false);
      await vi.advanceTimersByTimeAsync(0);
      const { mediaDevices } = navigator;
      const list = await mediaDevices.enumerateDevices();
      let answer: (devices: unknown) => void = () => {};
      vi.mocked(mediaDevices.enumerateDevices).mockImplementationOnce(
        () => new Promise((resolve) => { answer = resolve as typeof answer; }),
      );
      output = 'Speakers';
      await end(stream);
      mediaDevices.dispatchEvent(new Event('devicechange'));
      await vi.advanceTimersByTimeAsync(0);
      answer(list);
      await vi.advanceTimersByTimeAsync(0);
      expect(recorded).toEqual([speakers]);
      expect(acquire.mock.calls.length).toBeLessThanOrEqual(2);
    });
  });
});
