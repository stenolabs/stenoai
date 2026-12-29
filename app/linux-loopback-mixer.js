'use strict';

// Mixes further recordings into the main one, sample by sample.
//
// Every output device runs on a clock of its own. Joining them inside PipeWire
// would make one device follow the other's clock and could disturb the call that
// is being played, so each device is recorded separately and the clocks are
// evened out here: the main recording sets the pace, and a source that slowly
// runs ahead or behind skips or repeats single samples, which nobody hears.

const { Transform } = require('stream');

// How much of a source is kept waiting, to bridge the uneven arrival of data
// (pw-record writes blocks of up to 100 ms).
const LAG_S = 0.2;
// More than this is waiting only after the main recording stood still.
const MAX_LAG_S = 1;
// At most one sample in this many is skipped or repeated. Device clocks differ
// by about a tenth of that.
const CORRECTION = 1000;

// Emits only whole frames, carrying a partial trailing frame into the next
// call — sources are added frame by frame, and a cut one would swap L/R from
// there on. Returns null when no complete frame is ready.
function createFrameAligner(frameBytes) {
  let pending = null;
  return (chunk) => {
    const buf = pending ? Buffer.concat([pending, chunk]) : chunk;
    const whole = buf.length - (buf.length % frameBytes);
    pending = whole < buf.length ? buf.subarray(whole) : null;
    return whole > 0 ? buf.subarray(0, whole) : null;
  };
}

function createSource({ sampleRate, channels }) {
  const frameBytes = 2 * channels;
  const lag = Math.round(LAG_S * sampleRate);
  const align = createFrameAligner(frameBytes);
  let waiting = Buffer.alloc(0);
  let playing = false;
  let average = lag; // of what is left waiting, over many blocks

  return {
    push(chunk) {
      const whole = align(chunk);
      if (!whole) return;
      // Bounded: nothing is taken while the main recording stands still.
      const most = 2 * MAX_LAG_S * sampleRate * frameBytes;
      waiting = Buffer.concat([waiting.subarray(Math.max(0, waiting.length - most)), whole]);
    },
    // Adds the next frames to `out`, or nothing until enough is waiting.
    addTo(out) {
      const frames = out.length / frameBytes;
      let available = waiting.length / frameBytes;
      if (!playing && available < frames + lag) return;
      if (!playing || available > frames + MAX_LAG_S * sampleRate) {
        // Begin, or begin again, exactly `lag` behind.
        waiting = waiting.subarray((available - frames - lag) * frameBytes);
        available = frames + lag;
        average = lag;
        playing = true;
      }
      average += (available - frames - average) * 0.05;
      // How many frames to take for these: a few more or fewer to get back to lag.
      const limit = Math.ceil(frames / CORRECTION);
      const correction = Math.trunc(Math.max(-limit, Math.min(limit, (average - lag) / (lag / 10))));
      const taken = Math.max(1, frames + correction);
      const step = taken / frames;
      const usable = available >= taken ? frames : Math.floor(available / step);
      for (let i = 0; i < usable; i++) {
        const from = Math.floor(i * step) * frameBytes;
        for (let c = 0; c < frameBytes; c += 2) {
          const at = i * frameBytes + c;
          const sum = out.readInt16LE(at) + waiting.readInt16LE(from + c);
          out.writeInt16LE(Math.max(-32768, Math.min(32767, sum)), at);
        }
      }
      waiting = waiting.subarray(Math.min(taken, available) * frameBytes);
      // Ran dry: collect again before going on.
      if (usable < frames) playing = false;
    },
  };
}

/**
 * A stream that takes the main recording (interleaved s16le) and passes it on
 * in whole frames, with the added sources mixed in.
 *
 * @param {{ sampleRate: number, channels: number }} format
 * @param {(mixed: Buffer) => void} [onMixed] gets the same data
 */
function createMixer(format, onMixed = () => {}) {
  const align = createFrameAligner(2 * format.channels);
  const sources = new Set();
  const mixer = new Transform({
    transform(chunk, _encoding, done) {
      // After the sources' data that arrived at the same time has been read.
      setImmediate(() => {
        let whole = align(chunk);
        if (whole && sources.size > 0) {
          whole = Buffer.from(whole);
          for (const source of sources) source.addTo(whole);
        }
        if (whole) onMixed(whole);
        done(null, whole || undefined);
      });
    },
  });
  return {
    stream: mixer,
    /** @returns {{ push: (chunk: Buffer) => void, remove: () => void }} */
    addSource() {
      const source = createSource(format);
      sources.add(source);
      return { push: source.push, remove: () => sources.delete(source) };
    },
  };
}

module.exports = { createFrameAligner, createMixer };
