'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createMainHttp, declineClientCertificate } = require('./main-http');

function fakeFetch(responses) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    calls.push({ url, init });
    const next = responses.shift();
    if (next instanceof Error) throw next;
    return { text: async () => (typeof next === 'string' ? next : JSON.stringify(next)) };
  };
  return { fetch, calls };
}

function http(fetch, extra = {}) {
  return createMainHttp({
    fetch,
    googleClientId: 'gid',
    googleClientSecret: 'gsecret',
    outlookClientId: 'oid',
    outlookTokenUrl: 'https://login.example/token',
    warn: () => {},
    ...extra,
  });
}

test('every request omits cookies so net.fetch sends no session state', async () => {
  const { fetch, calls } = fakeFetch([{ items: [] }, { access_token: 'a', expires_in: 60 }]);
  const h = http(fetch);
  await h.fetchGoogleCalendarList('tok');
  await h.exchangeGoogleCode('code', 'verifier', 5000);
  assert.ok(calls.every((c) => c.init.credentials === 'omit'));
});

test('Google code exchange posts the PKCE form and stamps the expiry', async () => {
  const { fetch, calls } = fakeFetch([{ access_token: 'a', expires_in: 60 }]);
  const before = Date.now();
  const tokens = await http(fetch).exchangeGoogleCode('code', 'verifier', 5000);
  assert.equal(calls[0].url, 'https://oauth2.googleapis.com/token');
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers['Content-Type'], 'application/x-www-form-urlencoded');
  const body = new URLSearchParams(calls[0].init.body);
  assert.equal(body.get('redirect_uri'), 'http://127.0.0.1:5000/callback');
  assert.equal(body.get('code_verifier'), 'verifier');
  assert.equal(body.get('client_secret'), 'gsecret');
  assert.ok(tokens.expires_at >= before + 60_000);
});

test('token errors keep the messages callers already show', async () => {
  const { fetch } = fakeFetch([
    { error: 'invalid_grant', error_description: 'Token has been revoked' },
    'not json',
    { error: 'invalid_grant' },
  ]);
  const h = http(fetch);
  await assert.rejects(h.refreshGoogleToken('r'), { message: 'Refresh failed: Token has been revoked' });
  await assert.rejects(h.refreshGoogleToken('r'), { message: 'Failed to parse refresh response' });
  await assert.rejects(h.exchangeOutlookCode('c', 'v', 7000), { message: 'Token exchange failed: invalid_grant' });
});

test('token errors carry the OAuth error code next to the description', async () => {
  const { fetch } = fakeFetch([
    { error: 'invalid_grant', error_description: 'AADSTS70000: The provided grant is expired.' },
    { error: 'temporarily_unavailable' },
  ]);
  const h = http(fetch);
  await assert.rejects(h.refreshOutlookToken('r'), { oauthError: 'invalid_grant' });
  await assert.rejects(h.refreshGoogleToken('r'), { oauthError: 'temporarily_unavailable' });
});

test('Outlook refresh asks for no scope and uses the configured token URL', async () => {
  const { fetch, calls } = fakeFetch([{ access_token: 'a' }]);
  await http(fetch).refreshOutlookToken('r');
  assert.equal(calls[0].url, 'https://login.example/token');
  assert.equal(new URLSearchParams(calls[0].init.body).has('scope'), false);
});

test('calendar lists reject on an API error, network errors propagate', async () => {
  const { fetch } = fakeFetch([{ error: { message: 'Forbidden' } }, new Error('ECONNRESET')]);
  const h = http(fetch);
  await assert.rejects(h.fetchOutlookCalendarList('t'), { message: 'Outlook API error: Forbidden' });
  await assert.rejects(h.fetchGoogleCalendarList('t'), { message: 'ECONNRESET' });
});

test('events are best effort: failures yield an empty list', async () => {
  const { fetch, calls } = fakeFetch([new Error('offline'), 'garbage', { error: 'x' }, { value: [{ id: 1 }] }]);
  const h = http(fetch, { normalizeOutlookEvent: (e) => ({ ...e, normalized: true }) });
  const params = new URLSearchParams({ maxResults: '5' });
  const signal = new AbortController().signal;
  assert.deepEqual(await h.fetchGoogleEventsForCalendar('t', 'a/b', params, signal), []);
  assert.deepEqual(await h.fetchGoogleEventsForCalendar('t', 'a/b', params, signal), []);
  assert.deepEqual(await h.fetchOutlookEventsForCalendar('t', 'c', params, signal), []);
  assert.deepEqual(await h.fetchOutlookEventsForCalendar('t', 'c', params, signal), [{ id: 1, normalized: true }]);
  assert.equal(calls[0].url, 'https://www.googleapis.com/calendar/v3/calendars/a%2Fb/events?maxResults=5');
  assert.equal(calls[0].init.signal, signal);
  assert.equal(calls[3].init.headers.Prefer, 'outlook.timezone="UTC"');
});

