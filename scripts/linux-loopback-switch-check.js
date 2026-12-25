#!/usr/bin/env node
// Checks against a REAL PipeWire session that the system-audio capture records
// the default output and follows it: start on one sink, switch the default to
// another while capturing, then remove that one again. Audio must keep arriving
// each time. A silent virtual microphone is the default input throughout: with
// one present, a capture that only names an output as its target ends up on the
// microphone, which a machine without any input never shows. Another recording
// that the user moved to a second microphone and muted runs alongside, because
// the session manager remembers such choices and applies them to later streams.
//
// Usage: node scripts/linux-loopback-switch-check.js FIRST_SINK
// FIRST_SINK is the current default, with audio playing on the default output
// (not pinned to a device). The linux-loopback-pipewire job in
// .github/workflows/e2e.yml sets that up.

const { execFileSync, spawn } = require('child_process');
const { startLoopbackCapture, getDefaultSinkName } = require('../app/linux-loopback');
const { measurePeakRms } = require('./measure-pcm');

const SECOND_SINK = 'steno_switch_check';
const MICROPHONE = 'steno_switch_check_mic';
const OTHER_MICROPHONE = 'steno_switch_check_mic2';
const OTHER_RECORDER = 'steno_switch_check_recorder';
const SETTLE_MS = 1500;
const LISTEN_MS = 1500;
// Well below the test tone (thousands), well above dither or resampler noise.
const MIN_PEAK = 500;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pactl = (...args) => execFileSync('pactl', args, { encoding: 'utf8' }).trim();

async function waitForDefault(name) {
  let last;
  for (let i = 0; i < 20; i++) {
    try {
      last = getDefaultSinkName();
    } catch (err) {
      // There is briefly no default while the session manager picks a new one.
      last = `unknown (${err.message})`;
    }
    if (last === name) return;
    await sleep(250);
  }
  throw new Error(`default output is ${last}, expected ${name}`);
}

async function main() {
  const firstSink = process.argv[2];
  if (!firstSink) throw new Error('usage: linux-loopback-switch-check.js FIRST_SINK');
  await waitForDefault(firstSink);

  const modules = [];
  try {
    for (const name of [MICROPHONE, OTHER_MICROPHONE]) modules.push(loadMicrophone(name));
    pactl('set-default-source', MICROPHONE);
    await sleep(SETTLE_MS);
    await withOtherRecording(() => checkCapture(firstSink));
  } finally {
    modules.forEach(unload);
  }
  console.log('PASS: the capture followed the default output.');
}

const loadMicrophone = (name) => pactl(
  'load-module', 'module-null-sink', 'media.class=Audio/Source/Virtual',
  `sink_name=${name}`, 'channel_map=front-left,front-right',
);

// Clean-up only: a failure here must not hide why the check itself failed.
function cleanUp(...args) {
  try {
    pactl(...args);
  } catch (err) {
    console.error('clean-up failed:', err.message);
  }
}
const unload = (moduleId) => cleanUp('unload-module', moduleId);

async function withOtherRecording(check) {
  const recorder = spawn('pw-record', [`--properties={ node.name = ${OTHER_RECORDER} }`, '/dev/null'], {
    stdio: 'ignore',
  });
  recorder.on('error', (err) => console.error('other recording:', err.message));
  let stream = null;
  try {
    await sleep(SETTLE_MS);
    stream = JSON.parse(pactl('--format=json', 'list', 'source-outputs'))
      .find((s) => s.properties['node.name'] === OTHER_RECORDER)?.index;
    if (stream === undefined) throw new Error('the other recording did not start');
    pactl('move-source-output', stream, OTHER_MICROPHONE);
    pactl('set-source-output-mute', stream, '1');
    await sleep(SETTLE_MS);
    await check();
  } finally {
    if (stream != null) {
      // Remembered too, so do not leave other recordings muted on a desktop.
      cleanUp('set-source-output-mute', stream, '0');
      cleanUp('move-source-output', stream, MICROPHONE);
      await sleep(SETTLE_MS);
    }
    recorder.kill();
  }
}

async function checkCapture(firstSink) {
  const capture = await startLoopbackCapture({
    onError: (err) => console.error('capture error:', err),
  });
  let chunks = [];
  capture.stdout.on('data', (chunk) => chunks.push(chunk));

  const expectAudio = async (when) => {
    await sleep(SETTLE_MS);
    chunks = [];
    await sleep(LISTEN_MS);
    const pcm = Buffer.concat(chunks);
    const { peak } = measurePeakRms(pcm.subarray(0, pcm.length - (pcm.length % 4)));
    console.log(`${when}: ${pcm.length} bytes, peak ${peak}/32768`);
    if (peak < MIN_PEAK) throw new Error(`no system audio ${when}`);
  };

  let moduleId = null;
  try {
    await expectAudio('on the first output');
    moduleId = pactl('load-module', 'module-null-sink', `sink_name=${SECOND_SINK}`);
    pactl('set-default-sink', SECOND_SINK);
    await waitForDefault(SECOND_SINK);
    await expectAudio('after switching to the second output');
    pactl('unload-module', moduleId);
    moduleId = null;
    await waitForDefault(firstSink);
    await expectAudio('after the second output was removed');
  } finally {
    if (moduleId) unload(moduleId);
    await capture.stop();
  }
}

main().catch((err) => {
  console.error('switch check failed:', err.message);
  process.exit(1);
});
