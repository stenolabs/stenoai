const test = require('node:test');
const { mock } = test;
const assert = require('node:assert/strict');
const {
  createJsonArraySplitter, createLinuxMicTracker, OUTAGE_LIMIT_MS, PW_DUMP_MONITOR_ARGS, RELEASE_MS,
} = require('./linux-mic-monitor');

test.beforeEach(() => mock.timers.enable({ apis: ['setTimeout'] }));
test.afterEach(() => mock.timers.reset());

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
  t.beginSnapshot()(REAL);
  assert.deepEqual(events, []);
  assert.deepEqual(t.activeApps(), []);
});

test('real output: once linked (running) it starts, and its removal stops it', () => {
  const { t, events } = tracker();
  const feed = t.beginSnapshot();
  feed(REAL.slice(0, REAL.indexOf(']\n[') + 2));
  t.apply([{ id: 34, type: 'PipeWire:Interface:Node', info: { state: 'running', 'change-mask': ['state'] } }]);
  feed(REAL.slice(REAL.indexOf(']\n[') + 2));
  assert.deepEqual(events, [
    { event: 'start', source: 'pipewire', app_id: 'zoom', app_name: 'ZOOM VoiceEngine', ts: 1 },
    { event: 'stop', source: 'pipewire', app_id: 'zoom', app_name: 'ZOOM VoiceEngine', ts: 1 },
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
  // One of them parked: the app still has the other.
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

test('a stream the app parks goes idle and stops; resuming starts it again', () => {
  const { t, events } = tracker();
  t.apply([node(40, { 'application.process.binary': 'chrome', 'application.name': 'Google Chrome input', 'media.class': 'Stream/Input/Audio' })]);
  // Idle, not suspended, for as long as Steno's recording keeps the mic awake.
  t.apply([{ id: 40, type: 'PipeWire:Interface:Node', info: { state: 'idle' } }]);
  assert.deepEqual(t.activeApps(), []);
  t.apply([{ id: 40, type: 'PipeWire:Interface:Node', info: { state: 'suspended' } }]);
  t.apply([{ id: 40, type: 'PipeWire:Interface:Node', info: { state: 'running' } }]);
  assert.deepEqual(events.map((e) => [e.event, e.app_name]), [
    ['start', 'Google Chrome'], ['stop', 'Google Chrome'], ['start', 'Google Chrome'],
  ]);
});

test('a restarted pw-dump reports only what changed while it was gone', () => {
  const { t, events } = tracker();
  const dump = (...objects) => t.beginSnapshot()(JSON.stringify(objects));
  const stream = (id, binary) => node(id, { 'application.process.binary': binary, 'media.class': 'Stream/Input/Audio' });
  dump(stream(50, 'zoom'), stream(51, 'slack'));
  events.length = 0;
  // PipeWire may have restarted too, so the ids are new.
  t.interrupted();
  dump(stream(70, 'zoom'), stream(71, 'discord'));
  assert.deepEqual(events.map((e) => [e.event, e.app_id]), [['stop', 'slack'], ['start', 'discord']]);
  assert.deepEqual(t.activeApps(), ['zoom', 'discord']);
});

const zoomStream = { 'application.process.binary': 'zoom', 'media.class': 'Stream/Input/Audio' };
const state = (id, value) => ({ id, type: 'PipeWire:Interface:Node', info: { state: value } });

test('after a stop by hand, the call that goes on is held through gaps and outages', () => {
  const { t, events } = tracker();
  const starts = () => events.filter((e) => e.event === 'start').map((e) => Boolean(e.held));
  t.apply([node(90, zoomStream)]);
  t.hold();
  // The microphone changes.
  t.apply([state(90, 'suspended')]);
  mock.timers.tick(RELEASE_MS - 1);
  t.apply([state(90, 'running')]);
  mock.timers.tick(RELEASE_MS * 2);
  // pw-dump is away for longer than an app counts as active.
  t.apply([state(90, 'suspended')]);
  t.interrupted();
  mock.timers.tick(OUTAGE_LIMIT_MS * 2);
  t.beginSnapshot()(JSON.stringify([node(90, zoomStream)]));
  assert.deepEqual(starts(), [false, true, true]);
  // The call ends; the next one counts again.
  t.apply([gone(90)]);
  mock.timers.tick(RELEASE_MS);
  t.apply([node(94, zoomStream)]);
  assert.deepEqual(starts(), [false, true, true, false]);
});

test('a stop by hand during a gap in the stream holds the call too', () => {
  const { t, events } = tracker();
  t.apply([node(95, zoomStream)]);
  t.apply([state(95, 'suspended')]);
  assert.deepEqual(t.hold(), ['zoom']);
  t.apply([state(95, 'running')]);
  assert.deepEqual(events.map((e) => [e.event, Boolean(e.held)]), [['start', false], ['stop', false], ['start', true]]);
});

test('a stop by hand before pw-dump has listed anything holds the calls it then lists', () => {
  const { t, events } = tracker();
  const starts = () => events.filter((e) => e.event === 'start').map((e) => [e.app_id, Boolean(e.held)]);
  const first = t.beginSnapshot();
  assert.equal(t.isUpToDate(), false);
  assert.deepEqual(t.hold(), []);
  first(JSON.stringify([node(96, zoomStream)]));
  assert.equal(t.isUpToDate(), true);
  // A call that begins later is a new one.
  t.apply([node(97, { ...zoomStream, 'application.process.binary': 'teams' })]);
  assert.deepEqual(starts(), [['zoom', true], ['teams', false]]);
  // The same while pw-dump is away, also when it first fails to come back.
  t.interrupted();
  assert.equal(t.isUpToDate(), false);
  t.hold();
  t.beginSnapshot();
  t.interrupted();
  t.beginSnapshot()(JSON.stringify([node(98, { ...zoomStream, 'application.process.binary': 'webex' })]));
  assert.deepEqual(starts().at(-1), ['webex', true]);
});

test('an app whose start was undecided when pw-dump went away is reported again', () => {
  const { t, events } = tracker();
  t.apply([node(91, zoomStream)]);
  t.interrupted(['zoom']);
  assert.deepEqual(t.activeApps(), []);
  t.beginSnapshot()(JSON.stringify([node(91, zoomStream)]));
  assert.deepEqual(events.map((e) => e.event), ['start', 'start']);
});

test('if pw-dump does not come back, every active app is reported stopped', () => {
  const { t, events } = tracker();
  t.apply([node(92, zoomStream)]);
  t.interrupted();
  mock.timers.tick(OUTAGE_LIMIT_MS / 2);
  t.beginSnapshot(); // a new pw-dump that exits without listing anything
  t.interrupted();
  mock.timers.tick(OUTAGE_LIMIT_MS / 2);
  assert.deepEqual(events.map((e) => e.event), ['start', 'stop']);
});

test('nothing is reported after dispose', () => {
  const { t, events } = tracker();
  t.apply([node(93, zoomStream)]);
  t.interrupted();
  t.dispose();
  mock.timers.tick(OUTAGE_LIMIT_MS);
  assert.deepEqual(events.map((e) => e.event), ['start']);
});

test('a stream that arrives before its client is identified once the client is known', () => {
  const { t, events } = tracker();
  t.apply([node(80, { ...zoomStream, 'client.id': 8 })]);
  assert.deepEqual(events, []);
  t.apply([client(8, { 'application.name': 'Zoom', 'pipewire.access.portal.app_id': 'us.zoom.Zoom' })]);
  assert.deepEqual(events.map((e) => [e.event, e.app_id]), [['start', 'us.zoom.Zoom']]);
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

test('the pid of a sandboxed app is not compared with Steno\'s own', () => {
  const seen = [];
  const { t } = tracker({ isOwn: (app) => { seen.push([app.appId, app.pid]); return false; } });
  const zoom = { 'application.process.binary': 'zoom', 'application.process.id': 7, 'media.class': 'Stream/Input/Audio' };
  t.apply([client(1, { 'pipewire.access.portal.app_id': 'us.zoom.Zoom' }), node(2, { ...zoom, 'client.id': 1 }), node(3, zoom)]);
  assert.deepEqual(seen, [['us.zoom.Zoom', null], ['zoom', 7]]);
});

test('recording what an output plays, or metering a level, is not a call', () => {
  const { t, events } = tracker();
  t.apply([node(60, { 'application.process.binary': 'chrome', 'media.class': 'Stream/Input/Audio', 'stream.capture.sink': true })]);
  t.apply([node(61, { 'application.process.binary': 'chrome', 'media.class': 'Stream/Input/Audio', 'stream.monitor': true })]);
  assert.deepEqual(events, []);
});
