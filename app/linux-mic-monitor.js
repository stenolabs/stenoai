'use strict';

// Meeting detection on Linux: who is using the microphone, from PipeWire.
//
// macOS has a Swift helper (mic-monitor/) that prints one JSON line per app
// that starts or stops capturing audio; main.js turns those into "Meeting
// detected" notifications, auto-record and the auto-pause on meeting end.
// On Linux every capture is a PipeWire node of media.class
// Stream/Input/Audio, and `pw-dump --monitor` reports each node and client as
// it appears, changes and disappears (an object with `"info": null`). The
// tracker below turns that stream into the same start/stop events, so
// main.js's handling is shared. pw-dump is already required for system audio
// (linux-loopback.js), so this adds no dependency.
//
// Identity: a Flatpak app is known by its app ID, which the PipeWire portal
// check stamps on its client (pipewire.access.portal.app_id, e.g.
// us.zoom.Zoom, org.mozilla.firefox); anything else by its executable name
// (application.process.binary, e.g. firefox, chrome, zoom). Those are what
// meeting-detect.js's allowlist matches. Several streams of one app are one
// app: start on the first, stop when the last one goes.
//
// Pure apart from what the caller feeds it; unit-tested with real pw-dump
// output.

const PW_DUMP_MONITOR_ARGS = ['--monitor', '--no-colors'];

// Splits a stream of concatenated top-level JSON arrays (pw-dump --monitor
// prints one per batch of changes) into parsed arrays, across chunk borders.
function createJsonArraySplitter(onArray, onError = () => {}) {
  let buf = '';
  let depth = 0;
  let inString = false;
  let escaped = false;
  let start = -1;
  let scanFrom = 0;
  return function feed(chunk) {
    buf += chunk;
    for (let i = scanFrom; i < buf.length; i++) {
      const c = buf[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') inString = false;
        continue;
      }
      if (c === '"') {
        // A quote outside any document is stray output; never let it start
        // a string that would swallow everything after it.
        if (depth > 0) inString = true;
        continue;
      }
      if (c === '[' || c === '{') {
        if (depth === 0) start = i;
        depth++;
      } else if (c === ']' || c === '}') {
        depth--;
        if (depth === 0 && start !== -1) {
          const text = buf.slice(start, i + 1);
          try {
            const value = JSON.parse(text);
            if (Array.isArray(value)) onArray(value);
          } catch (e) {
            onError(e);
          }
          buf = buf.slice(i + 1);
          i = -1;
          start = -1;
        } else if (depth < 0) {
          // Garbage before a document: drop it and resynchronise.
          depth = 0;
          buf = buf.slice(i + 1);
          i = -1;
        }
      }
    }
    if (depth === 0 && start === -1) buf = buf.trimStart();
    scanFrom = buf.length;
  };
}

const NODE = 'PipeWire:Interface:Node';
const CLIENT = 'PipeWire:Interface:Client';

// A stream stops running for a moment when its microphone changes, for longer
// with a Bluetooth headset. For hold(), a call is over only once its app has left
// the microphone alone for this long.
const RELEASE_MS = 3000;
// How long the apps last reported count as active while pw-dump is away.
const OUTAGE_LIMIT_MS = 60_000;

// The app a stream belongs to, from the properties of its node and its client.
function identifyApp(props, client) {
  const portalAppId = String(client['pipewire.access.portal.app_id'] || props['pipewire.access.portal.app_id'] || '');
  const binary = String(props['application.process.binary'] || client['application.process.binary'] || '');
  // Chromium names its capture streams "Google Chrome input" and the like.
  const name = String(props['application.name'] || client['application.name'] || binary || portalAppId)
    .replace(/ input$/i, '');
  const rawPid = Number(props['application.process.id'] ?? client['application.process.id']);
  const pid = !portalAppId && Number.isInteger(rawPid) && rawPid > 0 ? rawPid : null;
  return { appId: portalAppId || binary, binary, name, pid, portalAppId };
}

// An input stream that records what an output plays (stream.capture.sink) or
// only measures a level (stream.monitor, volume meters) is not a call.
function isMicrophoneStream(props) {
  return props['media.class'] === 'Stream/Input/Audio'
    && String(props['stream.capture.sink']) !== 'true'
    && String(props['stream.monitor']) !== 'true';
}

/**
 * Lives as long as detection is on, across pw-dump restarts: a new pw-dump
 * first lists everything that exists, and only what differs from before is
 * reported (see beginSnapshot and interrupted).
 *
 * @param {Object} o
 * @param {(evt: {event: 'start'|'stop', source: 'pipewire', app_id: string, app_name: string, ts: number, held?: true}) => void} o.onEvent
 *   `held` marks a start that still belongs to the call hold() was used in.
 *   No pid: one event stands for all processes of an app, and a sandboxed app
 *   reports a pid that means nothing outside its sandbox.
 * @param {(app: {appId: string, binary: string, pid: number|null, portalAppId: string}) => boolean} [o.isOwn]
 *   true for Steno's own streams (its microphone capture, its pw-record)
 * @param {() => number} [o.now] seconds, for the event's ts
 */
