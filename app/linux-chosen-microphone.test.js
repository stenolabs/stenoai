'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createGraph } = require('./linux-loopback-outputs');
const { keepChosenMicrophone } = require('./linux-chosen-microphone');

// That the recording then stays on it is checked for real by
// scripts/linux-call-microphone-check.js.

const CLIENT = { id: 5, type: 'PipeWire:Interface:Client', info: { props: {} } };
const stream = (id, props = {}) => ({
  id,
  type: 'PipeWire:Interface:Node',
  info: {
    state: 'running',
    props: {
      'media.class': 'Stream/Input/Audio', 'application.process.binary': 'steno', 'client.id': 5,
      'target.object': 'usb-mic', ...props,
    },
  },
});

function keeper(error = null) {
  const graph = createGraph();
  const calls = [];
  const logged = [];
  const { update, setHeld } = keepChosenMicrophone({
    isOwn: (app) => app.binary === 'steno',
    onLog: (text) => logged.push(text),
    execFile: (file, args, _options, done) => { calls.push([file, ...args]); done(error); },
  });
  return { calls, logged, setHeld, apply: (...list) => { graph.apply(list); update(graph); } };
}

test('a chosen microphone is set again by name, once per stream', () => {
  const { calls, apply } = keeper();
  apply(CLIENT, stream(10));
  apply(stream(10));
  apply(stream(11, { 'target.object': 'webcam' }));
  assert.deepEqual(calls, [
    ['pw-metadata', '--', '10', 'target.object', 'usb-mic', 'Spa:String'],
    ['pw-metadata', '--', '11', 'target.object', 'webcam', 'Spa:String'],
  ]);
});

test('a later stream with the number of an old one is handled again', () => {
  const { calls, apply } = keeper();
  apply(CLIENT, stream(10, { 'object.serial': 100 }));
  apply({ id: 10, info: null }, stream(10, { 'object.serial': 101 }));
  assert.equal(calls.length, 2);
});

test('the microphone of a call is let go when the call is over', () => {
  const { calls, apply, setHeld } = keeper();
  apply(CLIENT, stream(10));
  setHeld(true);
  assert.equal(calls.length, 1);
  setHeld(false);
  assert.deepEqual(calls.at(-1), ['pw-metadata', '--', '10', 'target.object', '-1', 'Spa:Id']);
  // The level meter opens one after a pause.
  apply(stream(11));
  assert.deepEqual(calls.at(-1), ['pw-metadata', '--', '11', 'target.object', '-1', 'Spa:Id']);
  apply({ id: 11, info: null });
  // The next call uses the same one.
  setHeld(true);
  assert.deepEqual(calls.at(-1), ['pw-metadata', '--', '10', 'target.object', 'usb-mic', 'Spa:String']);
  apply({ id: 10, info: null });
  setHeld(false);
  assert.equal(calls.length, 4);
});

/** pw-metadata that answers only when told to. */
function slowKeeper() {
  const graph = createGraph();
  const started = [];
  const chosen = keepChosenMicrophone({
    isOwn: () => true,
    execFile: (_file, args, _options, done) => started.push({ id: args[1], target: args[3], done }),
  });
  return { chosen, started, apply: (...list) => { graph.apply(list); chosen.update(graph); } };
}

test('the latest wish wins', () => {
  const { chosen, started, apply } = slowKeeper();
  apply(CLIENT, stream(10));
  chosen.setHeld(false);
  started[0].done(null);
  chosen.setHeld(true);
  assert.equal(started.length, 2);
  started[1].done(null);
  started[2].done(null);
  assert.deepEqual(started.map((s) => s.target), ['usb-mic', '-1', 'usb-mic']);
});

test('nothing is set for a stream that is gone, or after the recording', () => {
  const { chosen, started, apply } = slowKeeper();
  apply(CLIENT, stream(10), stream(11), stream(12));
  apply({ id: 11, info: null });
  started[0].done(null);
  assert.deepEqual(started.map((s) => s.id), ['10', '12']);
  chosen.setHeld(false);
  chosen.stop();
  started[1].done(null);
  assert.equal(started.length, 2);
});

test('only streams of Steno that asked for a microphone', () => {
  const { calls, apply } = keeper();
  apply(
    CLIENT,
    stream(10, { 'target.object': undefined }),
    stream(11, { 'application.process.binary': 'Discord' }),
    stream(12, { 'stream.capture.sink': 'true' }),
  );
  assert.deepEqual(calls, []);
});

test('a stream waits for its client', () => {
  const { calls, apply } = keeper();
  apply(stream(10));
  assert.equal(calls.length, 0);
  apply(CLIENT);
  assert.equal(calls.length, 1);
});

test('a system without pw-metadata records on', () => {
  const { logged, apply } = keeper(new Error('spawn pw-metadata ENOENT'));
  apply(CLIENT, stream(10));
  assert.equal(logged.length, 1);
});
