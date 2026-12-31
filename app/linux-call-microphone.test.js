'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createGraph } = require('./linux-loopback-outputs');
const { SETTLE_MS, END_MS, findCallMicrophone, watchCallMicrophone } = require('./linux-call-microphone');

// How PipeWire behaves is checked for real by
// scripts/linux-call-microphone-check.js.

const WEBCAM = 1;
const HEADSET = 2;
const node = (id, mediaClass, props = {}, state = 'running') => (
  { id, type: 'PipeWire:Interface:Node', info: { state, props: { 'media.class': mediaClass, ...props } } });
const link = (id, from, to) => (
  { id, type: 'PipeWire:Interface:Link', info: { 'output-node-id': from, 'input-node-id': to } });
const by = (binary) => ({ 'application.process.binary': binary });
const recorder = (id, binary, microphone, state) => [
  node(id, 'Stream/Input/Audio', by(binary), state), link(id + 100, microphone, id)];
const player = (id, binary, state) => node(id, 'Stream/Output/Audio', by(binary), state);
const isOwn = (app) => app.binary === 'steno';

const DEVICES = [
  node(WEBCAM, 'Audio/Source', { 'node.description': 'Webcam' }),
  node(HEADSET, 'Audio/Source', { 'node.description': 'Headset' }),
];
const graphOf = (...objects) => {
  const graph = createGraph();
  graph.apply([...DEVICES, ...objects.flat()]);
  return graph;
};
const find = (...objects) => findCallMicrophone(graphOf(...objects), isOwn);

test('the microphone a meeting app records with', () => {
  assert.equal(find(recorder(10, 'Discord', HEADSET)), 'Headset');
  assert.equal(find(recorder(10, 'steno', WEBCAM), recorder(11, 'Discord', HEADSET)), 'Headset');
});

test('no call, no microphone', () => {
  assert.equal(find(), null);
  assert.equal(find(recorder(10, 'steno', WEBCAM), player(20, 'steno')), null);
  assert.equal(find(recorder(10, 'Discord', HEADSET, 'idle')), null);
});

test('a browser or an app Steno does not know counts while it also plays something', () => {
  assert.equal(find(recorder(10, 'recorder', HEADSET)), null);
  assert.equal(find(recorder(10, 'obs', HEADSET), player(20, 'obs', 'idle')), null);
  assert.equal(find(recorder(10, 'firefox', WEBCAM), recorder(11, 'mumble', HEADSET), player(20, 'mumble')), 'Headset');
  assert.equal(find(recorder(10, 'firefox', HEADSET), player(20, 'firefox')), 'Headset');
  assert.equal(find(recorder(10, 'mumble', HEADSET), player(20, 'mumble')), 'Headset');
  assert.equal(find(recorder(10, 'firefox', HEADSET), player(20, 'firefox'), recorder(11, 'zoom', 99)), 'Headset');
  // A meeting app goes first.
  assert.equal(find(recorder(10, 'obs', WEBCAM), player(20, 'obs'), recorder(11, 'zoom', HEADSET)), 'Headset');
});

test('a stream of an app that is not known does not count', () => {
  const nameless = (id, mediaClass, props) => node(id, mediaClass, props);
  const recording = [nameless(10, 'Stream/Input/Audio'), link(110, HEADSET, 10)];
  assert.equal(find(recording, nameless(20, 'Stream/Output/Audio')), null);
  assert.equal(find(recording, nameless(20, 'Stream/Output/Audio', { 'node.link-group': 'filter' })), null);
  const pending = { ...by('Discord'), 'client.id': 99 };
  assert.equal(find(nameless(10, 'Stream/Input/Audio', pending), link(110, HEADSET, 10)), null);
});

test('AirPods go by the label Chromium gives them', () => {
  const airPods = (id, name) => node(id, 'Audio/Source', { 'node.description': name });
  assert.equal(find(airPods(3, 'Alex’s AirPods Pro'), recorder(10, 'Discord', 3)), 'AirPods');
  assert.equal(find(airPods(3, 'Alex’s AirPods Pro'), airPods(4, 'AirPods Max'), recorder(10, 'Discord', 3)), null);
});

test('no guessing between calls on different microphones or devices of one name', () => {
  assert.equal(find(recorder(10, 'Discord', HEADSET), link(120, WEBCAM, 10)), null);
  assert.equal(find(recorder(10, 'Discord', HEADSET), recorder(11, 'zoom', WEBCAM)), null);
  assert.equal(find(recorder(10, 'Discord', HEADSET), node(3, 'Audio/Source', { 'node.description': 'Headset' })), null);
  // The inner node of a Bluetooth microphone is not offered to apps.
  assert.equal(find(recorder(10, 'Discord', HEADSET), node(3, 'Audio/Source/Internal', { 'node.description': 'Headset' })), 'Headset');
});

test('what an output plays, a level meter and a virtual device are no microphone in use', () => {
  const speakers = node(4, 'Audio/Sink', { 'node.description': 'Speakers' });
  assert.equal(find(speakers, recorder(10, 'Discord', 4)), null);
  assert.equal(find(node(10, 'Stream/Input/Audio', { ...by('Discord'), 'stream.monitor': 'true' }), link(110, HEADSET, 10)), null);
  assert.equal(find(node(10, 'Stream/Input/Audio', { ...by('zoom'), 'node.link-group': 'echo' }), link(110, HEADSET, 10)), null);
});

test('a call that ended just as the recording started is reported as over', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reported = [];
  const watcher = watchCallMicrophone({ isOwn, onChange: (label) => reported.push(label) });
  watcher.update(graphOf(recorder(10, 'steno', WEBCAM)));
  t.mock.timers.tick(END_MS - 1);
  assert.deepEqual(reported, []);
  t.mock.timers.tick(1);
  assert.deepEqual(reported, [null]);
  watcher.stop();
});

test('during a recording a change is reported once, after it has settled', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reported = [];
  const watcher = watchCallMicrophone({ isOwn, onChange: (label) => reported.push(label) });
  const own = recorder(10, 'steno', WEBCAM);
  watcher.update(graphOf(own));
  // On the default microphone first, as streams that are about to be moved are.
  watcher.update(graphOf(own, recorder(11, 'Discord', WEBCAM)));
  t.mock.timers.tick(SETTLE_MS - 1);
  watcher.update(graphOf(own, recorder(11, 'Discord', HEADSET)));
  t.mock.timers.tick(SETTLE_MS - 1);
  watcher.update(graphOf(own, recorder(11, 'Discord', HEADSET), player(20, 'player')));
  assert.deepEqual(reported, []);
  t.mock.timers.tick(1);
  // The app closes its microphone while muted and opens the same one again.
  watcher.update(graphOf(own));
  watcher.update(graphOf(own, recorder(11, 'Discord', HEADSET)));
  t.mock.timers.tick(SETTLE_MS);
  assert.deepEqual(reported, ['Headset']);
  watcher.update(graphOf(own));
  t.mock.timers.tick(END_MS);
  assert.deepEqual(reported, ['Headset', null]);
  watcher.update(graphOf(own, recorder(11, 'Discord', HEADSET)));
  watcher.stop();
  t.mock.timers.tick(SETTLE_MS);
  assert.deepEqual(reported, ['Headset', null]);
});
