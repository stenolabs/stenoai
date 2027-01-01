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

const WAIT_MS = 10_000;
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

async function main() {
  let capture = null;
  try {
    addMicrophone('steno_mic_webcam', 'StenoWebcam');
    addMicrophone('steno_mic_headset', 'StenoHeadset');
    if (await getCallMicrophone(isOwn) !== null) throw new Error('found a call without one');
    const call = record('Discord', 'steno_mic_headset');
    await until('found at the start', async () => await getCallMicrophone(isOwn) === 'StenoHeadset');

    const reported = [];
    capture = await startLoopbackCapture({ isOwn, onCallMicrophone: (label) => reported.push(label) });
    capture.stdout.resume();
    // The microphone in use is the default one, and then no longer: WirePlumber
    // would move the recording along.
    pactl('set-default-source', 'steno_mic_webcam');
    const recording = record('steno_app', 'steno_mic_webcam');
    await until('reported during a recording', () => reported.at(-1) === 'StenoHeadset');
    await until('the recording has its microphone', () => recordsWith('steno_app') === 'steno_mic_webcam');
    await sleep(1000);
    pactl('set-default-source', 'steno_mic_headset');
    await sleep(2000);
    if (recordsWith('steno_app') !== 'steno_mic_webcam') throw new Error('the recording left its microphone');
    console.log('the recording kept its microphone');
    // WirePlumber must not have remembered the microphone for the next recording.
    recording.kill();
    await until('the recording ended', () => !recordsWith('steno_app'));
    record('steno_app');
    await until('the next one uses the default microphone', () => recordsWith('steno_app') === 'steno_mic_headset');
    call.kill();
    record('Discord', 'steno_mic_webcam');
    await until('reported when it changed', () => reported.at(-1) === 'StenoWebcam');
  } finally {
    for (const child of children) child.kill();
    await capture?.stop();
    for (const id of modules.reverse()) pactl('unload-module', id);
  }
  console.log('PASS: the microphone of a call is found.');
}

main().catch((err) => {
  console.error('call microphone check failed:', err.message);
  process.exit(1);
});
