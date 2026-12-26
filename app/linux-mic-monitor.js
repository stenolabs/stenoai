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

/**
 * @param {Object} o
 * @param {(evt: {event: 'start'|'stop', app_id: string, app_name: string, pid: number|null, ts: number}) => void} o.onEvent
 * @param {(app: {appId: string, binary: string, pid: number|null, portalAppId: string}) => boolean} [o.isOwn]
 *   true for Steno's own streams (its microphone capture, its pw-record)
 * @param {boolean} [o.insideSandbox] true when Steno itself runs in a Flatpak
 *   and so cannot see any other app's process
 * @param {() => number} [o.now] seconds, for the event's ts
 */
function createLinuxMicTracker({ onEvent, isOwn = () => false, insideSandbox = false, now = () => Date.now() / 1000 }) {
  const clients = new Map(); // client id -> props
  const streams = new Map(); // node id -> app
  const active = new Map(); // appId -> { count, app }

  function appForNode(props) {
    const client = clients.get(props['client.id']) || {};
    const portalAppId = String(client['pipewire.access.portal.app_id'] || props['pipewire.access.portal.app_id'] || '');
    const binary = String(props['application.process.binary'] || client['application.process.binary'] || '');
    // Chromium names its capture streams "Google Chrome input" and the like.
    const name = String(props['application.name'] || client['application.name'] || binary || portalAppId)
      .replace(/ input$/i, '');
    const rawPid = props['application.process.id'] ?? client['application.process.id'];
    // A sandboxed app reports its pid inside the sandbox. Out here that number
    // belongs to no process or to another one, and mic-activity.js would take
    // the app for dead, so leave it out.
    const pid = !portalAppId && Number.isInteger(Number(rawPid)) && Number(rawPid) > 0 && !insideSandbox
      ? Number(rawPid) : null;
    const appId = portalAppId || binary;
    return { appId, binary, name, pid, portalAppId };
  }

  function emit(event, app) {
    onEvent({ event, app_id: app.appId, app_name: app.name, pid: app.pid, ts: now() });
  }

  function addStream(id, app) {
    streams.set(id, app);
    const entry = active.get(app.appId);
    if (entry) {
      entry.count++;
      return;
    }
    active.set(app.appId, { count: 1, app });
    emit('start', app);
  }

  function removeStream(id) {
    const app = streams.get(id);
    if (!app) return;
    streams.delete(id);
    const entry = active.get(app.appId);
    if (!entry) return;
    entry.count--;
    if (entry.count <= 0) {
      active.delete(app.appId);
      emit('stop', entry.app);
    }
  }

  // A node counts while PipeWire is not suspending it: a stream starts
  // suspended until the session manager links it to a microphone, and one
  // the app parks (corks) is suspended again after a few idle seconds. A
  // muted call keeps running (apps mute in software), like macOS's
  // "running input" signal.
  const nodes = new Map(); // node id -> { app, state }
  const INACTIVE_STATES = new Set(['suspended', 'error', 'creating']);

  function sync(id) {
    const n = nodes.get(id);
    const shouldCount = Boolean(n && n.app && !INACTIVE_STATES.has(n.state));
    if (shouldCount && !streams.has(id)) addStream(id, n.app);
    else if (!shouldCount && streams.has(id)) removeStream(id);
  }

  function apply(objects) {
    // Clients first: a batch can carry a client and its new node together.
    for (const o of objects) {
      if (!o || typeof o.id !== 'number') continue;
      if (o.info === null) continue;
      if (o.type === CLIENT && o.info?.props) clients.set(o.id, o.info.props);
    }
    for (const o of objects) {
      if (!o || typeof o.id !== 'number') continue;
      if (o.info === null) {
        removeStream(o.id);
        nodes.delete(o.id);
        clients.delete(o.id);
        continue;
      }
      if (o.type !== NODE || !o.info) continue;
      let n = nodes.get(o.id);
      const props = o.info.props;
      if (props) {
        // stream.capture.sink records what an output plays, not a microphone.
        if (props['media.class'] !== 'Stream/Input/Audio' || String(props['stream.capture.sink']) === 'true') {
          nodes.delete(o.id);
          removeStream(o.id);
          continue;
        }
        if (!n) {
          const app = appForNode(props);
          n = { app: app.appId && !isOwn(app) ? app : null, state: undefined };
          nodes.set(o.id, n);
        }
      }
      if (!n) continue; // an update for a node that is not a capture stream
      if (typeof o.info.state === 'string') n.state = o.info.state;
      sync(o.id);
    }
  }

  // pw-dump exited: whatever it reported is no longer watched. Report every
  // active app stopped, so an auto-started recording is not left waiting for
  // a stop that never comes; a new pw-dump reports what is still running.
  function reset() {
    for (const id of [...streams.keys()]) removeStream(id);
    nodes.clear();
    clients.clear();
  }

  return {
    feed: createJsonArraySplitter(apply),
    apply,
    reset,
    activeApps: () => [...active.keys()],
  };
}

module.exports = {
  PW_DUMP_MONITOR_ARGS,
  createJsonArraySplitter,
  createLinuxMicTracker,
};
