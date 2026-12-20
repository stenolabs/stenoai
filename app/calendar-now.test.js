const { test } = require('node:test');
const assert = require('node:assert');

const {
  createCalendarEventsSource,
  isCalendarEventInProgress,
  msUntilEventStart,
  strictCalendarFailure,
} = require('./calendar-now');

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

test('a fresh lookup refetches an older list and never falls back on it', async () => {
  const c = clock();
  let calls = 0;
  let mode = 'ok';
  const source = createCalendarEventsSource({
    fetchEvents: async () => {
      calls += 1;
      if (mode === 'fail') throw new Error('down');
      return [`list ${calls}`];
    },
    now: c.now,
  });
  assert.deepStrictEqual(await source.getEvents(), ['list 1']);
  c.advance(2_000);
  assert.deepStrictEqual(await source.getEvents({ fresh: true }), ['list 1']); // young enough
  c.advance(20_000);
  assert.deepStrictEqual(await source.getEvents({ fresh: true }), ['list 2']);
  assert.deepStrictEqual(await source.getEvents(), ['list 2']);
  mode = 'fail';
  c.advance(61_000);
  await assert.rejects(source.getEvents({ fresh: true }), /down/);
  assert.deepStrictEqual(await source.getEvents(), ['list 2']); // the plain lookup may fall back
  await assert.rejects(source.getEvents({ fresh: true }), /down/); // in the short cooldown
  assert.strictEqual(calls, 3);
  c.advance(11_000); // a fresh caller retries after the short cooldown, not the TTL
  await assert.rejects(source.getEvents({ fresh: true }), /down/);
  assert.strictEqual(calls, 4);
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
  let calls = 0;
  const source = createCalendarEventsSource({
    fetchEvents: async () => { calls += 1; return connected ? ['e'] : null; },
  });
  assert.strictEqual(await source.getEvents(), null);
  connected = true;
  // No clear() in between: the next lookup must ask again by itself.
  assert.deepStrictEqual(await source.getEvents(), ['e']);
  assert.strictEqual(calls, 2);
});

test('the wait until an event starts is known only for an event still ahead', () => {
  const event = { start: '2026-12-14T10:00:00Z', end: '2026-12-14T11:00:00Z' };
  const at = (iso) => new Date(iso).getTime();
  assert.strictEqual(msUntilEventStart(event, at('2026-12-14T09:58:00Z')), 120_000);
  assert.strictEqual(msUntilEventStart(event, at('2026-12-14T10:00:00Z')), null);
  assert.strictEqual(msUntilEventStart(event, at('2026-12-14T10:30:00Z')), null);
  assert.strictEqual(msUntilEventStart(null), null);
  assert.strictEqual(msUntilEventStart({ start: 'x' }), null);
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

test('a strict lookup survives a failing shared calendar, not a failing primary or all', () => {
  const forbidden = new Error('403');
  const down = new Error('down');
  assert.strictEqual(strictCalendarFailure([], 3), null);
  assert.strictEqual(strictCalendarFailure([{ error: forbidden, primary: false }], 3), null);
  assert.strictEqual(strictCalendarFailure([{ error: down, primary: true }], 3), down);
  assert.strictEqual(
    strictCalendarFailure([{ error: forbidden, primary: false }, { error: down, primary: false }], 2),
    forbidden
  );
  const aborted = new AbortController();
  aborted.abort();
  assert.match(strictCalendarFailure([], 3, aborted.signal).message, /aborted/);
});
