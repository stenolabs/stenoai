#!/usr/bin/env node
// The capture script proves "not silence". This proves the samples and the
// STEREO frame layout survived: the tone is 440Hz left / 880Hz right, so a
// silent channel, two identical ones or the wrong frequencies mean that the
// sample format, the frame alignment or the channel mapping is wrong.
//
// Usage: node scripts/linux-loopback-tone-check.js CAPTURE.pcm
// CAPTURE.pcm is a capture of scripts/make-test-tone.js, 48 kHz stereo s16le.

const fs = require('fs');
const { measurePeakRms } = require('./measure-pcm');

const buf = fs.readFileSync(process.argv[2]);
const magic = buf.toString('latin1', 0, 4);
if (magic === '.snd' || magic === 'RIFF') throw new Error('capture is an audio file, not raw samples: ' + magic);
if (buf.length < 48000 * 4) throw new Error('capture too short: ' + buf.length + ' bytes');
if (buf.length % 4 !== 0) throw new Error('capture is not a whole number of stereo frames: ' + buf.length);
const frames = buf.length / 4;
const left = Buffer.alloc(frames * 2);
const right = Buffer.alloc(frames * 2);
for (let i = 0; i < frames; i++) {
  left.writeInt16LE(buf.readInt16LE(i * 4), i * 2);
  right.writeInt16LE(buf.readInt16LE(i * 4 + 2), i * 2);
}
const L = measurePeakRms(left);
const R = measurePeakRms(right);
console.log('left  peak=' + L.peak + ' rms=' + L.rms.toFixed(1));
console.log('right peak=' + R.peak + ' rms=' + R.rms.toFixed(1));
if (L.peak === 0) throw new Error('left channel is silent');
if (R.peak === 0) throw new Error('right channel is silent');
if (left.equals(right)) throw new Error('channels are identical — stereo layout collapsed');

// Which channel is which. Two sines at equal amplitude have equal
// peak and near-equal RMS, so the checks above pass just as happily
// on a SWAPPED pair. Counting zero crossings identifies the
// frequency. Cheap, and robust on a clean tone.
const crossings = (b) => {
  let n = 0;
  for (let i = 1; i < b.length / 2; i++) {
    const prev = b.readInt16LE((i - 1) * 2);
    const cur = b.readInt16LE(i * 2);
    if ((prev < 0 && cur >= 0) || (prev >= 0 && cur < 0)) n++;
  }
  return n;
};
const cl = crossings(left);
const cr = crossings(right);
console.log('zero crossings: left=' + cl + ' right=' + cr + ' frames=' + frames);
// Two per period. Counted against the length of the capture, so a wrong sample
// rate or speed fails too, although it leaves the two channels in proportion.
for (const [name, hz, count] of [['left', 440, cl], ['right', 880, cr]]) {
  const measured = count * 48000 / frames / 2;
  if (Math.abs(measured - hz) > hz * 0.05) {
    throw new Error(
      name + ' channel: expected a ' + hz + ' Hz tone, got about ' + measured.toFixed(0) +
      ' Hz — channels swapped, frames misaligned or the wrong sample rate'
    );
  }
}
console.log('PASS: real PipeWire capture, both channels present, distinct, and correctly ordered.');
