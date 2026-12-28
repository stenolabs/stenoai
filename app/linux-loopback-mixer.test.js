'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createMixer } = require('./linux-loopback-mixer');

const RATE = 48000;
const BLOCK = 2048; // frames, as pw-record writes them
const LAG = RATE * 0.2;

// Interleaved stereo: left from `value`, right its negative.
function stereo(frames, value) {
  const buf = Buffer.alloc(frames * 4);
  for (let i = 0; i < frames; i++) {
    const v = Math.round(value(i));
    buf.writeInt16LE(v, i * 4);
    buf.writeInt16LE(-v, i * 4 + 2);
  }
  return buf;
}
const lefts = (buf) => Array.from({ length: buf.length / 4 }, (_, i) => buf.readInt16LE(i * 4));

function setUp(sampleRate = RATE) {
  const mixer = createMixer({ sampleRate, channels: 2 });
  const out = [];
  mixer.stream.on('data', (chunk) => out.push(chunk));
  const write = (chunk) => new Promise((resolve) => { mixer.stream.write(chunk, resolve); });
  return { mixer, write, result: () => Buffer.concat(out) };
}

test('without another source the recording passes unchanged, in whole frames', async () => {
  const { mixer, write, result } = setUp();
  const pcm = stereo(100, (i) => i);
  const sizes = [];
  mixer.stream.on('data', (chunk) => sizes.push(chunk.length));
  for (const [from, to] of [[0, 3], [3, 10], [10, 11], [11, 399], [399, 400]]) await write(pcm.subarray(from, to));
  assert.ok(result().equals(pcm));
  assert.ok(sizes.every((size) => size % 4 === 0));
});

test('a source is added on its own side, and loud passages do not wrap around', async () => {
  const { mixer, write, result } = setUp();
  const source = mixer.addSource();
  source.push(stereo(LAG + BLOCK, () => 20000).subarray(0, 5));
  source.push(stereo(LAG + BLOCK, () => 20000).subarray(5));
  await write(stereo(BLOCK, () => 1000));
  assert.equal(result().readInt16LE(0), 21000);
  assert.equal(result().readInt16LE(2), -21000);
  source.push(stereo(BLOCK, () => 20000));
  await write(stereo(BLOCK, () => 20000));
  assert.equal(result().readInt16LE(result().length - 4), 20000 + 12767);
  assert.equal(result().readInt16LE(result().length - 2), -32768);
});

test('a source that runs dry leaves the recording alone, and comes back', async () => {
  const { mixer, write, result } = setUp();
  const source = mixer.addSource();
  source.push(stereo(LAG + BLOCK, () => 500));
  for (let i = 0; i < 10; i++) await write(stereo(BLOCK, () => 100));
  assert.equal(result().length, 10 * BLOCK * 4);
  assert.equal(lefts(result()).at(-1), 100);
  source.push(stereo(LAG + BLOCK, () => 500));
  await write(stereo(BLOCK, () => 100));
  assert.equal(lefts(result()).at(-1), 600);
  source.remove();
  await write(stereo(BLOCK, () => 100));
  assert.equal(lefts(result()).at(-1), 100);
});

test('a standstill of the recording neither piles up the source nor delays it afterwards', async (t) => {
  const { mixer, write, result } = setUp();
  const source = mixer.addSource();
  const { concat } = Buffer;
  t.after(() => { Buffer.concat = concat; });
  let most = 0;
  // Not t.mock, which would keep every buffer it returned.
  Buffer.concat = (list) => {
    const joined = concat(list);
    most = Math.max(most, joined.length);
    return joined;
  };
  const blocks = Math.ceil((10 * RATE) / BLOCK);
  // Every sample carries its position, in hundreds to fit into 16 bits.
  for (let b = 0; b < blocks; b++) source.push(stereo(BLOCK, (i) => (b * BLOCK + i) / 100));
  Buffer.concat = concat;
  assert.ok(most <= (2 * RATE + BLOCK) * 4, `${most} bytes waiting`);
  await write(Buffer.alloc(BLOCK * 4));
  const behind = (blocks * BLOCK) / 100 - lefts(result()).at(-1);
  assert.ok(Math.abs(behind - LAG / 100) <= 1, `${behind} hundred samples behind`);
});

test('a block of a single frame while the source runs dry', async () => {
  const { mixer, write, result } = setUp();
  mixer.addSource().push(stereo(LAG + BLOCK, () => 500));
  for (const frames of [BLOCK, BLOCK, LAG - BLOCK, 1]) await write(stereo(frames, () => 100));
  assert.equal(lefts(result()).at(-1), 100);
});

// Two devices 300 ppm apart, more than real ones are, for ten minutes: without
// correction the source would be 180 ms off by then. At 8 kHz to keep it quick.
for (const drift of [300e-6, -300e-6]) {
  test(`the clocks of two devices do not drift apart (${drift > 0 ? 'faster' : 'slower'} source)`, async () => {
    const rate = 8000;
    const block = 512;
    const blocks = Math.floor((600 * rate) / block);
    const { mixer, write, result } = setUp(rate);
    const source = mixer.addSource();
    const wave = (n) => 8000 * Math.sin((2 * Math.PI * 100 * n) / rate);
    const clicks = 20000; // from here on, louder than the tone ever gets
    let sent = 0;
    for (let b = 1; b <= blocks + 10; b++) {
      const until = Math.floor(b * block * (1 + drift));
      const from = sent;
      source.push(stereo(until - from, b > blocks ? () => clicks : (i) => wave(from + i)));
      sent = until;
      await write(Buffer.alloc(block * 4));
    }
    const heard = lefts(result());
    const first = heard.findIndex((v) => v !== 0);
    const last = heard.indexOf(clicks);
    // A block is mixed once all of it has arrived.
    const lateMs = ((last - blocks * block) / rate) * 1000;
    assert.ok(Math.abs(lateMs - 200) < 30, `${lateMs} ms late after ten minutes`);
    // 628 between two samples of this tone, twice that where one is skipped. A
    // gap would show as a larger step.
    let step = 0;
    for (let i = first + 1; i < last; i++) step = Math.max(step, Math.abs(heard[i] - heard[i - 1]));
    assert.ok(step <= 1300, `largest step ${step}`);
  });
}
