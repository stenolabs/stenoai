'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createGraph } = require('./linux-loopback-outputs');
const { watchForSilentCall } = require('./linux-silent-call');
const { SILENT_MS } = require('./silent-call');

const graphOf = (...streams) => {
  const graph = createGraph();
  graph.apply(streams.map(([binary, direction], i) => ({
    id: i + 1,
    type: 'PipeWire:Interface:Node',
    info: { state: 'running', props: { 'media.class': `Stream/${direction}/Audio`, 'application.process.binary': binary } },
  })));
  return graph;
};
const NO_CALL = graphOf(['steno', 'Input'], ['firefox', 'Output']);
const CALL = graphOf(['steno', 'Input'], ['Discord', 'Input']);
const SECONDS = SILENT_MS / 1000;

function setUp() {
  const seen = { notices: 0, paused: false };
  const watcher = watchForSilentCall({
    isOwn: (app) => app.binary === 'steno',
    sampleRate: 1000,
    channels: 2,
    isPaused: () => seen.paused,
    onSilent: () => { seen.notices++; },
  });
  // A second at a time, with the last sample of each at `level`.
  const play = (seconds, level = 0) => {
    for (let i = 0; i < seconds; i++) {
      const chunk = Buffer.alloc(4000);
      chunk.writeInt16LE(level, chunk.length - 2);
      watcher.hear(chunk);
    }
  };
  return { watcher, seen, play };
}

test('a call that stays silent, by the length of what is captured', () => {
  const { watcher, seen, play } = setUp();
  watcher.update(NO_CALL);
  play(2 * SECONDS);
  watcher.update(CALL);
  play(SECONDS / 2, 3);
  play(SECONDS / 2 - 1, -3);
  assert.equal(seen.notices, 0);
  play(1);
  assert.equal(seen.notices, 1);
});

test('one short sound is enough', () => {
  const { watcher, seen, play } = setUp();
  watcher.update(CALL);
  play(1, -400);
  play(5 * SECONDS);
  assert.equal(seen.notices, 0);
});

test('not while paused, nor once the capture has ended', () => {
  const { watcher, seen, play } = setUp();
  watcher.update(CALL);
  seen.paused = true;
  play(2 * SECONDS);
  assert.equal(seen.notices, 0);
  seen.paused = false;
  watcher.stop();
  play(2 * SECONDS);
  assert.equal(seen.notices, 0);
});

test('only apps known for calls', () => {
  const { watcher, seen, play } = setUp();
  watcher.update(graphOf(['obs', 'Input'], ['obs', 'Output'], ['firefox', 'Input']));
  play(2 * SECONDS);
  assert.equal(seen.notices, 0);
  watcher.update(graphOf(['firefox', 'Input'], ['firefox', 'Output']));
  play(SECONDS);
  assert.equal(seen.notices, 1);
});
