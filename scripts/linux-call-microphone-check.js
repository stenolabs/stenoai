#!/usr/bin/env node
// Checks against a REAL PipeWire session that the microphone a call uses is
// found, at the start of a recording and when it changes during one.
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
  const args = [`--property=application.process.binary=${app}`, `--device=${microphone}`, '--raw', '/dev/null'];
  const child = spawn('parecord', args, { stdio: 'ignore' });
  children.push(child);
  return child;
};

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
    record('steno_app', 'steno_mic_webcam');
    await until('reported during a recording', () => reported.at(-1) === 'StenoHeadset');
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
