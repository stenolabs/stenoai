// Linux system-audio loopback.
//
// WHY NOT getDisplayMedia (the mac/Windows path): on Wayland its video capture
// goes through xdg-desktop-portal's ScreenCast interface, which shows a
// screen-share picker — for a video track we discard immediately. mac/Windows
// show no dialog, so that would be a real UX regression.
//
// PipeWire exposes every sink's monitor ports to any client with normal
// desktop-session access, so talking to it directly needs no portal and shows
// no picker. The renderer (lib/linuxLoopbackStream.ts) wraps the PCM in a
// MediaStreamTrackGenerator, landing in the same createMediaStreamSource call
// mac/Windows already use.

const childProcess = require('child_process');
const { withoutBackendCredentials } = require('./backend-cli');
const { createMixer } = require('./linux-loopback-mixer');
const { followCallOutputs } = require('./linux-loopback-outputs');
const { watchCallMicrophone } = require('./linux-call-microphone');
const { keepChosenMicrophone } = require('./linux-chosen-microphone');
const { watchForSilentCall } = require('./linux-silent-call');

// PipeWire's tools need the session env (XDG_RUNTIME_DIR), not Steno's credentials.
const helperEnv = () => withoutBackendCredentials(process.env);

// Both tools ship in `pipewire-bin`, which Ubuntu's desktop image installs by
// default — nothing to bundle. A runtime capability check, not a platform one:
// status === 0 (rather than just "not ENOENT") so a present-but-unexecutable
// binary reports unsupported instead of failing mid-recording. pw-dump is
// checked too because getDefaultSinkName needs it.
function isRunnable(bin) {
  const probe = childProcess.spawnSync(bin, ['--version'], { env: helperEnv() });
  return !probe.error && probe.status === 0;
}

function isLinuxLoopbackSupported() {
  if (process.platform !== 'linux') return false;
  return isRunnable('pw-record') && isRunnable('pw-dump');
}

// Runs queued operations one at a time. main.js serialises loopback start/stop
// on this: the start handler reads the active-capture ref and then awaits twice
// before assigning it, so two overlapping starts would each pass that check and
// the loser's pw-record would be orphaned. A rejected operation settles the
// queue without wedging later ones.
function createSerialQueue() {
  let tail = Promise.resolve();
  return (fn) => {
    const run = tail.then(fn, fn);
    tail = run.then(() => {}, () => {});
    return run;
  };
}

