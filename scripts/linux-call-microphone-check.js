#!/usr/bin/env node
// Checks against a REAL PipeWire session that the microphone a call uses is
// found, at the start of a recording and when it changes during one, and that
// the recording stays on the microphone chosen for it.
//
// Usage: node scripts/linux-call-microphone-check.js
// Run by scripts/linux-loopback-session-check.sh.

const { execFileSync, spawn } = require('child_process');
const { startLoopbackCapture } = require('../app/linux-loopback');
const { getCallMicrophone } = require('../app/linux-call-microphone');

// Longer than a call is waited for to come back (END_MS).
const WAIT_MS = 20_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pactl = (...args) => execFileSync('pactl', args, { encoding: 'utf8' }).trim();
const isOwn = (app) => app.binary === 'steno_app';

const modules = [];
const children = [];
const addMicrophone = (name, description) => modules.push(pactl(
  'load-module', 'module-null-sink', 'media.class=Audio/Source/Virtual', `sink_name=${name}`,
  'channel_map=front-left,front-right', `sink_properties=device.description=${description}`,
));
const record = (app, microphone) => {
  const args = [
    `--property=application.process.binary=${app}`, ...(microphone ? [`--device=${microphone}`] : []),
    '--raw', '/dev/null',
  ];
  const child = spawn('parecord', args, { stdio: 'ignore' });
  children.push(child);
  return child;
};

/** The name of the microphone this app records with. */
function recordsWith(app) {
  const list = (kind) => JSON.parse(execFileSync('pactl', ['--format=json', 'list', kind], { encoding: 'utf8' }));
  const stream = list('source-outputs').find((s) => s.properties['application.process.binary'] === app);
  return stream && list('sources').find((s) => s.index === stream.source)?.name;
}

async function until(what, isTrue) {
  const end = Date.now() + WAIT_MS;
  while (!(await isTrue())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await sleep(100);
  }
  console.log(what);
}

async function setDefault(microphone) {
  pactl('set-default-source', microphone);
  await until(`${microphone} is the default`, () => pactl('get-default-source') === microphone);
}

async function main() {
  let capture = null;
  const defaultBefore = pactl('get-default-source');
  try {
    addMicrophone('steno_mic_webcam', 'StenoWebcam');
    addMicrophone('steno_mic_headset', 'StenoHeadset');
    if (await getCallMicrophone(isOwn) !== null) throw new Error('found a call without one');
    const call = record('Discord', 'steno_mic_headset');
    await until('found at the start', async () => await getCallMicrophone(isOwn) === 'StenoHeadset');

    // The microphone in use is the default one, and then no longer: WirePlumber
    // moves a recording along, as it does with this other app.
    await setDefault('steno_mic_webcam');
    const recording = record('steno_app', 'steno_mic_webcam');
    record('other_app', 'steno_mic_webcam');
    for (const app of ['steno_app', 'other_app']) {
      await until(`${app} has its microphone`, () => recordsWith(app) === 'steno_mic_webcam');
    }
    const reported = [];
    const onCallMicrophone = (label) => reported.push(label);
    capture = await startLoopbackCapture({ isOwn, onCallMicrophone });
    capture.stdout.resume();
    await until('reported during a recording', () => reported.at(-1) === 'StenoHeadset');
    await sleep(1000);
    await setDefault('steno_mic_headset');
    await until('the other app was moved along', () => recordsWith('other_app') === 'steno_mic_headset');
    await sleep(1000);
    if (recordsWith('steno_app') !== 'steno_mic_webcam') throw new Error('the recording left its microphone');
    console.log('the recording kept its microphone');
    // WirePlumber must not have remembered the microphone for the next recording.
    recording.kill();
    await until('the recording ended', () => !recordsWith('steno_app'));
    const next = record('steno_app');
    await until('the next one uses the default microphone', () => recordsWith('steno_app') === 'steno_mic_headset');
    next.kill();
    call.kill();
    const secondCall = record('Discord', 'steno_mic_webcam');
    await until('reported when it changed', () => reported.at(-1) === 'StenoWebcam');
    await capture.stop();

    // With Auto detect, the microphone is that of the call only until it is over,
    // whether it was the default one at first or not.
    await until('that recording ended', () => !recordsWith('steno_app'));
    let current = secondCall;
    for (const first of ['steno_mic_webcam', 'steno_mic_headset']) {
      await setDefault(first);
      const followed = record('steno_app', 'steno_mic_webcam');
      await until('the recording has the microphone of the call', () => recordsWith('steno_app') === 'steno_mic_webcam');
      capture = await startLoopbackCapture({ isOwn, onCallMicrophone, followsCall: true });
      capture.stdout.resume();
      await sleep(1500);
      await setDefault('steno_mic_headset');
      await sleep(2000);
      if (recordsWith('steno_app') !== 'steno_mic_webcam') throw new Error('the recording left the microphone of the call');
      current.kill();
      await until('it uses the default one after the call', () => recordsWith('steno_app') === 'steno_mic_headset');
      await capture.stop();
      followed.kill();
      await until('that recording ended', () => !recordsWith('steno_app'));
      current = record('Discord', 'steno_mic_webcam');
      await until('the next call', async () => await getCallMicrophone(isOwn) === 'StenoWebcam');
    }
  } finally {
    for (const child of children) child.kill();
    await capture?.stop();
    // None, or a virtual one of PipeWire's own, cannot be set.
    try { pactl('set-default-source', defaultBefore); } catch { /* nothing to restore */ }
    for (const id of modules.reverse()) pactl('unload-module', id);
  }
  console.log('PASS: the microphone of a call is found.');
}

main().catch((err) => {
  console.error('call microphone check failed:', err.message);
  process.exit(1);
});
