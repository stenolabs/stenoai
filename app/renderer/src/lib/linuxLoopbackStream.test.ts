import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const h = vi.hoisted(() => ({
  start: vi.fn(),
  stop: vi.fn(async (_id?: number) => ({ success: true })),
  onChunk: (_bytes: Uint8Array) => {},
  onEnded: async (_detail: { code: number | null; signal: string | null }) => {},
}));
vi.mock('./ipc', () => ({
  ipc: () => ({
    recording: { startLinuxLoopback: h.start, stopLinuxLoopback: h.stop },
    on: {
      linuxLoopbackChunk: (cb: typeof h.onChunk) => { h.onChunk = cb; return () => {}; },
      linuxLoopbackEnded: (cb: typeof h.onEnded) => { h.onEnded = cb; return () => {}; },
    },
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
  const { stop } = await startLinuxLoopbackStream({ followsCall: true });
  expect(h.start).toHaveBeenCalledWith({ followsCall: true });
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

interface Block { numberOfFrames: number; timestamp: number; bytes: Uint8Array }

/** Stubs the track; returns every block written to it, and `close` in order. */
function recordTrack() {
  const written: (Block | 'close')[] = [];
  vi.stubGlobal('AudioData', class {
    numberOfFrames: number;
    timestamp: number;
    bytes: Uint8Array;
    constructor(init: { numberOfFrames: number; timestamp: number; data: Uint8Array }) {
      this.numberOfFrames = init.numberOfFrames;
      this.timestamp = init.timestamp;
      this.bytes = init.data.slice(); // the real one copies as well
    }
  });
  vi.stubGlobal('MediaStreamTrackGenerator', class {
    writable = {
      getWriter: () => ({
        write: async (block: Block) => { written.push(block); },
        close: async () => { written.push('close'); },
      }),
    };
  });
  return written;
}

const blocksOf = (written: (Block | 'close')[]) => written.filter((w): w is Block => w !== 'close');
const join = (blocks: Block[]) => Buffer.concat(blocks.map((b) => b.bytes));
/** Pseudo-random bytes, so a shift shows, and never 0, unlike padding. */
const pcm = (length: number) => {
  let state = 1;
  return Uint8Array.from({ length }, () => {
    state = (state * 48271) % 2147483647;
    return (state % 255) + 1;
  });
};

// Chromium drops buffered audio whenever the frame count changes.
test('chunks of any size become equal blocks without a gap', async () => {
  const written = recordTrack();
  await startLinuxLoopbackStream();
  // 1024 and 2048 frames in turn, then sizes that end inside frames and samples.
  const sizes = [4096, 8192, 4096, 8192, 1, 4095, 2, 4099, 12288, 3, 7, 4096, 0, 5000, 1000];
  const total = sizes.reduce((sum, size) => sum + size, 0);
  const input = pcm(total);
  let at = 0;
  for (const size of sizes) {
    h.onChunk(input.subarray(at, at + size));
    at += size;
    await Promise.resolve();
  }
  const blocks = blocksOf(written);
  expect(blocks.length).toBe(Math.floor(total / 4096));
  expect(new Set(blocks.map((b) => b.numberOfFrames))).toEqual(new Set([1024]));
  expect(join(blocks).equals(Buffer.from(input.subarray(0, blocks.length * 4096)))).toBe(true);
  expect(blocks.map((b) => b.timestamp)).toEqual(
    blocks.map((_, i) => Math.round((i * 1024 * 1_000_000) / 48000)),
  );
});

// The recording goes on with the microphone then, so nothing may be cut off.
test('pw-record ending writes the rest, padded to a full block', async () => {
  const written = recordTrack();
  await startLinuxLoopbackStream();
  const input = pcm(4096 + 403); // 100 frames and 3 bytes of the next one left over
  h.onChunk(input);
  await h.onEnded({ code: 1, signal: null });

  const expected = Buffer.alloc(8192);
  expected.set(input.subarray(0, 4096 + 400));
  expect(blocksOf(written).map((b) => b.numberOfFrames)).toEqual([1024, 1024]);
  expect(join(blocksOf(written)).equals(expected)).toBe(true);
  expect(written.at(-1)).toBe('close');
});

test('a recording never starts with the rest of the one before', async () => {
  const written = recordTrack();
  const first = await startLinuxLoopbackStream();
  h.onChunk(pcm(1000));
  await first.stop();
  written.length = 0;

  await startLinuxLoopbackStream();
  h.onChunk(pcm(4096));
  const [block] = blocksOf(written);
  expect(Buffer.from(block.bytes).equals(Buffer.from(pcm(4096)))).toBe(true);
  expect(block.timestamp).toBe(0);
});