// Resolves the current default output device's PipeWire node NAME (not a
// numeric id — ids are per-session and can change; the name survives device
// hot-swaps and is what PipeWire's own "default" metadata object tracks).
function getDefaultSinkName() {
  const result = childProcess.spawnSync('pw-dump', [], { maxBuffer: 32 * 1024 * 1024, env: helperEnv() });
  // A spawn failure (pw-dump missing/unexecutable) leaves status null, so
  // report result.error first — otherwise this read as "pw-dump failed: null".
  if (result.error) throw new Error(`pw-dump could not run: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`pw-dump failed: ${result.stderr?.toString() || `exit ${result.status}`}`);
  }
  const objects = JSON.parse(result.stdout.toString());
  const defaultMeta = objects.find(
    (o) => o.type === 'PipeWire:Interface:Metadata' && o.props?.['metadata.name'] === 'default',
  );
  if (!defaultMeta) throw new Error('no PipeWire "default" metadata object found');
  const sinkEntry = defaultMeta.metadata.find((m) => m.key === 'default.audio.sink');
  const name = sinkEntry?.value?.name;
  if (!name) throw new Error('no default.audio.sink set in PipeWire metadata');
  return name;
}

// From PipeWire 1.4 on, pw-record writes an audio file to stdout unless told
// --raw: a header first, and from 1.6.4 on also the samples in that file
// format's byte order, which turns the whole capture into noise. Older versions
// (Ubuntu 24.04 has 1.0) reject the option and need none. Asked at every start,
// because PipeWire can be updated while Steno runs.
function needsRawFlag() {
  const help = childProcess.spawnSync('pw-record', ['--help'], {
    env: helperEnv(),
    timeout: 5000,
    killSignal: 'SIGKILL',
  });
  // Guessing here could record noise without anyone noticing, so fail instead.
  if (help.error) throw new Error(`pw-record --help could not run: ${help.error.message}`);
  if (help.status !== 0) throw new Error(`pw-record --help failed: exit ${help.status}`);
  return /\s--raw\s/.test(`${help.stdout}${help.stderr}`);
}

// pw-record arguments. Deliberately no --target. Naming an output there pins the
// capture to it, so switching to a headset mid-meeting records only silence from
// then on, and with a microphone present the session manager links such a capture
// to the microphone instead. stream.capture.sink asks the session manager for the
// monitor of the default output, and it relinks the running stream whenever the
// default changes or the device goes away.
//
// The session manager also remembers the device, volume and mute state a user
// once gave a stream, by the stream's role, and applies them to the next one. A
// role of our own keeps other recordings' settings away from this capture, and
// this capture's away from them. The other properties make it start unmuted on
// the default output even if this capture itself was changed by hand before
// (WirePlumber 0.4 does keep a mute the user set on Steno's own capture).
// --media-role has to be a flag of its own: older pw-record versions overwrite
// a role given in --properties.
//
// With `output`, a device's node name, the capture records that device and no
// other: once it goes away the capture ends instead of moving to the default
// output or the microphone.
function loopbackArgs({ sampleRate, channels, raw = false, output }) {
  const target = output
    ? `${JSON.stringify(output)}, node.dont-reconnect = true, node.dont-fallback = true`
    : '-1';
  return [
    ...(raw ? ['--raw'] : []),
    `--properties={ stream.capture.sink = true, state.restore-props = false, state.restore-target = false, target.object = ${target} }`,
    '--media-role=StenoSystemAudio',
    '--format=s16',
    `--rate=${sampleRate}`,
    `--channels=${channels}`,
    '-', // stdout, raw PCM
  ];
}

// Captures what the default output plays, and calls that play on another one
// (see linux-loopback-outputs.js), as raw interleaved PCM in whole frames on
// stdout. onCallMicrophone reports the microphone of a call, also when it changes
// (see linux-call-microphone.js), onSilentCall a call nothing is heard of (see
// linux-silent-call.js), not counted while isPaused. The microphone of isOwn
// stays the chosen one (see linux-chosen-microphone.js); with followsCall it was
// chosen for the call, and only until that is over.
// Resolves only once pw-record has actually spawned — otherwise a spawn error
// surfaces after the IPC handler already reported success, leaving the
// recording with a dead system channel. stop() SIGTERMs and awaits exit.
function startLoopbackCapture({ sampleRate = 48000, channels = 2, onError, onLog, onCallMicrophone, onSilentCall, isPaused, isOwn, followsCall = false } = {}) {
  // Only the output at the start, for the log. Still read up front: without a
  // default output pw-record would run but never deliver audio, so fail here.
  const target = getDefaultSinkName();
  const raw = needsRawFlag();
  const env = helperEnv();
  const record = (output) => childProcess.spawn('pw-record', loopbackArgs({ sampleRate, channels, raw, output }), { env });
  const proc = record();
  proc.stderr.on('data', () => {}); // pw-record logs progress to stderr; not an error signal
  let others = null;
  const chosen = isOwn && keepChosenMicrophone({ isOwn, onLog });
  const microphone = onCallMicrophone && watchCallMicrophone({
    isOwn,
    onChange: (label) => {
      if (followsCall) chosen?.setHeld(label !== null);
      onCallMicrophone(label);
    },
  });
  const silence = onSilentCall && watchForSilentCall({ isOwn, sampleRate, channels, isPaused, onSilent: onSilentCall });
  const stopFollowing = () => {
    others?.stop();
    microphone?.stop();
    chosen?.stop();
    silence?.stop();
  };
  proc.once('exit', stopFollowing);
  const stop = () =>
    new Promise((resolve) => {
      stopFollowing();
      if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
      proc.once('exit', () => resolve());
      proc.kill('SIGTERM');
    });
  return new Promise((resolve, reject) => {
    proc.once('spawn', () => {
      // Past startup: further errors are a live-capture problem for the
      // caller's onError, not a failed start.
      proc.on('error', (err) => onError?.(err));
      const mixer = createMixer({ sampleRate, channels }, silence?.hear);
      others = followCallOutputs({
        pid: proc.pid, env, record, addSource: mixer.addSource, isOwn, onLog,
        onGraph: (graph) => {
          chosen?.update(graph);
          microphone?.update(graph);
          silence?.update(graph);
        },
      });
      resolve({ proc, stdout: proc.stdout.pipe(mixer.stream), stop, target, sampleRate, channels });
    });
    proc.once('error', reject);
  });
}

module.exports = {
  isLinuxLoopbackSupported,
  getDefaultSinkName,
  loopbackArgs,
  startLoopbackCapture,
  createSerialQueue,
};
