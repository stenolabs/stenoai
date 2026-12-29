'use strict';

// The microphone of the call that is on.
//
// Meeting apps let people pick a device of their own, a headset for example,
// while the default microphone stays the one of a webcam. With Auto detect, which is
// the default in Settings, Steno then records with the one the call uses.
//
// Known by its description: Chromium shows that as the device's label, and its
// device ids say nothing about the PipeWire node.

const childProcess = require('child_process');
const { withoutBackendCredentials } = require('./backend-cli');
const { isMicrophoneStream } = require('./linux-mic-monitor');
const { createGraph, propsOf, appIdOf } = require('./linux-loopback-outputs');
const { isBrowserApp, isMeetingApp } = require('./meeting-detect');

// A recording does not start before this is known, so not for long.
const DUMP_TIMEOUT_MS = 500;
// A stream can be on another device for a moment before it is moved to its own.
const SETTLE_MS = 500;
// Apps close and reopen their microphone during a call, when muted for example.
const END_MS = 10_000;

// Not Audio/Source/Internal, which has the name of the Bluetooth microphone it
// belongs to and is not offered to apps.
const isMicrophone = (node) => /^Audio\/(Source(\/Virtual)?|Duplex)$/.test(propsOf(node)['media.class']);

// Chromium leaves the owner's name out of "Alex's AirPods".
const labelOf = (node) => {
  const name = propsOf(node)['node.description'];
  return name?.includes('AirPods') ? 'AirPods' : name;
};

/**
 * The streams calls record a microphone with: those of meeting apps, and those of
 * browsers and unknown apps while the app also plays something.
 *
 * @returns {{ meetings: { node: object, app: object }[], others: { node: object, app: object }[] }}
 */
function findCallStreams(graph, isOwn = () => false) {
  const running = graph.all('node').filter((n) => n.info.state === 'running');
  const playing = new Set(running
    .filter((n) => propsOf(n)['media.class'] === 'Stream/Output/Audio')
    .map((n) => appIdOf(graph, propsOf(n), isOwn)));
  const meetings = [];
  const others = [];
  for (const n of running) {
    if (!isMicrophoneStream(propsOf(n))) continue;
    const appId = appIdOf(graph, propsOf(n), isOwn);
    if (!appId) continue;
    const app = { source: 'pipewire', app_id: appId };
    if (isMeetingApp(app) && !isBrowserApp(app)) meetings.push({ node: n, app });
    else if (playing.has(appId)) others.push({ node: n, app });
  }
  return { meetings, others };
}

/**
 * @param {ReturnType<typeof createGraph>} graph
 * @param {(app: object) => boolean} [isOwn] true for Steno's own streams
 * @returns {string | null} the label of the microphone. Null without a
 *   call, and when it is not clear which one it is: calls on different
 *   microphones, or two devices of the same name.
 */
function findCallMicrophone(graph, isOwn = () => false) {
  const microphonesOf = new Map(); // stream id -> node ids of its microphones
  for (const { info } of graph.all('link')) {
    const from = info['output-node-id'];
    const to = info['input-node-id'];
    if (isMicrophone(graph.get(from))) microphonesOf.set(to, [...(microphonesOf.get(to) || []), from]);
  }
  const usedBy = (streams) => [...new Set(streams.flatMap(({ node }) => microphonesOf.get(node.id) || []))];
  const { meetings, others } = findCallStreams(graph, isOwn);
  // Meeting apps go first.
  const candidates = [usedBy(meetings), usedBy(others)].find((ids) => ids.length > 0) || [];
  if (candidates.length !== 1) return null;
  const label = labelOf(graph.get(candidates[0]));
  const sameLabel = graph.all('node').filter((n) => isMicrophone(n) && labelOf(n) === label);
  return label && sameLabel.length === 1 ? label : null;
}

/** The microphone of the call that is on right now, for the start of a recording. */
function getCallMicrophone(isOwn) {
  return new Promise((resolve, reject) => {
    const env = withoutBackendCredentials(process.env);
    childProcess.execFile('pw-dump', [], {
      env, maxBuffer: 32 * 1024 * 1024, timeout: DUMP_TIMEOUT_MS, killSignal: 'SIGKILL',
    }, (error, stdout) => {
      if (error) return reject(error);
      try {
        const graph = createGraph();
        graph.apply(JSON.parse(stdout));
        resolve(findCallMicrophone(graph, isOwn));
      } catch (e) {
        reject(e);
      }
    });
  });
}

/**
 * Reports the microphone of a call during a recording, whenever it is another one
 * than before, and null once the call is over. `update` takes the graph whenever it changed.
 */
function watchCallMicrophone({ isOwn, onChange }) {
  // Not null: a call that was on when the recording started may be over by the
  // first graph, and that is to be reported too.
  let candidate;
  let reported;
  let timer = null;
  return {
    update(graph) {
      const found = findCallMicrophone(graph, isOwn);
      if (found === candidate) return;
      candidate = found;
      clearTimeout(timer);
      if (found === reported) return;
      timer = setTimeout(() => {
        reported = found;
        onChange(found);
      }, found ? SETTLE_MS : END_MS);
    },
    stop: () => clearTimeout(timer),
  };
}

module.exports = { SETTLE_MS, END_MS, findCallStreams, findCallMicrophone, getCallMicrophone, watchCallMicrophone };
