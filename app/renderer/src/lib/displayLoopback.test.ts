import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { acquireLoopback, isPermissionDenied } from './displayLoopback';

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
});
