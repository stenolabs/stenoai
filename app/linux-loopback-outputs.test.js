'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const childProcess = require('node:child_process');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const ts = require('typescript');
const { LINGER_MS, createGraph, planOutputs, followCallOutputs } = require('./linux-loopback-outputs');

// How PipeWire behaves is checked for real by
// scripts/linux-loopback-other-output-check.js.

const PID = 500;
const CAPTURE = 10;
const SPEAKERS = 20;
const HEADSET = 30;
const CALL = 40;
const CALL_MIC = 41;
const PLAYER = 45;

const node = (id, mediaClass, props = {}, state = 'running') => (
  { id, type: 'PipeWire:Interface:Node', info: { state, props: { 'media.class': mediaClass, ...props } } });
const link = (id, from, to) => (
  { id, type: 'PipeWire:Interface:Link', info: { 'output-node-id': from, 'input-node-id': to } });
const gone = (id) => ({ id, info: null });
const by = (binary) => ({ 'application.process.binary': binary });

const BASE = [
  { id: 9, type: 'PipeWire:Interface:Client', info: { props: { 'application.process.id': PID } } },
  node(CAPTURE, 'Stream/Input/Audio', { 'client.id': 9, 'media.role': 'StenoSystemAudio' }),
  node(SPEAKERS, 'Audio/Sink', { 'node.name': 'speakers' }),
  node(HEADSET, 'Audio/Sink', { 'node.name': 'headset' }),
  link(900, SPEAKERS, CAPTURE),
];
const CALLER = [node(CALL, 'Stream/Output/Audio', by('meet')), node(CALL_MIC, 'Stream/Input/Audio', by('meet'))];

const plan = (objects, options) => {
  const graph = createGraph();
  graph.apply([...BASE, ...objects]);
  const result = planOutputs(graph, { pid: PID, callers: new Set(), ...options });
  return result && [...result.wanted];
};

test('the output a call plays on is recorded too', () => {
  assert.deepEqual(plan([...CALLER, link(901, CALL, HEADSET)]), ['headset']);
});

test('a call on the recorded output needs nothing more, also when it plays on both', () => {
  assert.deepEqual(plan([...CALLER, link(901, CALL, SPEAKERS)]), []);
  assert.deepEqual(plan([...CALLER, link(901, CALL, SPEAKERS), link(902, CALL, HEADSET)]), []);
});

test('an app that does not use the microphone is not a call', () => {
  const player = [node(PLAYER, 'Stream/Output/Audio', by('player')), link(901, PLAYER, HEADSET)];
  assert.deepEqual(plan(player), []);
  // Nor does a level meter, a parked stream or Steno itself make it one.
  assert.deepEqual(plan([...player, node(46, 'Stream/Input/Audio', { ...by('player'), 'stream.monitor': 'true' })]), []);
  assert.deepEqual(plan([...player, node(46, 'Stream/Input/Audio', by('player'), 'idle')]), []);
  assert.deepEqual(plan([...CALLER, link(901, CALL, HEADSET)], { isOwn: (app) => app.binary === 'meet' }), []);
});

test('an app that closes its microphone while muted stays a call', () => {
  const callers = new Set();
  plan(CALLER, { callers });
  assert.deepEqual(plan([CALLER[0], link(901, CALL, HEADSET)], { callers }), ['headset']);
});

test("another app's recording with the same pid is not taken for the main capture", () => {
  const graph = createGraph();
  // In a sandbox pids start over. This one records the headset.
  const other = node(5, 'Stream/Input/Audio', { 'client.id': 6, 'stream.capture.sink': 'true' });
  const client = { id: 6, type: 'PipeWire:Interface:Client', info: { props: { 'application.process.id': PID } } };
  graph.apply([other, client, link(899, HEADSET, 5), ...BASE, ...CALLER, link(901, CALL, HEADSET)]);
  assert.deepEqual([...planOutputs(graph, { pid: PID, callers: new Set() }).wanted], ['headset']);
});

test('an app is known by its client, which can be listed after its streams', () => {
  const callers = new Set();
  const streams = CALLER.map((n) => ({ ...n, info: { ...n.info, props: { ...n.info.props, 'client.id': 8 } } }));
  const client = {
    id: 8, type: 'PipeWire:Interface:Client', info: { props: { 'pipewire.access.portal.app_id': 'org.example.Meet' } },
  };
  assert.deepEqual(plan([...streams, link(901, CALL, HEADSET)], { callers }), []);
  assert.deepEqual(plan([...streams, link(901, CALL, HEADSET), client], { callers }), ['headset']);
  assert.deepEqual([...callers], ['org.example.Meet']);
});

