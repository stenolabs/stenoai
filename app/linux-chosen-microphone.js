'use strict';

// Keeps a recording on the microphone that was chosen for it.
//
// WirePlumber lets a stream follow the default microphone once the one it asked
// for is the default (linking.follow-default-target, on by default). A headset
// plugged in during a recording then took over from a microphone picked in
// Settings. A target in PipeWire's metadata counts as the user's choice and
// stays: the same microphone is set there again, by name, so that the stream
// also comes back to it after it was unplugged. WirePlumber remembers only
// targets set by number, so the next recording is free to use another one.

const childProcess = require('child_process');
const { withoutBackendCredentials } = require('./backend-cli');
const { identifyApp, isMicrophoneStream } = require('./linux-mic-monitor');
const { propsOf } = require('./linux-loopback-outputs');

/**
 * `update` takes the graph whenever it changed. `setHeld(false)` lets the streams
 * follow the default microphone, `setHeld(true)` takes that back.
 *
 * @param {(app: object) => boolean} o.isOwn true for Steno's own streams
 * @param {(text: string) => void} [o.onLog]
 */
function keepChosenMicrophone({ isOwn, onLog = () => {}, execFile = childProcess.execFile }) {
  const streams = new Map(); // serial -> { id, microphone }
  let held = true;

  // One after the other, so that the latest wish wins.
  const queue = [];
  function runNext() {
    const options = { env: withoutBackendCredentials(process.env), timeout: 5000, killSignal: 'SIGKILL' };
    execFile('pw-metadata', queue[0], options, (error) => {
      if (error) onLog(`could not set the microphone to record with: ${error.message}`);
      queue.shift();
      if (queue.length > 0) runNext();
    });
  }
  function apply({ id, microphone }) {
    // -1 is the default one. Without an entry, the stream's own target counts.
    queue.push(['--', String(id), 'target.object', ...(held ? [microphone, 'Spa:String'] : ['-1', 'Spa:Id'])]);
    if (queue.length === 1) runNext();
  }

  return {
    update(graph) {
      const found = new Map();
      for (const stream of graph.all('node')) {
        const props = propsOf(stream);
        // Without a target it is to follow the default.
        if (!props['target.object'] || !isMicrophoneStream(props)) continue;
        const client = graph.get(props['client.id']);
        // Listed later, and may be needed to know whose stream it is.
        if (props['client.id'] !== undefined && !client) continue;
        if (!isOwn(identifyApp(props, propsOf(client)))) continue;
        // PipeWire gives the id of a stream that is gone to the next one.
        found.set(props['object.serial'] ?? stream.id, { id: stream.id, microphone: String(props['target.object']) });
      }
      for (const serial of streams.keys()) if (!found.has(serial)) streams.delete(serial);
      for (const [serial, stream] of found) {
        if (streams.has(serial)) continue;
        streams.set(serial, stream);
        apply(stream);
      }
    },
    setHeld(value) {
      if (value === held) return;
      held = value;
      for (const stream of streams.values()) apply(stream);
    },
  };
}

module.exports = { keepChosenMicrophone };