test('strict events reject on a failed request instead of reading as empty', async () => {
  const { fetch } = fakeFetch([
    new Error('offline'), 'garbage', { error: { message: 'Forbidden' } }, { items: [{ id: 1 }] },
    new Error('offline'), { error: 'x' }, { value: [{ id: 2 }] },
  ]);
  const h = http(fetch, { warn: () => {} });
  const params = new URLSearchParams();
  const strict = { strict: true };
  await assert.rejects(h.fetchGoogleEventsForCalendar('t', 'a', params, undefined, strict), { message: 'offline' });
  await assert.rejects(h.fetchGoogleEventsForCalendar('t', 'a', params, undefined, strict), SyntaxError);
  await assert.rejects(h.fetchGoogleEventsForCalendar('t', 'a', params, undefined, strict),
    { message: 'Calendar API error: Forbidden' });
  assert.deepEqual(await h.fetchGoogleEventsForCalendar('t', 'a', params, undefined, strict), [{ id: 1 }]);
  await assert.rejects(h.fetchOutlookEventsForCalendar('t', 'c', params, undefined, strict), { message: 'offline' });
  await assert.rejects(h.fetchOutlookEventsForCalendar('t', 'c', params, undefined, strict),
    { message: 'Calendar API error: x' });
  assert.deepEqual(await h.fetchOutlookEventsForCalendar('t', 'c', params, undefined, strict), [{ id: 2 }]);
});

test('an aborted events request rejects in both modes', async () => {
  const aborting = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason));
  });
  const h = http(aborting);
  const params = new URLSearchParams();
  for (const options of [undefined, { strict: true }]) {
    for (const call of ['fetchGoogleEventsForCalendar', 'fetchOutlookEventsForCalendar']) {
      const controller = new AbortController();
      const pending = h[call]('t', 'a', params, controller.signal, options);
      controller.abort();
      await assert.rejects(pending, { name: 'AbortError' });
    }
  }
});

test('a non-object events body is a failure, not a crash', async () => {
  const { fetch } = fakeFetch(['null', 'null']);
  const h = http(fetch);
  const params = new URLSearchParams();
  assert.deepEqual(await h.fetchGoogleEventsForCalendar('t', 'a', params), []);
  await assert.rejects(h.fetchGoogleEventsForCalendar('t', 'a', params, undefined, { strict: true }),
    { message: 'Calendar API error: unexpected response' });
});

test('strict Outlook events reject when an event cannot be normalised', async () => {
  const { fetch } = fakeFetch([{ value: [{ id: 1 }] }, { value: [{ id: 1 }] }]);
  const h = http(fetch, { warn: () => {}, normalizeOutlookEvent: () => { throw new Error('bad event'); } });
  const params = new URLSearchParams();
  assert.deepEqual(await h.fetchOutlookEventsForCalendar('t', 'c', params), []);
  await assert.rejects(h.fetchOutlookEventsForCalendar('t', 'c', params, undefined, { strict: true }),
    { message: 'bad event' });
});

test('revocation never throws', async () => {
  const { fetch, calls } = fakeFetch([new Error('offline')]);
  await http(fetch).revokeGoogleToken('a b');
  assert.equal(calls[0].url, 'https://oauth2.googleapis.com/revoke?token=a+b');
});

test('update check follows redirects and reports timeouts and bad JSON', async () => {
  const { fetch, calls } = fakeFetch([{ tag_name: 'v1.2.3' }, 'nope']);
  const h = http(fetch);
  assert.deepEqual(await h.fetchLatestRelease('https://api.example/latest'), { success: true, release: { tag_name: 'v1.2.3' } });
  assert.equal(calls[0].init.redirect, 'follow');
  assert.equal(calls[0].init.headers['User-Agent'], 'Steno-Updater');
  assert.deepEqual(await h.fetchLatestRelease('https://api.example/latest'), { success: false, error: 'Failed to parse update data' });

  const slow = (_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => reject(init.signal.reason));
  });
  // AbortSignal.timeout's timer is unref'd; keep the loop alive until it fires.
  const keepAlive = setTimeout(() => {}, 1000);
  assert.deepEqual(await http(slow).fetchLatestRelease('https://api.example/latest', { timeoutMs: 20 }),
    { success: false, error: 'Update check timeout' });
  clearTimeout(keepAlive);
});

test('a main-process request never sends a client certificate; a window keeps the default', () => {
  const run = (webContents) => {
    const seen = { prevented: 0, answers: [] };
    declineClientCertificate(
      { preventDefault: () => { seen.prevented += 1; } },
      webContents,
      'https://example.test',
      [{ subjectName: 'personal' }],
      (...args) => seen.answers.push(args),
    );
    return seen;
  };
  assert.deepEqual(run(null), { prevented: 1, answers: [[]] });
  assert.deepEqual(run({ id: 1 }), { prevented: 0, answers: [] });
});
