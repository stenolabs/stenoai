const test = require('node:test');
const assert = require('node:assert/strict');
const { createJsonArraySplitter, createLinuxMicTracker, PW_DUMP_MONITOR_ARGS } = require('./linux-mic-monitor');

// Trimmed from real `pw-dump --monitor --no-colors` output (PipeWire 1.0.5):
// pw-record started with Zoom's identity, then stopped.
const REAL = `[
  {
    "id": 32,
    "type": "PipeWire:Interface:Client",
    "version": 3,
    "info": {
      "props": {
        "application.name": "pw-cat",
        "application.process.binary": "pw-cat",
        "application.process.id": 5125,
        "pipewire.sec.pid": 5125
      }
    }
  },
  {
    "id": 34,
    "type": "PipeWire:Interface:Node",
    "version": 3,
    "info": {
      "state": "suspended",
      "props": {
        "application.name": "ZOOM VoiceEngine",
        "application.process.binary": "zoom",
        "client.id": 32,
        "media.class": "Stream/Input/Audio",
        "node.name": "pw-record"
      }
    }
  }
]
[
  {
    "id": 34,
    "info": null
  }
]
[
  {
    "id": 32,
    "info": null
  }
]
`;

const tracker = (opts = {}) => {
  const events = [];
  const t = createLinuxMicTracker({ onEvent: (e) => events.push(e), now: () => 1, ...opts });
  return { t, events };
};

test('pw-dump is run in monitor mode without colours', () => {
  assert.deepEqual(PW_DUMP_MONITOR_ARGS, ['--monitor', '--no-colors']);
});

test('the splitter yields each top-level array, across any chunk boundary', () => {
  for (const size of [1, 7, 64, REAL.length]) {
    const arrays = [];
    const feed = createJsonArraySplitter((a) => arrays.push(a));
    for (let i = 0; i < REAL.length; i += size) feed(REAL.slice(i, i + size));
    assert.equal(arrays.length, 3, `chunk size ${size}`);
    assert.equal(arrays[0][1].info.props['node.name'], 'pw-record');
  }
});

test('brackets and quotes inside strings do not confuse the splitter', () => {
  const arrays = [];
  const feed = createJsonArraySplitter((a) => arrays.push(a));
  feed('[{"id":1,"info":{"props":{"media.name":"a ] \\"quoted [ name"}}}]\n[]');
  assert.equal(arrays.length, 2);
  assert.equal(arrays[0][0].info.props['media.name'], 'a ] "quoted [ name');
});

test('real output: a stream never linked to a microphone stays suspended and is not a call', () => {
  const { t, events } = tracker();
  t.feed(REAL);
  assert.deepEqual(events, []);
  assert.deepEqual(t.activeApps(), []);
});

test('real output: once linked (running) it starts, and its removal stops it', () => {
  const { t, events } = tracker();
  t.feed(REAL.slice(0, REAL.indexOf(']\n[') + 2));
  t.apply([{ id: 34, type: 'PipeWire:Interface:Node', info: { state: 'running', 'change-mask': ['state'] } }]);
  t.feed(REAL.slice(REAL.indexOf(']\n[') + 2));
  assert.deepEqual(events, [
    { event: 'start', app_id: 'zoom', app_name: 'ZOOM VoiceEngine', pid: 5125, ts: 1 },
    { event: 'stop', app_id: 'zoom', app_name: 'ZOOM VoiceEngine', pid: 5125, ts: 1 },
  ]);
});

const client = (id, props) => ({ id, type: 'PipeWire:Interface:Client', info: { props } });
const node = (id, props) => ({ id, type: 'PipeWire:Interface:Node', info: { state: 'running', props } });
const gone = (id) => ({ id, info: null });

test('a Flatpak app is known by its portal app ID, several streams are one app', () => {
  const { t, events } = tracker();
  t.apply([client(5, { 'application.name': 'Firefox', 'application.process.binary': 'firefox', 'pipewire.access.portal.app_id': 'org.mozilla.firefox' })]);
  t.apply([node(10, { 'client.id': 5, 'media.class': 'Stream/Input/Audio' })]);
  t.apply([node(11, { 'client.id': 5, 'media.class': 'Stream/Input/Audio' })]);
  // A props-less update (state change) changes nothing.
  t.apply([{ id: 10, type: 'PipeWire:Interface:Node', info: { state: 'idle' } }]);
  t.apply([gone(10)]);
  assert.deepEqual(events.map((e) => [e.event, e.app_id, e.app_name]), [['start', 'org.mozilla.firefox', 'Firefox']]);
  t.apply([gone(11)]);
  assert.deepEqual(events.map((e) => e.event), ['start', 'stop']);
});

