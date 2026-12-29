'use strict';
// A calendar token that cannot be refreshed for a moment (no network, a 5xx)
// must not read as "no calendar connected": that path clears every armed
// pre-meeting reminder. Only a refused grant disconnects the calendar.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { createMainHttp } = require('./main-http');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const fnText = (name) => {
  const node = file.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === name);
  assert.ok(node, `${name} must exist in main.js`);
  return node.getText(file);
};
const constText = (name) => file.statements.find((s) => ts.isVariableStatement(s)
  && s.declarationList.declarations.some((d) => d.name.getText(file) === name)).getText(file);

// provider: 'google' | 'outlook'; reply: what the token endpoint answers (an
// Error is a network failure). The refresh goes through the real main-http.
async function fetchWith(provider, reply, { outlookValid = false } = {}) {
  const stored = { google: null, outlook: null };
  stored[provider] = { access_token: 'old', refresh_token: 'r', expires_at: 0 };
  // A second calendar whose token needs no refresh.
  if (outlookValid) stored.outlook = { access_token: 'ok', refresh_token: 'r', expires_at: Date.now() + 3600_000 };
  const http = createMainHttp({
    fetch: async () => {
      if (reply instanceof Error) throw reply;
      return { text: async () => JSON.stringify(reply) };
    },
    googleClientId: 'g', googleClientSecret: 's', outlookClientId: 'o',
    outlookTokenUrl: 'https://login.example/token', warn: () => {},
  });
  const refreshFn = provider === 'google'
    ? (t) => http.refreshGoogleToken(t) : (t) => http.refreshOutlookToken(t);
  const sandbox = {
    Symbol, Date, AbortController, setTimeout, clearTimeout, console: { error() {} },
    calendarConnectionGeneration: 0, googleTokenGeneration: 0, outlookTokenGeneration: 0,
    mainWindow: null, sendDebugLog: () => {},
    loadGoogleTokens: () => stored.google, saveGoogleTokens: (t) => { stored.google = t; },
    deleteGoogleTokens: () => { stored.google = null; },
    loadOutlookTokens: () => stored.outlook, saveOutlookTokens: (t) => { stored.outlook = t; },
    deleteOutlookTokens: () => { stored.outlook = null; },
    refreshAccessToken: refreshFn, refreshOutlookAccessToken: refreshFn,
    fetchCalendarEvents: async () => [], fetchOutlookCalendarEvents: async () => [{ id: 'outlook' }],
    normalizeCalendarEvent: (e) => e,
  };
  vm.runInNewContext([
    constText('SCHEDULER_FETCH_FAILED'),
    fnText('getValidAccessToken'), fnText('getValidOutlookAccessToken'),
    fnText('fetchCalendarEventsForScheduler'),
    'globalThis.FAILED = SCHEDULER_FETCH_FAILED; globalThis.run = fetchCalendarEventsForScheduler;',
  ].join('\n'), sandbox);
  const result = await sandbox.run();
  return { result, failed: sandbox.FAILED, stored };
}

const OK = { access_token: 'new', expires_in: 3600 };
const REFUSED = {
  google: [{ error: 'invalid_grant', error_description: 'Bad Request' },
    { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' }],
  outlook: [{ error: 'invalid_grant', error_description: 'AADSTS70000: The provided grant is expired.' },
    { error: 'interaction_required', error_description: 'AADSTS50076: Multi-factor authentication is required.' }],
};

for (const provider of ['google', 'outlook']) {
  test(`${provider}: a refresh that fails for a moment keeps the reminders`, async () => {
    for (const reply of [new Error('getaddrinfo ENOTFOUND'), { error: 'temporarily_unavailable' }]) {
      const { result, failed, stored } = await fetchWith(provider, reply);
      assert.equal(result, failed);
      assert.ok(stored[provider], 'the tokens stay');
    }
  });

  test(`${provider}: a refused grant counts as no calendar`, async () => {
    for (const reply of REFUSED[provider]) {
      const { result, stored } = await fetchWith(provider, reply);
      assert.equal(result, null, reply.error_description);
      assert.equal(stored[provider], null, reply.error_description);
    }
  });

  test(`${provider}: a refresh that works fetches the events`, async () => {
    const { result } = await fetchWith(provider, OK);
    assert.deepEqual(result, provider === 'google' ? [] : [{ id: 'outlook' }]);
  });
}

test('a Google refresh that fails for a moment still lets a connected Outlook calendar through', async () => {
  const { result } = await fetchWith('google', new Error('getaddrinfo ENOTFOUND'), { outlookValid: true });
  assert.deepEqual(result, [{ id: 'outlook' }]);
});
