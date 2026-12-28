import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { keepMicrophoneAlive, openMicrophone } from './microphone';

type FakeTrack = {
  label: string;
  getSettings: () => { deviceId: string };
  readyState: string;
  onended: (() => void) | null;
  stop: () => void;
};
const mic = (label: string, deviceId = label) => {
  const track: FakeTrack = { label, getSettings: () => ({ deviceId }), readyState: 'live', onended: null, stop: vi.fn() };
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] } as unknown as MediaStream;
  const unplug = () => { track.readyState = 'ended'; track.onended?.(); };
  return { track, stream, unplug };
};
const missing = (name = 'NotFoundError') => new DOMException('gone', name);
const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);

let devices: EventTarget;
const getUserMedia = vi.fn();
beforeEach(() => {
  vi.useFakeTimers();
  getUserMedia.mockReset();
  devices = Object.assign(new EventTarget(), { getUserMedia });
  Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: devices });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('openMicrophone', () => {
  const pins = () => getUserMedia.mock.calls.map(([c]) => c.audio.deviceId?.exact ?? null);

  test('falls back to the system default only when the pinned device is gone', async () => {
    for (const name of ['OverconstrainedError', 'NotFoundError']) {
      getUserMedia.mockReset();
      const fallback = mic('Built-in');
      getUserMedia.mockRejectedValueOnce(missing(name)).mockResolvedValueOnce(fallback.stream);
      expect(await openMicrophone('usb')).toBe(fallback.stream);
      expect(pins()).toEqual(['usb', null]);
    }
  });

  test('a busy or denied microphone is not swapped for another one', async () => {
    getUserMedia.mockRejectedValue(missing('NotReadableError'));
    await expect(openMicrophone('usb')).rejects.toMatchObject({ name: 'NotReadableError' });
    expect(pins()).toEqual(['usb']);
  });

  test('replacing a lost microphone gives up on a pin that is listed but does not open', async () => {
    const fallback = mic('Built-in');
    getUserMedia.mockRejectedValueOnce(missing('NotReadableError')).mockResolvedValueOnce(fallback.stream);
    expect(await openMicrophone('usb', { replacing: true })).toBe(fallback.stream);
    expect(pins()).toEqual(['usb', null]);
    getUserMedia.mockReset();
    getUserMedia.mockRejectedValue(missing('NotAllowedError'));
    await expect(openMicrophone('usb', { replacing: true })).rejects.toMatchObject({ name: 'NotAllowedError' });
    expect(pins()).toEqual(['usb']);
  });

  test('without a pin there is no second request', async () => {
    getUserMedia.mockRejectedValue(missing());
    await expect(openMicrophone(null)).rejects.toMatchObject({ name: 'NotFoundError' });
    expect(pins()).toEqual([null]);
  });
});