test('playback, devices and Steno\'s own streams are ignored', () => {
  const { t, events } = tracker({ isOwn: (app) => app.binary === 'stenoai' || app.pid === 42 });
  t.apply([
    client(1, { 'application.process.binary': 'stenoai', 'application.process.id': 7 }),
    client(2, { 'application.process.binary': 'pw-record', 'application.process.id': 42 }),
    client(3, { 'application.process.binary': 'spotify' }),
    node(20, { 'client.id': 1, 'media.class': 'Stream/Input/Audio' }),
    node(21, { 'client.id': 2, 'media.class': 'Stream/Input/Audio' }),
    node(22, { 'client.id': 3, 'media.class': 'Stream/Output/Audio' }),
    node(23, { 'media.class': 'Audio/Source', 'node.name': 'alsa_input.usb' }),
    node(24, { 'media.class': 'Stream/Input/Audio' }), // no identity at all
  ]);
  assert.deepEqual(events, []);
});

test('a stream the app parks is suspended and stops; resuming starts it again', () => {
  const { t, events } = tracker();
  t.apply([node(40, { 'application.process.binary': 'chrome', 'application.name': 'Google Chrome input', 'media.class': 'Stream/Input/Audio' })]);
  t.apply([{ id: 40, type: 'PipeWire:Interface:Node', info: { state: 'idle' } }]);
  t.apply([{ id: 40, type: 'PipeWire:Interface:Node', info: { state: 'suspended' } }]);
  t.apply([{ id: 40, type: 'PipeWire:Interface:Node', info: { state: 'running' } }]);
  assert.deepEqual(events.map((e) => [e.event, e.app_name]), [
    ['start', 'Google Chrome'], ['stop', 'Google Chrome'], ['start', 'Google Chrome'],
  ]);
});

test('reset reports every active app stopped (pw-dump went away)', () => {
  const { t, events } = tracker();
  t.apply([node(50, { 'application.process.binary': 'zoom', 'media.class': 'Stream/Input/Audio' })]);
  t.reset();
  assert.deepEqual(events.map((e) => e.event), ['start', 'stop']);
  assert.deepEqual(t.activeApps(), []);
});

test('a stray quote outside any document does not swallow later output', () => {
  const arrays = [];
  const feed = createJsonArraySplitter((a) => arrays.push(a));
  feed('warning: "odd\n[{"id":1}]\n');
  assert.equal(arrays.length, 1);
});

test('a node that stops being a capture stream ends it', () => {
  const { t, events } = tracker();
  t.apply([node(30, { 'application.process.binary': 'chrome', 'application.name': 'Google Chrome', 'media.class': 'Stream/Input/Audio' })]);
  t.apply([node(30, { 'application.process.binary': 'chrome', 'media.class': 'Stream/Output/Audio' })]);
  assert.deepEqual(events.map((e) => [e.event, e.app_id]), [['start', 'chrome'], ['stop', 'chrome']]);
});

test('the pid of a sandboxed app is left out, and so is every pid from inside a sandbox', () => {
  const zoom = { 'application.process.binary': 'zoom', 'application.process.id': 7, 'media.class': 'Stream/Input/Audio' };
  const outside = tracker();
  outside.t.apply([client(1, { 'pipewire.access.portal.app_id': 'us.zoom.Zoom' }), node(2, { ...zoom, 'client.id': 1 }), node(3, zoom)]);
  assert.deepEqual(outside.events.map((e) => [e.app_id, e.pid]), [['us.zoom.Zoom', null], ['zoom', 7]]);
  const inside = tracker({ insideSandbox: true });
  inside.t.apply([node(3, zoom)]);
  assert.deepEqual(inside.events.map((e) => [e.app_id, e.pid]), [['zoom', null]]);
});

test('recording what an output plays is not using the microphone', () => {
  const { t, events } = tracker();
  t.apply([node(60, { 'application.process.binary': 'chrome', 'media.class': 'Stream/Input/Audio', 'stream.capture.sink': true })]);
  assert.deepEqual(events, []);
});
