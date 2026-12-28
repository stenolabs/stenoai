import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { findMicrophone, keepMicrophoneAlive, openMicrophone } from './microphone';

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

  test('nothing else is opened once the recording is over', async () => {
    getUserMedia.mockRejectedValue(missing());
    await expect(openMicrophone('usb', { replacing: true, isWanted: () => false })).rejects.toThrow();
    expect(pins()).toEqual(['usb']);
  });

  test('System Default as a choice is the default microphone', async () => {
    getUserMedia.mockResolvedValue(mic('Built-in').stream);
    await openMicrophone('system');
    expect(pins()).toEqual([null]);
  });

  test('without a pin there is no second request', async () => {
    getUserMedia.mockRejectedValue(missing());
    await expect(openMicrophone(null)).rejects.toMatchObject({ name: 'NotFoundError' });
    expect(pins()).toEqual([null]);
  });
});

test('findMicrophone gives the id only when one microphone has the label', async () => {
  const device = (deviceId: string, label: string, kind = 'audioinput') => ({ deviceId, label, kind });
  Object.assign(devices, {
    enumerateDevices: async () => [
      device('default', 'Default'), device('a', 'Headset'), device('b', 'Webcam'), device('c', 'Webcam'),
      device('d', 'Headset', 'audiooutput'),
    ],
  });
  expect(await findMicrophone('Headset')).toBe('a');
  expect(await findMicrophone('Webcam')).toBeNull();
  expect(await findMicrophone('Unplugged')).toBeNull();
});

