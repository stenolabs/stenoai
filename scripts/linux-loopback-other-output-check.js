#!/usr/bin/env node
// Checks against a REAL PipeWire session that a call is recorded which plays
// past the default output, on a device chosen in the meeting app itself. The
// default output stays silent. It must be recorded once, also when the default
// output changes to that device and back, when the device is unplugged, and when
// the app plays into a virtual device that passes on to the default output.
//
// Usage: node scripts/linux-loopback-other-output-check.js DEFAULT_SINK TONE_WAV
// DEFAULT_SINK is the current default, with nothing playing on it. Run by
// scripts/linux-loopback-session-check.sh.

const { execFileSync, spawn } = require('child_process');
const { startLoopbackCapture } = require('../app/linux-loopback');
const { measurePeakRms } = require('./measure-pcm');

const HEADSET = 'steno_headset';
const VIRTUAL = 'steno_virtual';
const MICROPHONE = 'steno_call_mic';
const SETTLE_MS = 2000;
const LISTEN_MS = 1500;
const SILENT_PEAK = 50;
// The tone peaks at 0.35 of full scale.
const TONE_PEAK = 0.35 * 32768;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pactl = (...args) => execFileSync('pactl', args, { encoding: 'utf8' }).trim();
const recordings = () => JSON.parse(pactl('--format=json', 'list', 'source-outputs'))
  .filter((s) => s.properties['media.role'] === 'StenoSystemAudio').length;

// One channel of interleaved stereo s16.
function channel(pcm, index) {
  const out = Buffer.alloc(Math.floor(pcm.length / 4) * 2);
  for (let i = 0; i < out.length; i += 2) pcm.copy(out, i, i * 2 + index * 2, i * 2 + index * 2 + 2);
  return out;
}

async function main() {
  const [defaultSink, tone] = process.argv.slice(2);
  if (!tone) throw new Error('usage: linux-loopback-other-output-check.js DEFAULT_SINK TONE_WAV');

  const modules = new Map();
  const load = (name, ...args) => modules.set(name, pactl('load-module', ...args));
  const unload = (name) => {
    pactl('unload-module', modules.get(name));
    modules.delete(name);
  };
  const as = (app) => `--property=application.process.binary=${app}`;
  let player = null;
  const play = async (app, sink) => {
    player?.kill();
    player = sink && spawn('paplay', [as(app), `--device=${sink}`, tone], { stdio: 'ignore' });
  };

  load(MICROPHONE, 'module-null-sink', 'media.class=Audio/Source/Virtual', `sink_name=${MICROPHONE}`, 'channel_map=front-left,front-right');
  load(HEADSET, 'module-null-sink', `sink_name=${HEADSET}`);
  let microphone = null;
  let capture = null;
  let chunks = [];

  const expect = async (when, { audio, streams }) => {
    await sleep(SETTLE_MS);
    chunks = [];
    await sleep(LISTEN_MS);
    const pcm = Buffer.concat(chunks);
    const peaks = [0, 1].map((side) => measurePeakRms(channel(pcm, side)).peak);
    const found = recordings();
    console.log(`${when}: ${pcm.length} bytes, peaks ${peaks.join(' and ')}, ${found} recording(s)`);
    // Stopping would show as missing bytes; the tone alone cannot tell.
    if (pcm.length < 48000 * 4 * (LISTEN_MS / 1000) * 0.8) throw new Error(`the capture stalled ${when}`);
    if (found !== streams) throw new Error(`expected ${streams} recording(s) ${when}`);
    const [min, max] = audio ? [TONE_PEAK * 0.7, TONE_PEAK * 1.2] : [0, SILENT_PEAK];
    if (peaks.some((peak) => peak < min || peak > max)) throw new Error(`unexpected level ${when}`);
  };

  try {
    capture = await startLoopbackCapture({
      onError: (err) => console.error('capture error:', err),
      onLog: (text) => console.log(`  ${text}`),
    });
    capture.stdout.on('data', (chunk) => chunks.push(chunk));
    await play('steno_music', HEADSET);
    await expect('with music on another output', { audio: false, streams: 1 });

    microphone = spawn('parecord', [as('steno_call'), `--device=${MICROPHONE}`, '--raw', '/dev/null'], { stdio: 'ignore' });
    await play('steno_call', HEADSET);
    await expect('with a call on another output', { audio: true, streams: 2 });
    pactl('set-default-sink', HEADSET);
    await expect('after that output became the default', { audio: true, streams: 1 });
    pactl('set-default-sink', defaultSink);
    await play('steno_call', HEADSET); // the default changing had moved it as well
    await expect('after the default changed back', { audio: true, streams: 2 });
    unload(HEADSET); // the sound server moves the call to the default output
    await play('steno_call', defaultSink);
    await expect('after the output was unplugged', { audio: true, streams: 1 });

    load(VIRTUAL, 'module-null-sink', `sink_name=${VIRTUAL}`);
    load('loopback', 'module-loopback', `source=${VIRTUAL}.monitor`, `sink=${defaultSink}`);
    await play('steno_call', VIRTUAL);
    await expect('with a call on a virtual device that plays on the default output', { audio: true, streams: 1 });
  } finally {
    player?.kill();
    microphone?.kill();
    await capture?.stop();
    for (const name of [...modules.keys()].reverse()) {
      try {
        unload(name);
      } catch (err) {
        console.error('clean-up failed:', err.message);
      }
    }
  }
  console.log('PASS: calls on other outputs are recorded, and only once.');
}

main().catch((err) => {
  console.error('other output check failed:', err.message);
  process.exit(1);
});
