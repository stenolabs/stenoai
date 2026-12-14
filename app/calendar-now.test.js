const { test } = require('node:test');
const assert = require('node:assert');

const { createCalendarEventsSource, isCalendarEventInProgress, nextCalendarEventStart } = require('./calendar-now');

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

test('the stale limit is measured when the lookup fails, not when it started', async () => {
  const c = clock();
  let mode = 'ok';
  let release;
  const source = createCalendarEventsSource({
    fetchEvents: () => (mode === 'ok'
      ? Promise.resolve(['cached'])
      : new Promise((_resolve, reject) => { release = () => reject(new Error('slow failure')); })),
    now: c.now,
  });
  await source.getEvents();
  mode = 'slow';
  c.advance(14 * 60_000);
  const pending = source.getEvents();
  c.advance(2 * 60_000); // the request fails after the 15-minute limit
  release();
  await assert.rejects(pending, /slow failure/);
});

test('after a failure the provider is not asked again until the TTL passes', async () => {
  const c = clock();
  let calls = 0;
  let mode = 'ok';
  const source = createCalendarEventsSource({
    fetchEvents: async () => { calls += 1; if (mode === 'fail') throw new Error('429'); return ['ok']; },
    now: c.now,
  });
  await source.getEvents(); // a good list first
  mode = 'fail';
  c.advance(61_000);
  assert.deepStrictEqual(await source.getEvents(), ['ok']); // live failure, stale list
  c.advance(10_000);
  assert.deepStrictEqual(await source.getEvents(), ['ok']);
  assert.strictEqual(calls, 2);
  c.advance(55_000);
  assert.deepStrictEqual(await source.getEvents(), ['ok']);
  assert.strictEqual(calls, 3);
});

test('without an older list a failure is retried after a short cooldown', async () => {
  const c = clock();
  let calls = 0;
  const source = createCalendarEventsSource({
    fetchEvents: async () => { calls += 1; throw new Error('429'); },
    now: c.now,
  });
  await assert.rejects(source.getEvents(), /429/);
  c.advance(5_000);
  await assert.rejects(source.getEvents(), /429/);
  assert.strictEqual(calls, 1);
  c.advance(5_000);
  await assert.rejects(source.getEvents(), /429/);
  assert.strictEqual(calls, 2);
});

test('nextCalendarEventStart finds the earliest start within the window', () => {
  const now = new Date('2026-12-14T10:00:00Z').getTime();
  const events = [
    { start: '2026-12-14T09:30:00Z' },
    { start: '2026-12-14T10:40:00Z' },
    { start: '2026-12-14T10:20:00Z' },
    { start: 'bad' },
    { start: '2026-12-14T10:05:00Z', is_all_day: true },
    { start: '2026-12-14T10:06:00Z', response_status: 'declined' },
    null,
  ];
  assert.strictEqual(nextCalendarEventStart(events, now), new Date('2026-12-14T10:20:00Z').getTime());
  assert.strictEqual(nextCalendarEventStart(events, now, 10 * 60_000), null);
  assert.strictEqual(nextCalendarEventStart(null, now), null);
});

test('clear() drops the list and a lookup that was already running', async () => {
  let release;
  let calls = 0;
  const source = createCalendarEventsSource({
    fetchEvents: () => { calls += 1; return calls === 1 ? new Promise((r) => { release = r; }) : Promise.resolve(['new account']); },
  });
  const pending = source.getEvents();
  source.clear(); // the user switched calendars
  release(['old account']);
  assert.strictEqual(await pending, null);
  assert.deepStrictEqual(await source.getEvents(), ['new account']);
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