describe('keepMicrophoneAlive', () => {
  const open = vi.fn();
  const attach = vi.fn();
  const onChange = vi.fn();
  let active = true;
  const keep = (stream: MediaStream | null, preferredDevice?: () => Promise<string | null>) =>
    keepMicrophoneAlive({ stream, open, isActive: () => active, attach, onChange, preferredDevice });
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
    const { stop } = keep(usb.stream);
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

  describe('with a preferred microphone', () => {
    let wanted: string | null;
    const prefer = async () => wanted;
    const opened = () => getUserMedia.mock.calls.map(([c]) => c.audio.deviceId?.exact ?? null);
    beforeEach(() => { wanted = null; });

    test('it changes without a gap and without asking for another one', async () => {
      const [webcam, headset, builtIn] = [mic('Webcam'), mic('Headset'), mic('Built-in')];
      const { checkPreferred } = keep(webcam.stream, prefer);
      await advance(0);
      expect(getUserMedia).not.toHaveBeenCalled();
      wanted = 'Headset';
      getUserMedia.mockResolvedValueOnce(headset.stream);
      checkPreferred();
      await advance(0);
      expect(opened()).toEqual(['Headset']);
      expect(attach.mock.calls).toEqual([[headset.stream]]);
      expect(webcam.track.stop).toHaveBeenCalled();
      expect(onChange.mock.calls).toEqual([[{ kind: 'preferred' }]]);
      checkPreferred();
      await advance(0);
      expect(getUserMedia).toHaveBeenCalledTimes(1);
      // The new one is watched from now on.
      open.mockResolvedValueOnce(builtIn.stream);
      wanted = null;
      headset.unplug();
      await advance(0);
      expect(onChange).toHaveBeenLastCalledWith({ kind: 'switched', label: 'Built-in' });
    });

    test('the old one stays when it does not open, and is tried again a little later', async () => {
      const [webcam, headset] = [mic('Webcam'), mic('Headset')];
      wanted = 'Headset';
      getUserMedia.mockRejectedValueOnce(missing('OverconstrainedError')).mockResolvedValueOnce(headset.stream);
      keep(webcam.stream, prefer);
      await advance(0);
      expect(opened()).toEqual(['Headset']);
      expect(onChange).toHaveBeenCalledWith({ kind: 'preferredFailed', error: expect.anything() });
      expect(attach).not.toHaveBeenCalled();
      expect(webcam.track.stop).not.toHaveBeenCalled();
      await advance(5_000);
      expect(attach.mock.calls).toEqual([[headset.stream]]);
    });

    test('one that does not open is not tried on and on', async () => {
      wanted = 'Headset';
      getUserMedia.mockImplementation(async () => {
        devices.dispatchEvent(new Event('devicechange'));
        throw missing('NotReadableError');
      });
      const webcam = mic('Webcam');
      const { stop } = keep(webcam.stream, prefer);
      await advance(20_000);
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      expect(onChange).toHaveBeenCalledTimes(1);
      expect(webcam.track.stop).not.toHaveBeenCalled();
      stop();
      expect(vi.getTimerCount()).toBe(0);
    });

    test('one that comes back soon after the second failure is tried once more', async () => {
      const [webcam, headset] = [mic('Webcam'), mic('Headset')];
      wanted = 'Headset';
      getUserMedia.mockRejectedValueOnce(missing()).mockRejectedValueOnce(missing())
        .mockResolvedValueOnce(headset.stream);
      keep(webcam.stream, prefer);
      await advance(7_000);
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      devices.dispatchEvent(new Event('devicechange'));
      await advance(2_000);
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      await advance(1_000);
      expect(attach.mock.calls).toEqual([[headset.stream]]);
    });

    test('the failure of one no longer wanted does not hold back the next wish', async () => {
      const [webcam, headset] = [mic('Webcam'), mic('Headset')];
      let fail: (e: unknown) => void = () => {};
      getUserMedia.mockReturnValueOnce(new Promise((_r, reject) => { fail = reject; }))
        .mockResolvedValueOnce(headset.stream);
      wanted = 'Headset';
      const { checkPreferred } = keep(webcam.stream, prefer);
      await advance(0);
      checkPreferred();
      fail(missing());
      await advance(0);
      expect(attach.mock.calls).toEqual([[headset.stream]]);
      expect(onChange.mock.calls).toEqual([[{ kind: 'preferred' }]]);
    });

    test('one that is no longer wanted once it is found is not opened', async () => {
      const [webcam, second] = [mic('Webcam'), mic('Second')];
      let resolve: (id: string | null) => void = () => {};
      const slow = vi.fn().mockReturnValueOnce(new Promise<string | null>((r) => { resolve = r; }))
        .mockResolvedValue('Second');
      getUserMedia.mockResolvedValueOnce(second.stream);
      const { checkPreferred } = keep(webcam.stream, slow);
      checkPreferred();
      resolve('First');
      await advance(0);
      expect(opened()).toEqual(['Second']);
    });

    test('the old one stays when the new one ends while opening', async () => {
      const [webcam, headset] = [mic('Webcam'), mic('Headset')];
      headset.track.readyState = 'ended';
      wanted = 'Headset';
      getUserMedia.mockResolvedValueOnce(headset.stream);
      const { stop } = keep(webcam.stream, prefer);
      await advance(0);
      expect(attach).not.toHaveBeenCalled();
      expect(webcam.track.stop).not.toHaveBeenCalled();
      stop();
    });

    test('without a microphone, one that is wanted now is tried at once', async () => {
      const headset = mic('Headset');
      open.mockRejectedValueOnce(missing()).mockResolvedValueOnce(headset.stream);
      const { checkPreferred } = keep(null, prefer);
      await advance(0);
      wanted = 'Headset';
      checkPreferred();
      await advance(0);
      expect(open).toHaveBeenLastCalledWith('Headset');
      expect(attach).toHaveBeenLastCalledWith(headset.stream);
    });

    test('one that is wanted while the last attempt to replace it fails is tried', async () => {
      const [usb, headset] = [mic('USB'), mic('Headset')];
      const { checkPreferred } = keep(usb.stream, prefer);
      let fail: (e: unknown) => void = () => {};
      open.mockRejectedValueOnce(missing()).mockRejectedValueOnce(missing())
        .mockReturnValueOnce(new Promise((_r, reject) => { fail = reject; }))
        .mockResolvedValue(headset.stream);
      usb.unplug();
      await advance(4_000);
      wanted = 'Headset';
      checkPreferred();
      await advance(0);
      fail(missing());
      await advance(0);
      expect(open).toHaveBeenLastCalledWith('Headset');
      expect(attach).toHaveBeenLastCalledWith(headset.stream);
    });

    test('a replacement is not opened when the recording ends before', async () => {
      let resolve: (id: string | null) => void = () => {};
      const usb = mic('USB');
      const slow = vi.fn().mockResolvedValueOnce(null)
        .mockReturnValue(new Promise<string | null>((r) => { resolve = r; }));
      const { stop } = keep(usb.stream, slow);
      await advance(0);
      usb.unplug();
      await advance(0);
      stop();
      resolve('Headset');
      await advance(0);
      expect(open).not.toHaveBeenCalled();
    });

    test('it is used again when it comes back', async () => {
      const [headset, webcam, again] = [mic('Headset'), mic('Webcam'), mic('Headset')];
      wanted = 'Headset';
      keep(headset.stream, prefer);
      open.mockResolvedValueOnce(webcam.stream);
      wanted = null;
      headset.unplug();
      await advance(0);
      expect(attach).toHaveBeenLastCalledWith(webcam.stream);
      wanted = 'Headset';
      getUserMedia.mockResolvedValueOnce(again.stream);
      devices.dispatchEvent(new Event('devicechange'));
      await advance(0);
      expect(attach).toHaveBeenLastCalledWith(again.stream);
    });

    test('a wish during a change or a replacement is not lost', async () => {
      const [webcam, first, second, third] = [mic('Webcam'), mic('First'), mic('Second'), mic('Third')];
      const { checkPreferred } = keep(webcam.stream, prefer);
      let resolve: (s: MediaStream) => void = () => {};
      getUserMedia.mockReturnValueOnce(new Promise((r) => { resolve = r; }))
        .mockResolvedValueOnce(second.stream).mockResolvedValueOnce(third.stream);
      await advance(0);
      wanted = 'First';
      checkPreferred();
      await advance(0);
      wanted = 'Second';
      checkPreferred();
      resolve(first.stream);
      await advance(0);
      // The one that is no longer wanted was not used in between.
      expect(attach.mock.calls).toEqual([[second.stream]]);
      expect(first.track.stop).toHaveBeenCalled();

      open.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
      second.unplug();
      await advance(0);
      wanted = 'Third';
      checkPreferred();
      resolve(webcam.stream);
      await advance(0);
      expect(attach).toHaveBeenLastCalledWith(third.stream);
    });

    test('one that opens after the end is released, and nothing else is opened', async () => {
      const [webcam, late] = [mic('Webcam'), mic('Late')];
      wanted = 'Late';
      let resolve: (s: MediaStream) => void = () => {};
      getUserMedia.mockReturnValueOnce(new Promise((r) => { resolve = r; }));
      const { stop } = keep(webcam.stream, prefer);
      await advance(0);
      stop();
      resolve(late.stream);
      devices.dispatchEvent(new Event('devicechange'));
      await advance(0);
      expect(late.track.stop).toHaveBeenCalled();
      expect(attach).not.toHaveBeenCalled();
      expect(getUserMedia).toHaveBeenCalledTimes(1);
    });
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