test('a virtual device that passes on to the recorded output is not recorded again', () => {
  const group = { 'node.link-group': 'loopback-1' };
  const virtual = [
    ...CALLER,
    node(50, 'Audio/Sink', { 'node.name': 'virtual' }),
    node(60, 'Stream/Input/Audio', group),
    node(70, 'Stream/Output/Audio', group),
    link(901, CALL, 50),
    link(902, 50, 60),
  ];
  assert.deepEqual(plan([...virtual, link(903, 70, SPEAKERS)]), []);
  assert.deepEqual(plan([...virtual, link(903, 70, HEADSET)]), ['virtual']);
});

test('an echo canceller as the default output is not taken for a call', () => {
  const group = { ...by('pipewire'), 'node.link-group': 'echo-cancel-1' };
  // The default output plays on to the headset, with a microphone stream of its own.
  assert.deepEqual(plan([
    node(60, 'Stream/Input/Audio', group), node(70, 'Stream/Output/Audio', group), link(901, 70, HEADSET),
  ]), []);
});

test('nothing is decided until the capture is on an output', () => {
  const call = [...CALLER, link(901, CALL, HEADSET)];
  assert.equal(plan([...call, gone(900)]), null);
  // On the microphone it is not on an output either.
  assert.equal(plan([...call, gone(900), node(80, 'Audio/Source'), link(904, 80, CAPTURE)]), null);
  assert.equal(planOutputs(createGraph(), { pid: PID, callers: new Set() }), null);
});

function follow(t) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const fakeProcess = () => Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), killed: false, kill() { this.killed = true; },
  });
  const dumps = [];
  t.mock.method(childProcess, 'spawn', (bin) => {
    assert.equal(bin, 'pw-dump');
    dumps.push(fakeProcess());
    return dumps.at(-1);
  });
  const recordings = [];
  const sources = new Set();
  const follower = followCallOutputs({
    pid: PID,
    env: {},
    record(name) {
      recordings.push(Object.assign(fakeProcess(), { output: name }));
      return recordings.at(-1);
    },
    addSource() {
      const source = { push() {}, remove: () => sources.delete(source) };
      sources.add(source);
      return source;
    },
  });
  const report = (...objects) => dumps.at(-1).stdout.emit('data', JSON.stringify(objects));
  const active = () => recordings.filter((r) => !r.killed).map((r) => r.output);
  return { follower, report, dumps, recordings, active, sources };
}

test('a recording goes on for a while after the call, and ends at once when it would double', (t) => {
  const { report, active, sources, recordings } = follow(t);
  report(...BASE, ...CALLER, link(901, CALL, HEADSET));
  assert.deepEqual(active(), ['headset']);

  report(gone(901));
  t.mock.timers.tick(LINGER_MS - 1);
  report(link(902, CALL, HEADSET));
  t.mock.timers.tick(LINGER_MS);
  assert.equal(recordings.length, 1, 'the reopened stream is recorded without a gap');
  report(gone(902));
  t.mock.timers.tick(LINGER_MS);
  assert.deepEqual(active(), []);

  report(link(903, CALL, HEADSET));
  assert.deepEqual(active(), ['headset']);
  report(gone(900), link(904, HEADSET, CAPTURE)); // the headset became the default
  assert.deepEqual(active(), []);
  assert.equal(sources.size, 0);
});

test('a recording or pw-dump that dies is started again, and stop ends everything', (t) => {
  const { follower, report, active, recordings, dumps, sources } = follow(t);
  const call = [...BASE, ...CALLER, link(901, CALL, HEADSET)];
  report(...call);
  recordings[0].emit('exit', 1, null);
  assert.equal(recordings.length, 1, 'not at once, so a broken device is not hammered');
  t.mock.timers.tick(2000);
  assert.equal(recordings.length, 2);

  dumps[0].emit('exit', 1, null);
  t.mock.timers.tick(2000);
  report(...call);
  assert.equal(recordings.length, 2, 'the running recording is kept');

  follower.stop();
  assert.deepEqual(active(), []);
  assert.equal(sources.size, 0);
  assert.ok(dumps[1].killed);
  recordings[1].emit('exit', null, 'SIGTERM');
  t.mock.timers.tick(60_000);
  assert.equal(recordings.length, 2);
});

test('a meeting is announced by its app, not by the audio engine PipeWire reports', () => {
  const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
  const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const parts = file.statements.filter((s) => (ts.isFunctionDeclaration(s) && s.name.text === 'humanizeAppName')
    || (ts.isVariableStatement(s) && s.declarationList.declarations[0].name.getText(file) === 'APP_NAME_OVERRIDES'));
  const name = vm.runInNewContext(`${parts.map((s) => s.getText(file)).join('\n')}\nhumanizeAppName`);
  for (const [app_id, app_name, expected] of [
    ['com.discordapp.Discord', 'WEBRTC VoiceEngine', 'Discord'],
    ['slack', 'Chromium', 'Slack'],
    ['zoom', 'ZOOM VoiceEngine', 'Zoom'],
    ['opera', 'Opera', 'Opera'],
  ]) assert.equal(name({ app_id, app_name }), expected);
});