describe('keepMicrophoneAlive', () => {
  const open = vi.fn();
  const attach = vi.fn();
  const onChange = vi.fn();
  let active = true;
  const keep = (stream: MediaStream | null) =>
    keepMicrophoneAlive({ stream, open, isActive: () => active, attach, onChange });
  beforeEach(() => { [open, attach, onChange].forEach((f) => f.mockReset()); active = true; });

  test('goes on with the next microphone and reports it, every time', async () => {
    const [usb, builtIn, headset] = [mic('USB'), mic('Built-in'), mic('Headset')];
    keep(usb.stream);
    open.mockResolvedValueOnce(builtIn.stream);
    usb.unplug();
    await advance(0);
    expect(attach.mock.calls).toEqual([[null], [builtIn.stream]]);
    expect(onChange).toHaveBeenLastCalledWith({ kind: 'switched', label: 'Built-in' });
    open.mockResolvedValueOnce(headset.stream);
    builtIn.unplug();
    await advance(0);
    expect(onChange).toHaveBeenLastCalledWith({ kind: 'switched', label: 'Headset' });
  });

  test('a device that comes straight back is not reported', async () => {
    const [before, after] = [mic('USB'), mic('USB')];
    keep(before.stream);
    open.mockRejectedValueOnce(missing()).mockResolvedValueOnce(after.stream);
    before.unplug();
    await advance(1_000);
    expect(attach).toHaveBeenLastCalledWith(after.stream);
    expect(onChange).not.toHaveBeenCalled();
  });

  test('a second microphone of the same model is reported', async () => {
    const [left, right] = [mic('USB', 'left'), mic('USB', 'right')];
    keep(left.stream);
    open.mockResolvedValueOnce(right.stream);
    left.unplug();
    await advance(0);
    expect(onChange).toHaveBeenCalledWith({ kind: 'switched', label: 'USB' });
  });

  test('a device plugged in while the last attempt fails is picked up', async () => {
    const [usb, headset] = [mic('USB'), mic('Headset')];
    keep(usb.stream);
    let fail: (e: unknown) => void = () => {};
    open.mockRejectedValueOnce(missing()).mockRejectedValueOnce(missing())
      .mockReturnValueOnce(new Promise((_r, reject) => { fail = reject; }))
      .mockResolvedValue(headset.stream);
    usb.unplug();
    await advance(4_000);
    devices.dispatchEvent(new Event('devicechange'));
    fail(missing());
    await advance(0);
    expect(attach).toHaveBeenLastCalledWith(headset.stream);
    expect(onChange.mock.calls).toEqual([[{ kind: 'switched', label: 'Headset' }]]);
  });

  test('a device plugged in before the last attempt that is slow to open is picked up', async () => {
    const [usb, headset] = [mic('USB'), mic('Headset')];
    keep(usb.stream);
    open.mockRejectedValueOnce(missing()).mockRejectedValueOnce(missing())
      .mockRejectedValueOnce(missing('NotReadableError')).mockResolvedValue(headset.stream);
    usb.unplug();
    await advance(2_000);
    devices.dispatchEvent(new Event('devicechange'));
    await advance(2_000);
    expect(attach).toHaveBeenLastCalledWith(headset.stream);
  });

  test('without any microphone it says so once and picks up the next device', async () => {
    const [usb, again] = [mic('USB'), mic('USB')];
    keep(usb.stream);
    open.mockRejectedValue(missing());
    usb.unplug();
    await advance(10_000);
    expect(onChange.mock.calls).toEqual([[{ kind: 'lost', error: expect.any(DOMException) }]]);
    // Some other device, not a microphone.
    devices.dispatchEvent(new Event('devicechange'));
    await advance(10_000);
    expect(onChange).toHaveBeenCalledTimes(1);
    open.mockResolvedValue(again.stream);
    devices.dispatchEvent(new Event('devicechange'));
    await advance(0);
    expect(attach).toHaveBeenLastCalledWith(again.stream);
    expect(onChange).toHaveBeenLastCalledWith({ kind: 'switched', label: 'USB' });
  });

  test('a recording started without a microphone takes the first one that appears', async () => {
    const usb = mic('USB');
    open.mockRejectedValue(missing());
    keep(null);
    await advance(10_000);
    expect(open).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
    open.mockResolvedValue(usb.stream);
    devices.dispatchEvent(new Event('devicechange'));
    await advance(0);
    expect(attach).toHaveBeenLastCalledWith(usb.stream);
    expect(onChange.mock.calls).toEqual([[{ kind: 'switched', label: 'USB' }]]);
  });

  test('once stopped, it no longer reacts to devices', async () => {
    const usb = mic('USB');
    const stop = keep(usb.stream);
    open.mockRejectedValue(missing());
    usb.unplug();
    await advance(10_000);
    const attempts = open.mock.calls.length;
    const removed = vi.spyOn(devices, 'removeEventListener');
    stop();
    expect(removed).toHaveBeenCalledWith('devicechange', expect.any(Function));
    devices.dispatchEvent(new Event('devicechange'));
    await advance(10_000);
    expect(open).toHaveBeenCalledTimes(attempts);
  });

  test('a microphone opened after the recording ended is released', async () => {
    const [usb, late] = [mic('USB'), mic('Built-in')];
    keep(usb.stream);
    let resolve: (s: MediaStream) => void = () => {};
    open.mockReturnValue(new Promise((r) => { resolve = r; }));
    usb.unplug();
    await advance(0);
    active = false;
    resolve(late.stream);
    await advance(0);
    expect(late.track.stop).toHaveBeenCalled();
    expect(attach).not.toHaveBeenCalledWith(late.stream);
    expect(onChange).not.toHaveBeenCalled();
  });

  test('a track that ended before anyone listened is noticed', async () => {
    const [usb, builtIn] = [mic('USB'), mic('Built-in')];
    usb.track.readyState = 'ended';
    open.mockResolvedValue(builtIn.stream);
    keep(usb.stream);
    await advance(0);
    expect(attach).toHaveBeenLastCalledWith(builtIn.stream);
  });
});
