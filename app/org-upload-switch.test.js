'use strict';
// A note's upload into an organisation takes several requests (presign, S3
// PUT, transcript, register). Signed in to another organisation before the
// last of them, none of the rest may go there. Runs main.js's own functions.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const FUNCTIONS = ['uploadMeetingToOrg', 'adapterFetch', 'sameOrgSession'];
const pieces = file.statements.filter((s) => (ts.isFunctionDeclaration(s) && FUNCTIONS.includes(s.name?.text))
  || (ts.isVariableStatement(s) && s.getText(file).startsWith('const orgOf ')))
  .map((s) => s.getText(file));

const A = { adapterUrl: 'https://a.example', orgId: 'a', token: 'ta' };
const B = { adapterUrl: 'https://b.example', orgId: 'b', token: 'tb' };

function app({ switchAt, to = B, status = {} }) {
  let session = A;
  const requests = [];
  const cleared = [];
  const sandbox = {
    console: { warn: () => {} }, JSON, String, Error, Object,
    loadOrgSession: () => session,
    clearOrgSession: () => { cleared.push(session); session = null; },
    restorePreAdapterProvider: async () => {},
    net: {
      fetch: async (url, opts) => {
        requests.push({ url, auth: opts.headers?.authorization || null, body: opts.body });
        if (requests.length === switchAt) session = to;
        if (status[requests.length]) {
          return { ok: false, status: status[requests.length], text: async () => '{"detail":"revoked"}' };
        }
        const json = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
        if (url.endsWith('/uploads/presign')) return json({ upload_url: `${url.startsWith(A.adapterUrl) ? 'https://s3-a' : 'https://s3-b'}/put${requests.length}`, s3_key: `k${requests.length}` });
        if (url.endsWith('/meetings')) return json({ id: 'm1' });
        return { ok: true, status: 200, text: async () => '' };
      },
    },
  };
  vm.runInNewContext(pieces.join('\n'), sandbox);
  return { upload: (note) => sandbox.uploadMeetingToOrg(note), requests, cleared, session: () => session };
}

const NOTE = { title: 'Weekly', body: '# Weekly', transcript: 'secret transcript' };

for (const switchAt of [1, 2, 3, 4]) {
  test(`switched to another organisation after request ${switchAt}: nothing goes there`, async () => {
    const { upload, requests } = app({ switchAt });
    await assert.rejects(upload(NOTE), (e) => e.notAFailure === true);
    const toB = requests.filter((r) => r.url.startsWith('https://b.example') || r.url.startsWith('https://s3-b') || r.auth === 'Bearer tb');
    assert.deepEqual(toB, []);
    assert.equal(requests.length, switchAt, 'the upload stops at the switch');
  });
}

test('another organisation on the same adapter counts as a switch', async () => {
  const sameAdapter = { adapterUrl: A.adapterUrl, orgId: 'other', token: 'tother' };
  const { upload, requests } = app({ switchAt: 2, to: sameAdapter });
  await assert.rejects(upload(NOTE), (e) => e.notAFailure === true);
  assert.equal(requests.length, 2);
  assert.ok(requests.every((r) => r.auth !== 'Bearer tother'));
});

test('a late 401 keeps a new session that reuses the token for another organisation', async () => {
  const sameToken = { adapterUrl: A.adapterUrl, orgId: 'other', token: A.token };
  const { upload, cleared, session } = app({ switchAt: 1, to: sameToken, status: { 1: 401 } });
  await assert.rejects(upload(NOTE));
  assert.deepEqual(cleared, []);
  assert.equal(session(), sameToken);
});

test('no switch: presign, PUT, transcript presign and PUT, register', async () => {
  const { upload, requests } = app({ switchAt: 0 });
  const result = await upload(NOTE);
  assert.equal(result.meeting.id, 'm1');
  assert.equal(requests.length, 5);
  assert.ok(requests.every((r) => !r.url.includes('b.example')));
});

test('signed out mid-upload is a failure, not a switch', async () => {
  const { upload, requests } = app({ switchAt: 2, to: null });
  await assert.rejects(upload(NOTE), (e) => !e.notAFailure && /not signed in/.test(e.message));
  assert.equal(requests.length, 2);
});

test('a session the adapter revokes during the transcript is a failure, not a switch', async () => {
  const { upload, requests, cleared } = app({ switchAt: 0, status: { 3: 401 } });
  await assert.rejects(upload(NOTE), (e) => !e.notAFailure);
  assert.deepEqual(cleared, [A]);
  assert.equal(requests.length, 3, 'the meeting is not registered');
});

test('a late 401 from the organisation the user left keeps the new session', async () => {
  const { upload, cleared, session } = app({ switchAt: 1, status: { 1: 401 } });
  await assert.rejects(upload(NOTE));
  assert.deepEqual(cleared, []);
  assert.equal(session(), B);
});
