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
 * `update` takes the graph whenever it changed.
 *
 * @param {(app: object) => boolean} o.isOwn true for Steno's own streams
 * @param {(text: string) => void} [o.onLog]
 */
function keepChosenMicrophone({ isOwn, onLog = () => {}, execFile = childProcess.execFile }) {
  const kept = new Set(); // stream ids
  return {
    update(graph) {
      for (const id of kept) if (!graph.get(id)) kept.delete(id);
      for (const stream of graph.all('node')) {
        const props = propsOf(stream);
        // Without a target it is to follow the default.
        const microphone = props['target.object'];
        if (!microphone || kept.has(stream.id) || !isMicrophoneStream(props)) continue;
        const client = graph.get(props['client.id']);
        // Listed later, and may be needed to know whose stream it is.
        if (props['client.id'] !== undefined && !client) continue;
        if (!isOwn(identifyApp(props, propsOf(client)))) continue;
        kept.add(stream.id);
        const args = ['--', String(stream.id), 'target.object', String(microphone), 'Spa:String'];
        execFile('pw-metadata', args, { env: withoutBackendCredentials(process.env), timeout: 5000 }, (error) => {
          if (error) onLog(`could not keep the chosen microphone: ${error.message}`);
        });
      }
    },
  };
}

module.exports = { keepChosenMicrophone };
