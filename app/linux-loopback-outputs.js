'use strict';

// Calls that do not play on the default output.
//
// The capture in linux-loopback.js records the default output. Meeting apps let
// people pick a device of their own, a headset for example, and then play past
// it: the other side of the call was missing from the recording. This finds the
// outputs that need a recording of their own: those an app plays on that also
// uses the microphone. What other apps play there and nowhere else, music or a
// screen reader, does not start one.
//
// `pw-dump --monitor` reports the graph. Nothing in it is changed.

const childProcess = require('child_process');
const {
  PW_DUMP_MONITOR_ARGS, createJsonArraySplitter, identifyApp, isMicrophoneStream,
} = require('./linux-mic-monitor');

const TYPE = {
  'PipeWire:Interface:Node': 'node',
  'PipeWire:Interface:Client': 'client',
  'PipeWire:Interface:Link': 'link',
};
const RESTART_MS = 2000;
// Apps close and reopen their stream during a call. The recording of an output
// goes on for this long after the last one, so it does not miss the beginning.
const LINGER_MS = 10_000;

// The objects pw-dump listed, by id. An update may leave out what did not change.
function createGraph() {
  const objects = new Map();
  return {
    clear: () => objects.clear(),
    apply(list) {
      for (const o of list) {
        if (!o || typeof o.id !== 'number') continue;
        if (o.info === null) {
          objects.delete(o.id);
          continue;
        }
        const kind = TYPE[o.type];
        if (!kind || !o.info) continue;
        const old = objects.get(o.id);
        objects.set(o.id, {
          id: o.id,
          kind,
          info: { ...(old?.kind === kind && old.info), ...o.info },
        });
      }
    },
    all: (kind) => [...objects.values()].filter((o) => o.kind === kind),
    get: (id) => objects.get(id),
  };
}

const propsOf = (o) => o?.info.props || {};

/** The id of the app a stream belongs to. Empty for Steno's own, and when it is not known. */
function appIdOf(graph, props, isOwn) {
  // A virtual device, such as an echo canceller, is not an app: it passes on
  // what is recorded where it was played.
  if (props['node.link-group']) return '';
  // Its client may be listed later, and names a Flatpak app differently.
  if (props['client.id'] !== undefined && !graph.get(props['client.id'])) return '';
  const app = identifyApp(props, propsOf(graph.get(props['client.id'])));
  return isOwn(app) ? '' : app.appId;
}

/**
 * Which outputs calls play on, apart from what the main capture records.
 * Null while that capture is not linked to an output: it has just started, or
 * the default output is changing.
 *
 * @param {ReturnType<typeof createGraph>} graph
 * @param {{ pid: number, callers: Set<string>, isOwn?: (app: object) => boolean }} o
 *   `pid` of the main capture. `callers` holds the apps that used the microphone
 *   so far and is added to: an app may close its microphone while muted.
 * @returns {{ wanted: Set<string>, possible: Set<string> } | null} node names of
 *   the outputs calls play on, and of all that would not be recorded twice
 */
function planOutputs(graph, { pid, callers, isOwn = () => false }) {
  const nodes = graph.all('node');
  const clientOf = (props) => propsOf(graph.get(props['client.id']));
  const appOf = (props) => appIdOf(graph, props, isOwn);

  const capture = nodes.find((n) => {
    const props = propsOf(n);
    // A sandboxed app can have the same pid, but not this role (linux-loopback.js).
    return props['media.role'] === 'StenoSystemAudio'
      && Number(props['application.process.id'] ?? clientOf(props)['application.process.id']) === pid;
  });
  if (!capture) return null;

  const isOutput = (id) => String(propsOf(graph.get(id))['media.class']).startsWith('Audio/Sink');
  const targets = new Map(); // node id -> ids of the nodes it plays into
  const recorded = new Set();
  for (const { info } of graph.all('link')) {
    const from = info['output-node-id'];
    const to = info['input-node-id'];
    if (to === capture.id && isOutput(from)) recorded.add(from);
    if (!targets.has(from)) targets.set(from, new Set());
    targets.get(from).add(to);
  }
  if (recorded.size === 0) return null;

  // Virtual devices and effects pass audio on, over links or inside a group of
  // nodes that belong together.
  const groups = new Map();
  for (const n of nodes) {
    const group = propsOf(n)['node.link-group'];
    if (group) groups.set(group, [...(groups.get(group) || []), n.id]);
  }
  const reachesRecorded = (start) => {
    const seen = new Set([start]);
    for (const id of seen) {
      if (recorded.has(id)) return true;
      const group = propsOf(graph.get(id))['node.link-group'];
      for (const next of [...(targets.get(id) || []), ...(groups.get(group) || [])]) seen.add(next);
    }
    return false;
  };

  for (const n of nodes) {
    if (!isMicrophoneStream(propsOf(n)) || n.info.state !== 'running') continue;
    const app = appOf(propsOf(n));
    if (app) callers.add(app);
  }

  const possible = new Set(nodes
    .filter((n) => isOutput(n.id) && !reachesRecorded(n.id))
    .map((n) => propsOf(n)['node.name']));
  const wanted = new Set();
  for (const n of nodes) {
    const props = propsOf(n);
    if (props['media.class'] !== 'Stream/Output/Audio' || !callers.has(appOf(props))) continue;
    // One that also plays on the recorded output is recorded already.
    if (reachesRecorded(n.id)) continue;
    for (const id of targets.get(n.id) || []) {
      const name = propsOf(graph.get(id))['node.name'];
      if (possible.has(name)) wanted.add(name);
    }
  }
  return { wanted, possible };
}

