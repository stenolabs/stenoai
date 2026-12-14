const { test } = require('node:test');
const assert = require('node:assert');

const { createCalendarEventsSource, isCalendarEventInProgress } = require('./calendar-now');

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

test('events are fetched once within the TTL and again after it', async () => {
  const c = clock();
  let calls = 0;
  const source = createCalendarEventsSource({ fetchEvents: async () => { calls += 1; return [calls]; }, now: c.now });
  assert.deepStrictEqual(await source.getEvents(), [1]);
  c.advance(30_000);
  assert.deepStrictEqual(await source.getEvents(), [1]);
  c.advance(31_000);
  assert.deepStrictEqual(await source.getEvents(), [2]);
  assert.strictEqual(calls, 2);
});

test('concurrent lookups share one request', async () => {
  let calls = 0;
  let release;
  const source = createCalendarEventsSource({
    fetchEvents: () => { calls += 1; return new Promise((r) => { release = r; }); },
  });
  const both = Promise.all([source.getEvents(), source.getEvents()]);
  release(['e']);
  assert.deepStrictEqual(await both, [['e'], ['e']]);
  assert.strictEqual(calls, 1);
});

test('a failed lookup falls back to a recent list, but not to an old one', async () => {
  const c = clock();
  let fail = false;
  const source = createCalendarEventsSource({
    fetchEvents: async () => { if (fail) throw new Error('timeout'); return ['cached']; },
    now: c.now,
  });
  await source.getEvents();
  fail = true;
  c.advance(5 * 60_000);
  assert.deepStrictEqual(await source.getEvents(), ['cached']);
  c.advance(11 * 60_000);
  await assert.rejects(source.getEvents(), /timeout/);
});

test('no connected calendar is not cached as an empty list', async () => {
  let connected = false;
  const source = createCalendarEventsSource({ fetchEvents: async () => (connected ? ['e'] : null) });
  assert.strictEqual(await source.getEvents(), null);
  connected = true;
  source.clear();
  assert.deepStrictEqual(await source.getEvents(), ['e']);
});

test('only a started, unfinished event is in progress', () => {
  const event = { start: '2026-12-14T10:00:00Z', end: '2026-12-14T11:00:00Z' };
  const at = (iso) => new Date(iso).getTime();
  assert.strictEqual(isCalendarEventInProgress(event, at('2026-12-14T09:56:00Z')), false);
  assert.strictEqual(isCalendarEventInProgress(event, at('2026-12-14T10:00:00Z')), true);
  assert.strictEqual(isCalendarEventInProgress(event, at('2026-12-14T10:59:59Z')), true);
  assert.strictEqual(isCalendarEventInProgress(event, at('2026-12-14T11:00:00Z')), false);
  assert.strictEqual(isCalendarEventInProgress(null), false);
  assert.strictEqual(isCalendarEventInProgress({ start: 'x', end: 'y' }), false);
});
