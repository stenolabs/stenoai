import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const h = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn(async (_id?: number) => ({ success: true })) }));
vi.mock('./ipc', () => ({
  ipc: () => ({
    recording: { startLinuxLoopback: h.start, stopLinuxLoopback: h.stop },
    on: { linuxLoopbackChunk: () => () => {}, linuxLoopbackEnded: () => () => {} },
  }),
}));

import { startLinuxLoopbackStream } from './linuxLoopbackStream';

beforeEach(() => {
  vi.clearAllMocks();
  h.start.mockResolvedValue({ success: true, id: 7, sampleRate: 48000, channels: 2 });
  vi.stubGlobal('MediaStream', class {});
});
afterEach(() => vi.unstubAllGlobals());

// Main ignores a stop for a capture that is no longer the active one, so a
// recording stopped during its start cannot end the next one's system audio.
test('stops only its own capture', async () => {
  vi.stubGlobal('MediaStreamTrackGenerator', class {
    writable = { getWriter: () => ({ close: async () => {} }) };
  });
  const { stop } = await startLinuxLoopbackStream();
  await stop();
  expect(h.stop.mock.calls).toEqual([[7]]);
});

test('releases its own capture when the track cannot be built', async () => {
  vi.stubGlobal('MediaStreamTrackGenerator', class {
    constructor() { throw new Error('unsupported'); }
  });
  await expect(startLinuxLoopbackStream()).rejects.toThrow('unsupported');
  expect(h.stop.mock.calls).toEqual([[7]]);
});