/**
 * Records the outputs calls play on, apart from the default one, until stop()
 * is called.
 *
 * @param {Object} o
 * @param {number} o.pid of the main capture
 * @param {NodeJS.ProcessEnv} o.env
 * @param {(name: string) => import('child_process').ChildProcess} o.record
 *   starts a recording of the output with that node name
 * @param {() => { push: (chunk: Buffer) => void, remove: () => void }} o.addSource
 * @param {(app: object) => boolean} [o.isOwn] true for Steno's own streams
 * @param {(text: string) => void} [o.onLog]
 * @param {(graph: ReturnType<typeof createGraph>) => void} [o.onGraph] called after each change
 */
function followCallOutputs({ pid, env, record, addSource, isOwn, onLog = () => {}, onGraph = () => {} }) {
  const graph = createGraph();
  const callers = new Set();
  const recordings = new Map(); // node name -> { end, linger }
  const failed = new Set(); // node names not to try again yet
  let monitor = null;
  let restart = null;
  let stopped = false;

  function begin(name) {
    const proc = record(name);
    const source = addSource();
    const recording = { linger: null };
    recording.end = () => {
      if (recordings.get(name) !== recording) return;
      recordings.delete(name);
      clearTimeout(recording.linger);
      source.remove();
      proc.kill();
    };
    const onLost = (why) => {
      if (recordings.get(name) !== recording) return;
      recording.end();
      onLog(`recording of ${name} ended (${why})`);
      failed.add(name);
      setTimeout(() => {
        failed.delete(name);
        update();
      }, RESTART_MS);
    };
    recordings.set(name, recording);
    proc.stdout.on('data', source.push);
    proc.stderr.on('data', () => {}); // progress, as for the main capture
    proc.on('error', (error) => onLost(error.message));
    proc.on('exit', (code, signal) => onLost(signal || `exit ${code}`));
    onLog(`a call plays on ${name}, recording it too`);
  }

  function update() {
    const plan = stopped ? null : planOutputs(graph, { pid, callers, isOwn });
    if (!plan) return;
    for (const [name, recording] of [...recordings]) {
      if (plan.wanted.has(name)) {
        clearTimeout(recording.linger);
        recording.linger = null;
      } else if (!plan.possible.has(name)) {
        // Gone, or recorded by the main capture from now on.
        recording.end();
      } else {
        recording.linger ??= setTimeout(recording.end, LINGER_MS);
      }
    }
    for (const name of plan.wanted) if (!recordings.has(name) && !failed.has(name)) begin(name);
  }

  function start() {
    graph.clear();
    const proc = childProcess.spawn('pw-dump', PW_DUMP_MONITOR_ARGS, { env, stdio: ['ignore', 'pipe', 'ignore'] });
    monitor = proc;
    const feed = createJsonArraySplitter((list) => {
      graph.apply(list);
      update();
      onGraph(graph);
    }, (error) => onLog(`could not follow the outputs: ${error.message}`));
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => { if (!stopped) feed(chunk); });
    let ended = false;
    const onEnd = (why) => {
      if (ended || stopped) return;
      ended = true;
      onLog(`pw-dump ended (${why}); trying again`);
      restart = setTimeout(start, RESTART_MS);
    };
    proc.on('error', (error) => onEnd(error.message));
    proc.on('exit', (code, signal) => onEnd(signal || `exit ${code}`));
  }
  start();

  return {
    stop() {
      stopped = true;
      clearTimeout(restart);
      monitor?.kill();
      for (const recording of [...recordings.values()]) recording.end();
    },
  };
}

module.exports = { LINGER_MS, createGraph, propsOf, appIdOf, planOutputs, followCallOutputs };