function createLinuxMicTracker({ onEvent, isOwn = () => false, now = () => Date.now() / 1000 }) {
  const clients = new Map(); // client id -> props
  const nodes = new Map(); // capture node id -> { props, state, app }
  const active = new Map(); // appId -> app
  // appId -> { held, timer }, from an app's start until RELEASE_MS after its stop
  const calls = new Map();
  let awaitingSnapshot = false;
  // hold() was used while nobody could tell which calls were on.
  let holdListed = false;
  let outageTimer = null;

  function appForNode(props) {
    // Its client may be listed later, and names a Flatpak app differently.
    if (props['client.id'] !== undefined && !clients.has(props['client.id'])) return undefined;
    const app = identifyApp(props, clients.get(props['client.id']) || {});
    return app.appId && !isOwn(app) ? app : null;
  }

  // An app is active while one of its streams runs. A stream it parks (corks)
  // goes idle, and stays idle rather than suspended while someone else, such
  // as Steno's own recording, keeps the microphone awake. A muted call keeps
  // running (apps mute in software), like macOS's "running input" signal.
  function report() {
    const running = new Map();
    for (const n of nodes.values()) {
      if (n.app && n.state === 'running' && !running.has(n.app.appId)) running.set(n.app.appId, n.app);
    }
    for (const appId of running.keys()) if (!calls.has(appId)) calls.set(appId, { held: holdListed, timer: null });
    for (const [appId, call] of calls) {
      if (running.has(appId)) {
        clearTimeout(call.timer);
        call.timer = null;
      } else {
        call.timer ??= setTimeout(() => calls.delete(appId), RELEASE_MS);
      }
    }
    for (const appId of [...active.keys()]) if (!running.has(appId)) stop(appId);
    for (const [appId, app] of running) {
      if (active.has(appId)) continue;
      active.set(appId, app);
      emit('start', app);
    }
  }

  function emit(event, app) {
    onEvent({
      event, source: 'pipewire', app_id: app.appId, app_name: app.name, ts: now(),
      ...(event === 'start' && calls.get(app.appId)?.held && { held: true }),
    });
  }

  function stop(appId) {
    const app = active.get(appId);
    active.delete(appId);
    emit('stop', app);
  }

  function apply(objects) {
    const snapshot = awaitingSnapshot;
    if (snapshot) {
      awaitingSnapshot = false;
      clearTimeout(outageTimer);
      outageTimer = null;
      clients.clear();
      nodes.clear();
    }
    const changedClients = new Set();
    for (const o of objects) {
      if (!o || typeof o.id !== 'number') continue;
      if (o.info === null) {
        nodes.delete(o.id);
        clients.delete(o.id);
      } else if (o.type === CLIENT && o.info?.props) {
        clients.set(o.id, o.info.props);
        changedClients.add(o.id);
      } else if (o.type === NODE && o.info) {
        const { props, state } = o.info;
        if (props && !isMicrophoneStream(props)) {
          nodes.delete(o.id);
          continue;
        }
        // An update without props is for a stream only if it is known as one.
        if (!props && !nodes.has(o.id)) continue;
        const n = nodes.get(o.id) || {};
        nodes.set(o.id, n);
        if (typeof state === 'string') n.state = state;
        if (props) {
          n.props = props;
          n.stale = true;
        }
      }
    }
    // Identified last: a client can be listed, or change, after its stream.
    for (const n of nodes.values()) {
      if (!n.stale && !changedClients.has(n.props['client.id'])) continue;
      const app = appForNode(n.props);
      if (app !== undefined) n.app = app;
      n.stale = false;
    }
    report();
    if (snapshot) holdListed = false;
  }

  return {
    // For the output of one pw-dump process. What it lists first replaces what
    // the process before it reported: an app that is still active is not
    // started again, and one that went away in between is stopped.
    beginSnapshot() {
      awaitingSnapshot = true;
      return createJsonArraySplitter(apply);
    },
    // pw-dump went away. The apps in `undecided` had a start that was not acted
    // on yet: they are reported again if they are still active afterwards.
    interrupted(undecided = []) {
      awaitingSnapshot = true;
      for (const appId of undecided) active.delete(appId);
      // Unseen, an app cannot be known to have left the microphone.
      for (const call of calls.values()) {
        clearTimeout(call.timer);
        call.timer = null;
      }
      // Counted from the first exit, not from each failed restart.
      outageTimer ??= setTimeout(() => {
        for (const appId of [...active.keys()]) stop(appId);
      }, OUTAGE_LIMIT_MS);
    },
    // The person stopped a recording. The calls that go on must not start
    // another one, whatever happens to their streams. Returns their app ids.
    // Before pw-dump has listed what exists, a call it lists then may be the one
    // that was recorded, so it is held too.
    hold() {
      holdListed ||= awaitingSnapshot;
      for (const call of calls.values()) call.held = true;
      return [...calls.keys()];
    },
    dispose() {
      clearTimeout(outageTimer);
      for (const call of calls.values()) clearTimeout(call.timer);
      calls.clear();
      active.clear();
    },
    apply,
    // Whether activeApps() is what is on now, not what was before an outage.
    isUpToDate: () => !awaitingSnapshot,
    activeApps: () => [...active.keys()],
  };
}

module.exports = {
  OUTAGE_LIMIT_MS,
  RELEASE_MS,
  PW_DUMP_MONITOR_ARGS,
  createJsonArraySplitter,
  createLinuxMicTracker,
  identifyApp,
  isMicrophoneStream,
};
