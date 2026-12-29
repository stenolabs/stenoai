'use strict';

// End-to-end tests of the Suggested actions service (mcp-actions.js) against
// the real mock MCP server fixture (e2e/fixtures/mock-mcp-server.js) over
// Streamable HTTP: bearer and header endpoints, the full OAuth 2.1 DCR flow
// through the loopback listener, approve / dismiss / audit, org policy,
// refresh rotation and re-prompt, and that secrets never land in config.

const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createActionsService, removeNoteCards, allowedByList } = require('./mcp-actions');
const { startMockMcpServer, followAuthorizeRedirect } = require('../e2e/fixtures/mock-mcp-server');

const fakeSafeStorage = {
  isEncryptionAvailable: () => true,
  encryptString: (s) => Buffer.from(`enc:${Buffer.from(s, 'utf8').toString('base64')}`),
  decryptString: (b) => Buffer.from(b.toString().slice(4), 'base64').toString('utf8'),
};

const NOTE = {
  title: 'Release sync',
  summary: 'Ship Friday. The launch page is PAGE-42.',
  action_items: ['Bob to prep the release notes', 'Alice to tell support'],
};

let dir;
let summary;
let mock;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steno-actions-'));
  summary = path.join(dir, 'output', 'standup_summary.json');
  fs.mkdirSync(path.dirname(summary), { recursive: true });
  fs.writeFileSync(summary, '{}');
});

afterEach(async () => {
  if (mock) await mock.close();
  mock = null;
  fs.rmSync(dir, { recursive: true, force: true });
});

function service(overrides = {}) {
  return createActionsService({
    userDataDir: dir,
    safeStorage: fakeSafeStorage,
    fetch: (...a) => fetch(...a),
    openAuthorizeUrl: followAuthorizeRedirect,
    runSuggest: async () => ({ success: true, proposals: [] }),
    ...overrides,
  });
}

const allFiles = (d) => fs.readdirSync(d, { recursive: true }).map((f) => path.join(d, f)).filter((f) => fs.statSync(f).isFile());

test('bearer endpoint: connect, list tools, secret only in encrypted store', async () => {
  mock = await startMockMcpServer({ auth: 'bearer', token: 'tok-123' });
  const svc = service();
  const c = await svc.addCustom({ name: 'n8n', url: mock.url, auth: 'bearer', token: 'tok-123' });
  assert.equal(c.status, 'ok');
  assert.deepEqual(c.tools.map((t) => t.name).sort(), ['create_issue', 'search_issues', 'send_message']);
  assert.equal(c.locality, 'device');
  const config = fs.readFileSync(path.join(dir, 'mcp-connections.json'), 'utf8');
  assert.ok(!config.includes('tok-123'), 'token not in config');
  for (const f of allFiles(dir)) assert.ok(!fs.readFileSync(f, 'utf8').includes('tok-123'), `plaintext token in ${f}`);
});

test('wrong bearer token leaves the connection flagged, not crashed', async () => {
  mock = await startMockMcpServer({ auth: 'bearer', token: 'right' });
  const c = await service().addCustom({ name: 'x', url: mock.url, auth: 'bearer', token: 'wrong' });
  assert.equal(c.status, 'needs-auth');
  assert.equal(c.tools.length, 0);
});

test('custom header endpoint (Zapier/Make style)', async () => {
  mock = await startMockMcpServer({ auth: 'header', headerName: 'X-Api-Key', token: 'hdr-1' });
  const c = await service().addCustom({ name: 'Zap', url: mock.url, auth: 'header', headerName: 'X-Api-Key', token: 'hdr-1' });
  assert.equal(c.status, 'ok');
  assert.equal(c.headerName, 'X-Api-Key');
});

test('rejects unsafe URLs and reserved headers', async () => {
  const svc = service();
  await assert.rejects(svc.addCustom({ name: 'x', url: 'http://example.com/mcp', auth: 'none' }), { code: 'invalid-url' });
  await assert.rejects(svc.addCustom({ name: 'x', url: 'https://u:p@example.com/mcp', auth: 'none' }), { code: 'invalid-url' });
  await assert.rejects(svc.addCustom({ name: 'x', url: 'https://example.com/mcp', auth: 'header', headerName: 'Host', token: 't' }), { code: 'invalid-header' });
  await assert.rejects(svc.addCustom({ name: 'x', url: 'https://example.com/mcp', auth: 'bearer', token: 'a\nb' }), { code: 'invalid-token' });
});

test('suggest → approve sends exactly the edited args; dismiss sends nothing; audit written', async () => {
  mock = await startMockMcpServer({ auth: 'bearer', token: 't' });
  let toolsSeen = null;
  const svc = service({
    runSuggest: async (summaryPath, toolsFile) => {
      assert.equal(summaryPath, summary);
      toolsSeen = JSON.parse(fs.readFileSync(toolsFile, 'utf8'));
      const id = toolsSeen.tools[0].connection_id;
      return {
        success: true,
        note: NOTE,
        proposals: [
          { connection_id: id, tool: 'create_issue', arguments: { title: 'Prep release notes', priority: 'high' }, reason: 'Bob owns it', action_item: 1 },
          { connection_id: id, tool: 'send_message', arguments: { channel: '#eng', text: 'Ship Friday' }, action_item: 2 },
          { connection_id: id, tool: 'search_issues', arguments: { query: 'x' }, action_item: 1 }, // read-only: not offered
          { connection_id: 'nope', tool: 'create_issue', arguments: { title: 'x' }, action_item: 1 }, // unknown connection
          { connection_id: id, tool: 'create_issue', arguments: { title: 'Prep release notes', priority: 'urgent' }, action_item: 1 }, // invalid: kept with errors
          { connection_id: id, tool: 'create_issue', arguments: { title: 'Uncited' } }, // cites no action item: dropped
          { connection_id: id, tool: 'create_issue', arguments: { title: 'not_specified' }, action_item: 1 }, // placeholder: dropped
        ],
      };
    },
  });
  await svc.addCustom({ name: 'n8n', url: mock.url, auth: 'bearer', token: 't' });
  const { cards } = await svc.suggest(summary);
  assert.ok(!toolsSeen.tools.some((t) => t.tool === 'search_issues'), 'read-only tools are not offered');
  assert.equal(cards.length, 3);
  assert.equal(cards[0].actionItem, 'Bob to prep the release notes');
  assert.equal(cards[2].validationErrors.length, 1, 'bad enum');
  assert.ok(!fs.existsSync(path.join(dir, 'tmp')) || fs.readdirSync(path.join(dir, 'tmp')).length === 0, 'tools file removed');

  // Invalid edits are refused before anything is sent.
  await assert.rejects(svc.approve(summary, cards[0].id, { title: '' }), { code: 'invalid-arguments' });
  assert.equal(mock.calls().length, 0);

  const edited = { title: 'Prep release notes v2', priority: 'medium' };
  const done = await svc.approve(summary, cards[0].id, edited);
  assert.equal(done.status, 'done');
  assert.equal(done.result.link, 'https://mock.example/items/1');
  assert.deepEqual(mock.calls(), [{ name: 'create_issue', args: edited }]);
  await assert.rejects(svc.approve(summary, cards[0].id, edited), { code: 'invalid-state' }, 'no double run');

  await svc.dismiss(summary, cards[1].id);
  assert.equal(mock.calls().length, 1, 'dismiss sends nothing');

  const log = svc.recent();
  assert.equal(log.length, 1);
  assert.equal(log[0].tool, 'create_issue');
  assert.equal(log[0].status, 'ok');
  assert.match(log[0].argumentsSha256, /^[0-9a-f]{64}$/);
  const raw = fs.readFileSync(path.join(dir, 'mcp-actions-audit.jsonl'), 'utf8');
  assert.ok(!raw.includes('Prep release notes'), 'arguments are hashed, not logged');

  // Cards persist per note; a fresh suggest keeps history, replaces open ones.
  const again = await service().getCards(summary);
  assert.deepEqual(again.map((c) => c.status), ['done', 'dismissed', 'proposed']);
});

test('auto-suggest respects the setting and never replaces existing cards', async () => {
  mock = await startMockMcpServer({ auth: 'none' });
  let runs = 0;
  const svc = service({
    runSuggest: async (_s, toolsFile) => {
      runs += 1;
      const id = JSON.parse(fs.readFileSync(toolsFile, 'utf8')).tools[0].connection_id;
      return { success: true, note: NOTE, proposals: [{ connection_id: id, tool: 'create_issue', arguments: { title: 'A' }, action_item: 1 }] };
    },
  });
  await svc.addCustom({ name: 'local', url: mock.url, auth: 'none' });
  svc.setAutoSuggest(false);
  assert.equal((await svc.suggest(summary, { auto: true })).skipped, true);
  svc.setAutoSuggest(true);
  assert.equal((await svc.suggest(summary, { auto: true })).cards.length, 1);
  assert.equal((await svc.suggest(summary, { auto: true })).skipped, true);
  assert.equal(runs, 1);
});

test('org policy: disabled blocks everything; allowlist blocks other endpoints', async () => {
  mock = await startMockMcpServer({ auth: 'none' });
  let policy = { actionsEnabled: false, endpointAllowlist: null, managed: true };
  const svc = service({ getPolicy: async () => policy });
  await assert.rejects(svc.addCustom({ name: 'x', url: mock.url, auth: 'none' }), { code: 'disabled-by-org' });
  policy = { actionsEnabled: true, endpointAllowlist: ['https://n8n.corp.example'], managed: true };
  await assert.rejects(svc.addCustom({ name: 'x', url: mock.url, auth: 'none' }), { code: 'endpoint-not-allowed' });
  policy = { actionsEnabled: true, endpointAllowlist: [mock.base], managed: true };
  const c = await svc.addCustom({ name: 'x', url: mock.url, auth: 'none' });
  assert.equal(c.status, 'ok');
  // Policy is re-checked at approve time, not only when connecting.
  const svc2 = service({
    getPolicy: async () => policy,
    runSuggest: async () => ({ success: true, note: NOTE, proposals: [{ connection_id: c.id, tool: 'create_issue', arguments: { title: 'A' }, action_item: 1 }] }),
  });
  const { cards } = await svc2.suggest(summary);
  policy = { actionsEnabled: true, endpointAllowlist: ['https://elsewhere.example'], managed: true };
  await assert.rejects(svc2.approve(summary, cards[0].id, { title: 'A' }), { code: 'endpoint-not-allowed' });
  assert.equal(mock.calls().length, 0);
});

test('allowlist matching is by origin and path prefix', () => {
  assert.equal(allowedByList('https://a.example/mcp', null), true);
  assert.equal(allowedByList('https://a.example/mcp', ['https://a.example']), true);
  assert.equal(allowedByList('https://a.example/mcp/x', ['https://a.example/mcp']), true);
  assert.equal(allowedByList('https://a.example/mcpx', ['https://a.example/mcp']), false);
  assert.equal(allowedByList('https://a.example.evil.com/mcp', ['https://a.example']), false);
  assert.equal(allowedByList('https://a.example/mcp', []), false);
});

test('OAuth: discovery, DCR, PKCE + resource, loopback, tools; refresh rotates; invalid_grant re-prompts', async () => {
  mock = await startMockMcpServer({ auth: 'oauth', accessTtlSeconds: 3600 });
  let clock = Date.now();
  const svc = service({ now: () => clock });
  const c = await svc.addCustom({ name: 'Linear-like', url: mock.url, auth: 'oauth' });
  assert.equal(c.status, 'ok');
  assert.equal(c.tools.length, 3);
  assert.equal(mock.registrations().length, 1, 'registered once');
  const reg = mock.registrations()[0];
  assert.match(reg.redirect_uris[0], /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  assert.equal(reg.metadata.token_endpoint_auth_method, 'none');
  const authz = mock.authorizeRequests()[0];
  assert.equal(authz.code_challenge_method, 'S256');
  assert.equal(authz.resource, mock.url);
  assert.equal(authz.scope, 'actions');
  assert.ok(mock.tokenRequests().every((r) => r.resource === mock.url), 'resource on every token request');

  // Sign in again: the DCR registration is reused for the same issuer.
  await svc.authorize(c.id);
  assert.equal(mock.registrations().length, 1, 'DCR cached per issuer');

  // Expiry → proactive refresh with rotation, persisted.
  clock += 3600 * 1000;
  await svc.refreshTools(c.id);
  const grants = mock.tokenRequests().map((r) => r.grant_type);
  assert.equal(grants.filter((g) => g === 'refresh_token').length, 1);

  // Refresh token revoked server-side → needs sign-in, no crash.
  mock.revokeAllRefreshTokens();
  mock.revokeAllAccessTokens();
  await assert.rejects(svc.refreshTools(c.id), { code: 'needs-auth' });
  const listed = (await svc.list()).connections.find((x) => x.id === c.id);
  assert.equal(listed.status, 'needs-auth');

  for (const f of allFiles(dir)) {
    const text = fs.readFileSync(f, 'utf8');
    assert.ok(!/\b(at|rt)-[A-Za-z0-9_-]{10,}/.test(text), `plaintext OAuth token in ${f}`);
  }
});

for (const issuerTrailingSlash of [false, true]) test(`OAuth: a server that forgot the registered client gets a new registration at the next sign-in${issuerTrailingSlash ? ' (issuer spelt with a slash)' : ''}`, async () => {
  mock = await startMockMcpServer({ auth: 'oauth', accessTtlSeconds: 3600, issuerTrailingSlash });
  let clock = Date.now();
  const svc = service({ now: () => clock });
  const c = await svc.addCustom({ name: 'forgetful', url: mock.url, auth: 'oauth' });
  assert.equal(c.status, 'ok');
  assert.equal(mock.registrations().length, 1);

  // The server drops the client: the refresh answers invalid_client.
  mock.forgetAllClients();
  clock += 3600 * 1000;
  await assert.rejects(svc.refreshTools(c.id), { code: 'needs-auth' });
  assert.equal((await svc.list()).connections.find((x) => x.id === c.id).status, 'needs-auth');

  // Signing in again registers anew instead of reusing the rejected client id.
  const again = await svc.authorize(c.id);
  assert.equal(again.status, 'ok');
  assert.equal(mock.registrations().length, 2, 'registered again');
  assert.equal(mock.authorizeRequests().at(-1).client_id, mock.registrations()[1].client_id);
});

test('OAuth: a sign-in the forgetful server never sends back registers anew the next time', async () => {
  mock = await startMockMcpServer({ auth: 'oauth', accessTtlSeconds: 3600 });
  let clock = Date.now();
  let svc;
  // Like a browser: an authorize page that does not redirect leaves the user
  // looking at an error, and they cancel.
  svc = service({
    now: () => clock,
    openAuthorizeUrl: async (url) => {
      const res = await fetch(url, { redirect: 'manual' });
      const location = res.headers.get('location');
      if (location) await fetch(location);
      else setTimeout(() => svc.cancelAuthorize(), 10);
    },
  });
  const c = await svc.addCustom({ name: 'forgetful', url: mock.url, auth: 'oauth' });
  assert.equal(c.status, 'ok');
  // Signed out by an expired refresh token, which keeps the registration ...
  mock.revokeAllRefreshTokens();
  clock += 3600 * 1000;
  await assert.rejects(svc.refreshTools(c.id), { code: 'needs-auth' });
  // ... and then the server forgets the client: its authorize page refuses it.
  mock.forgetAllClients();
  await assert.rejects(svc.authorize(c.id), { code: 'cancelled' });
  assert.equal(mock.registrations().length, 1);
  const again = await svc.authorize(c.id);
  assert.equal(again.status, 'ok');
  assert.equal(mock.registrations().length, 2, 'registered again');
});

test('OAuth: a refusal the server sends back to Steno drops the registration', async () => {
  mock = await startMockMcpServer({ auth: 'oauth', accessTtlSeconds: 3600, redirectClientErrors: true });
  let clock = Date.now();
  const svc = service({ now: () => clock });
  const c = await svc.addCustom({ name: 'forgetful', url: mock.url, auth: 'oauth' });
  mock.revokeAllRefreshTokens();
  clock += 3600 * 1000;
  await assert.rejects(svc.refreshTools(c.id), { code: 'needs-auth' });
  mock.forgetAllClients();
  // The authorize page answers error=invalid_client on the redirect: a
  // refusal, not a sign-in the user cancelled or that timed out.
  await assert.rejects(svc.authorize(c.id), (e) => {
    assert.equal(typeof e.code, 'string', String(e));
    assert.ok(!['cancelled', 'timeout'].includes(e.code), e.code);
    return true;
  });
  assert.equal(mock.authorizeRequests().length, 2);
  const again = await svc.authorize(c.id);
  assert.equal(again.status, 'ok');
  assert.equal(mock.registrations().length, 2, 'registered again');
});

test('OAuth: a rejected registration that cannot be deleted is not used again', async () => {
  mock = await startMockMcpServer({ auth: 'oauth', accessTtlSeconds: 3600 });
  let clock = Date.now();
  const svc = service({ now: () => clock });
  const c = await svc.addCustom({ name: 'forgetful', url: mock.url, auth: 'oauth' });
  const { secrets } = svc._stores;
  const remove = secrets.remove;
  secrets.remove = (key) => (key.startsWith('dcr:') ? false : remove(key));
  mock.forgetAllClients();
  clock += 3600 * 1000;
  await assert.rejects(svc.refreshTools(c.id), { code: 'needs-auth' });
  const again = await svc.authorize(c.id);
  assert.equal(again.status, 'ok');
  assert.equal(mock.registrations().length, 2, 'registered again');
  assert.equal(mock.authorizeRequests().at(-1).client_id, mock.registrations()[1].client_id);
});

test('OAuth: invalid_grant keeps the stored registration', async () => {
  mock = await startMockMcpServer({ auth: 'oauth', accessTtlSeconds: 3600 });
  let clock = Date.now();
  const svc = service({ now: () => clock });
  const c = await svc.addCustom({ name: 'revoked', url: mock.url, auth: 'oauth' });
  mock.revokeAllRefreshTokens();
  clock += 3600 * 1000;
  await assert.rejects(svc.refreshTools(c.id), { code: 'needs-auth' });
  await svc.authorize(c.id);
  assert.equal(mock.registrations().length, 1, 'the client is still good');
});

test('OAuth: CIMD is used when the server advertises it and offers no DCR', async () => {
  mock = await startMockMcpServer({ auth: 'oauth', cimd: true, noDcr: true });
  const cimd = `${mock.base}/client.json`;
  const c = await service({ clientMetadataUrl: cimd }).addCustom({ name: 'cimd', url: mock.url, auth: 'oauth' });
  assert.equal(c.status, 'ok');
  assert.equal(mock.registrations().length, 0);
  assert.equal(mock.authorizeRequests()[0].client_id, cimd);
});

test('OAuth: DCR wins when the server offers both, so an unpublished CIMD never breaks sign-in', async () => {
  mock = await startMockMcpServer({ auth: 'oauth', cimd: true });
  const c = await service({ clientMetadataUrl: 'https://stenoai.invalid/oauth/client.json' }).addCustom({ name: 'both', url: mock.url, auth: 'oauth' });
  assert.equal(c.status, 'ok');
  assert.equal(mock.registrations().length, 1);
});

test('OAuth: cancelled sign-in leaves the connection asking to sign in', async () => {
  mock = await startMockMcpServer({ auth: 'oauth' });
  let svc;
  svc = service({ openAuthorizeUrl: async () => { setTimeout(() => svc.cancelAuthorize(), 10); } });
  await assert.rejects(svc.addCustom({ name: 'x', url: mock.url, auth: 'oauth' }), { code: 'cancelled' });
  assert.equal((await svc.list()).connections[0].status, 'needs-auth');
});

test('a secret is bound to its origin', async () => {
  mock = await startMockMcpServer({ auth: 'bearer', token: 't' });
  const svc = service();
  const c = await svc.addCustom({ name: 'x', url: mock.url, auth: 'bearer', token: 't' });
  const { secrets } = svc._stores;
  assert.deepEqual(secrets.load(`conn:${c.id}`, mock.base), { type: 'bearer', token: 't' });
  assert.equal(secrets.load(`conn:${c.id}`, 'https://evil.example'), null);
});

test('remove deletes the connection and its secret', async () => {
  mock = await startMockMcpServer({ auth: 'bearer', token: 't' });
  const svc = service();
  const c = await svc.addCustom({ name: 'x', url: mock.url, auth: 'bearer', token: 't' });
  assert.equal(svc.remove(c.id), true);
  assert.equal((await svc.list()).connections.filter((x) => !x.builtin).length, 0);
  assert.equal(svc._stores.secrets.load(`conn:${c.id}`, mock.base), null);
});

test('suggest drops placeholder, uncited and invented-id proposals and never offers destructive tools', async () => {
  const tools = [
    ...require('../e2e/fixtures/mock-mcp-server').DEFAULT_TOOLS,
    {
      name: 'update_page',
      title: 'Update page',
      description: 'Change an existing page.',
      inputSchema: { type: 'object', properties: { page_id: { type: 'string' }, content: { type: 'string' } }, required: ['page_id', 'content'] },
    },
    {
      name: 'delete_page',
      title: 'Delete page',
      description: 'Delete a page.',
      destructive: true,
      inputSchema: { type: 'object', properties: { page_id: { type: 'string' } }, required: ['page_id'] },
    },
  ];
  mock = await startMockMcpServer({ auth: 'none', tools });
  let offered = null;
  const svc = service({
    runSuggest: async (_s, toolsFile) => {
      offered = JSON.parse(fs.readFileSync(toolsFile, 'utf8')).tools;
      const id = offered[0].connection_id;
      return {
        success: true,
        note: NOTE,
        proposals: [
          { connection_id: id, tool: 'update_page', arguments: { page_id: 'not_specified', content: 'less text' }, action_item: 1 },
          { connection_id: id, tool: 'update_page', arguments: { page_id: 'PAGE-99', content: 'less text' }, action_item: 1 },
          { connection_id: id, tool: 'update_page', arguments: { page_id: 'PAGE-42', content: 'less text' }, action_item: 1 },
          { connection_id: id, tool: 'send_message', arguments: { channel: 'TBD', text: 'hi' }, action_item: 2 },
          { connection_id: id, tool: 'send_message', arguments: { channel: '#support', text: 'Ship Friday' }, action_item: 'Alice to tell support' },
          { connection_id: id, tool: 'send_message', arguments: { channel: '#support', text: 'x' }, action_item: 7 },
        ],
      };
    },
  });
  await svc.addCustom({ name: 'Docs', url: mock.url, auth: 'none' });
  const { cards } = await svc.suggest(summary);
  assert.ok(!offered.some((t) => t.tool === 'delete_page'), 'destructive tools are never offered');
  assert.deepEqual(cards.map((c) => [c.tool, c.arguments.page_id || c.arguments.channel, c.actionItem]), [
    ['update_page', 'PAGE-42', 'Bob to prep the release notes'],
    ['send_message', '#support', 'Alice to tell support'],
  ]);
});

test('a failed action keeps the endpoint message, trimmed and redacted, for the card', async () => {
  const tools = [{
    name: 'create_page',
    title: 'Create page',
    description: 'Create a page.',
    failText: `Validation failed: parent not found (token=abc123secret). ${'x'.repeat(400)}`,
    inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] },
  }];
  mock = await startMockMcpServer({ auth: 'none', tools });
  const svc = service({
    runSuggest: async (_s, toolsFile) => {
      const id = JSON.parse(fs.readFileSync(toolsFile, 'utf8')).tools[0].connection_id;
      return { success: true, note: NOTE, proposals: [{ connection_id: id, tool: 'create_page', arguments: { title: 'Notes' }, action_item: 1 }] };
    },
  });
  await svc.addCustom({ name: 'Docs', url: mock.url, auth: 'none' });
  const { cards } = await svc.suggest(summary);
  const failed = await svc.approve(summary, cards[0].id, { title: 'Notes' });
  assert.equal(failed.status, 'failed');
  assert.match(failed.result.detail, /^Validation failed: parent not found/);
  assert.doesNotMatch(failed.result.detail, /abc123secret/);
  assert.ok(failed.result.detail.length <= 300);
});

test('chat agent: read tools run, writes become cards approved through the same path, destructive tools never offered', async () => {
  mock = await startMockMcpServer({
    auth: 'none',
    tools: [
      { name: 'search_issues', title: 'Search issues', description: 'Find issues.', readOnly: true, inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
      { name: 'create_issue', title: 'Create issue', description: 'Create.', inputSchema: { type: 'object', properties: { title: { type: 'string' } }, required: ['title'] } },
      { name: 'delete_issue', title: 'Delete issue', description: 'Delete.', destructive: true, inputSchema: { type: 'object', properties: { id: { type: 'string' } } } },
    ],
  });
  const svc = service();
  const c = await svc.addCustom({ name: 'Tracker', url: mock.url, auth: 'none' });
  const toolset = await svc.chatToolset();
  assert.deepEqual(toolset.filter((t) => t.connectionId === c.id).map((t) => [t.tool, t.readOnly]), [['search_issues', true], ['create_issue', false]]);
  // A custom endpoint is not one Steno ships: chat shows what its reads ask for.
  assert.ok(toolset.filter((t) => t.connectionId === c.id).every((t) => t.curated === false));

  const read = await svc.callReadTool(c.id, 'search_issues', { query: 'x' });
  assert.equal(read.isError, false);
  await assert.rejects(svc.callReadTool(c.id, 'create_issue', { title: 'x' }), /needs approval/);
  assert.deepEqual(mock.calls().map((x) => x.name), ['search_issues']);

  const key = 'chat-abc';
  assert.deepEqual(await svc.proposeChatAction(key, { connectionId: c.id, tool: 'create_issue', arguments: { title: 'TBD' } }), { rejected: 'placeholder', missing: ['title'] });
  await assert.rejects(svc.proposeChatAction(key, { connectionId: c.id, tool: 'delete_issue', arguments: { id: '1' } }), /does not offer/);
  const { card } = await svc.proposeChatAction(key, { connectionId: c.id, tool: 'create_issue', arguments: { title: 'Ship it' } });
  assert.equal(card.status, 'proposed');
  assert.deepEqual(mock.calls().map((x) => x.name), ['search_issues']); // proposing runs nothing

  const done = await svc.approve(key, card.id, { title: 'Ship it today' });
  assert.equal(done.status, 'done');
  assert.deepEqual(mock.calls().at(-1), { name: 'create_issue', args: { title: 'Ship it today' } });
  assert.equal(svc.recent().length, 1);

  // Org policy off: no tools for chat, and no proposals.
  const off = service({ getPolicy: async () => ({ actionsEnabled: false }) });
  assert.deepEqual(await off.chatToolset(), []);
  await assert.rejects(off.proposeChatAction(key, { connectionId: c.id, tool: 'create_issue', arguments: { title: 'x' } }), /turned off/);
});

test('simple actions: a Notion connection is offered create_page, and Approve sends the translated vendor call', async () => {
  const { NOTION_LIKE_TOOLS } = require('../e2e/fixtures/mock-mcp-server');
  mock = await startMockMcpServer({ auth: 'none', tools: NOTION_LIKE_TOOLS });
  let catalogue = null;
  const svc = service({
    runSuggest: async (_summary, toolsFile) => {
      catalogue = JSON.parse(fs.readFileSync(toolsFile, 'utf8')).tools;
      return {
        success: true,
        note: { title: 'Website review', summary: '', action_items: ["Create a Notion page called 'Website content cleanup'"] },
        proposals: [{ connection_id: catalogue[0].connection_id, tool: 'create_page', action_item: 1,
          arguments: { title: 'Website content cleanup', content: ['Defence', 'Law enforcement'] } }],
      };
    },
  });
  // A connection of the Notion kind pointed at the mock (connectConnector would use Notion's own URL).
  const c = svc._stores.connections.add({ name: 'Notion', url: mock.url, kind: 'notion', auth: 'none' });
  await svc.refreshTools(c.id);

  const { cards } = await svc.suggest(summary);
  assert.deepEqual(catalogue.filter((t) => t.connection_id === c.id).map((t) => [t.tool, t.simple]), [['create_page', true]], 'only the simple action, never the raw tools');
  assert.equal(JSON.stringify(catalogue).includes('notion-delete-pages'), false);
  const [card] = cards;
  assert.equal(card.tool, 'notion-create-pages');
  assert.equal(card.toolTitle, 'Create page');
  assert.deepEqual(card.inputSchema.required, ['title']);
  assert.deepEqual(card.arguments, { title: 'Website content cleanup', content: '- Defence\n- Law enforcement' });
  assert.deepEqual(card.validationErrors, []);
  assert.ok(card.sendTemplate, 'the renderer previews the vendor payload from this');
  assert.deepEqual(mock.calls(), [], 'suggesting runs nothing');

  const done = await svc.approve(summary, card.id, { title: 'Website cleanup', content: '' });
  assert.equal(done.status, 'done');
  assert.deepEqual(mock.calls(), [{ name: 'notion-create-pages', args: { pages: [{ properties: { title: 'Website cleanup' } }] } }]);
  assert.equal(svc.recent()[0].tool, 'notion-create-pages');

  // Chat: a small local model gets create_page only; a cloud model also the raw tools.
  const small = await svc.chatToolset({ simpleOnly: true });
  assert.deepEqual(small.map((t) => t.tool), ['create_page', 'draft_email']);
  const big = await svc.chatToolset();
  assert.deepEqual(big.map((t) => t.tool), ['create_page', 'notion-create-pages', 'notion-search', 'draft_email']);
  const { card: chatCard } = await svc.proposeChatAction('chat-x', { connectionId: c.id, tool: 'create_page', simple: 'create_page', arguments: { title: 'From chat' } });
  assert.equal(chatCard.tool, 'notion-create-pages');
  const ran = await svc.approve('chat-x', chatCard.id, { title: 'From chat' });
  assert.equal(ran.status, 'done');
  assert.deepEqual(mock.calls().at(-1).args, { pages: [{ properties: { title: 'From chat' } }] });
  assert.deepEqual(await svc.proposeChatAction('chat-x', { connectionId: c.id, tool: 'create_page', simple: 'create_page', arguments: { title: 'TBD' } }),
    { rejected: 'placeholder', missing: ['title'] });
  await assert.rejects(svc.proposeChatAction('chat-x', { connectionId: c.id, tool: 'x', simple: 'drop_all', arguments: {} }), /does not offer/);
});

test('simple actions: invalid simple fields are refused before anything is sent', async () => {
  const { NOTION_LIKE_TOOLS } = require('../e2e/fixtures/mock-mcp-server');
  mock = await startMockMcpServer({ auth: 'none', tools: NOTION_LIKE_TOOLS });
  const svc = service({
    runSuggest: async (_s, toolsFile) => ({
      success: true,
      note: { title: 'n', summary: '', action_items: ['Make a page'] },
      proposals: [{ connection_id: JSON.parse(fs.readFileSync(toolsFile, 'utf8')).tools[0].connection_id, tool: 'Create-Page', arguments: { title: 'A page' }, action_item: 1 }],
    }),
  });
  const c = svc._stores.connections.add({ name: 'Notion', url: mock.url, kind: 'notion', auth: 'none' });
  await svc.refreshTools(c.id);
  const { cards } = await svc.suggest(summary);
  assert.equal(cards.length, 1, 'tool name repaired');
  await assert.rejects(svc.approve(summary, cards[0].id, { title: '', extra: 1 }), (e) => e.code === 'invalid-arguments' && e.validationErrors.length >= 1);
  assert.deepEqual(mock.calls(), []);
});

test('always allow: approve with alwaysAllow trusts the app; later suggestions and chat writes run at once, marked in the audit log; policy, validation and the switch still gate it', async () => {
  mock = await startMockMcpServer({ auth: 'bearer', token: 't' });
  let proposals = () => [];
  let policyOverride = {};
  const svc = service({
    runSuggest: async (_s, toolsFile) => {
      const id = JSON.parse(fs.readFileSync(toolsFile, 'utf8')).tools[0].connection_id;
      return { success: true, note: NOTE, proposals: proposals(id) };
    },
    getPolicy: async () => ({ actionsEnabled: true, endpointAllowlist: null, managed: false, ...policyOverride }),
  });
  const added = await svc.addCustom({ name: 'n8n', url: mock.url, auth: 'bearer', token: 't' });
  assert.equal(added.autoApprove, false, 'nothing is trusted by default');

  // Not trusted yet: a card, offering "Always allow"; nothing runs.
  proposals = (id) => [{ connection_id: id, tool: 'create_issue', arguments: { title: 'Prep release notes' }, action_item: 1 }];
  const first = (await svc.suggest(summary)).cards;
  assert.equal(first.length, 1);
  assert.equal(first[0].status, 'proposed');
  assert.equal(first[0].autoApproveOffered, true);
  assert.equal(mock.calls().length, 0);

  // Invalid arguments with "Always allow": refused, and the app stays untrusted.
  await assert.rejects(svc.approve(summary, first[0].id, { title: '' }, { alwaysAllow: true }), { code: 'invalid-arguments' });
  assert.equal((await svc.list()).connections.find((c) => c.id === added.id).autoApprove, false);
  assert.equal(mock.calls().length, 0);

  // "Always allow for n8n": this action runs, and the flag is persisted with the connection.
  const done = await svc.approve(summary, first[0].id, { title: 'Prep release notes' }, { alwaysAllow: true });
  assert.equal(done.status, 'done');
  assert.equal(done.autoApproved, false, 'the user approved this one');
  assert.equal(done.autoApproveOffered, false);
  assert.equal((await svc.list()).connections.find((c) => c.id === added.id).autoApprove, true);
  const stored = JSON.parse(fs.readFileSync(path.join(dir, 'mcp-connections.json'), 'utf8'));
  assert.equal(stored.connections[0].autoApprove, true);
  assert.equal(svc.recent()[0].autoApproved, undefined, 'a user approval is not marked automatic');

  // Next suggestions: a valid one for another action item runs at once; one with a validation problem still asks.
  proposals = (id) => [
    { connection_id: id, tool: 'create_issue', arguments: { title: 'Second' }, action_item: 2 },
    { connection_id: id, tool: 'create_issue', arguments: { title: 'Bad', priority: 'urgent' }, action_item: 1 },
  ];
  const second = (await svc.suggest(summary)).cards;
  assert.deepEqual(second.map((c) => [c.arguments.title, c.status, c.autoApproved]), [
    ['Prep release notes', 'done', false],
    ['Second', 'done', true],
    ['Bad', 'proposed', false],
  ]);
  assert.equal(second[1].result.link, 'https://mock.example/items/2');
  assert.equal(second[2].autoApproveOffered, false, 'already trusted: nothing more to offer');
  assert.deepEqual(mock.calls().map((c) => c.args.title), ['Prep release notes', 'Second']);
  const log = svc.recent();
  assert.equal(log.length, 2);
  assert.equal(log[0].autoApproved, true, 'the automatic run is marked in the audit log');
  assert.equal(log[0].tool, 'create_issue');
  assert.ok(!fs.readFileSync(path.join(dir, 'mcp-actions-audit.jsonl'), 'utf8').includes('Second'), 'arguments still hashed');

  // Chat: a write on the trusted app runs without a card, and says so.
  const chat = await svc.proposeChatAction('chat-auto', { connectionId: added.id, tool: 'create_issue', arguments: { title: 'From chat' } });
  assert.equal(chat.auto, true);
  assert.equal(chat.card.status, 'done');
  assert.equal(chat.card.autoApproved, true);
  assert.equal(mock.calls().at(-1).args.title, 'From chat');
  // ...but a chat write with a validation problem still becomes a card.
  const chatBad = await svc.proposeChatAction('chat-auto', { connectionId: added.id, tool: 'create_issue', arguments: { title: 'x', priority: 'urgent' } });
  assert.equal(chatBad.auto, undefined);
  assert.equal(chatBad.card.status, 'proposed');
  assert.equal(mock.calls().length, 3);

  // A managed org that forbids it: suggestions ask again, and it cannot be turned on.
  policyOverride = { managed: true, autoApproveAllowed: false };
  proposals = (id) => [{ connection_id: id, tool: 'create_issue', arguments: { title: 'Third' }, action_item: 1 }];
  const third = (await svc.suggest(summary)).cards.find((c) => c.arguments.title === 'Third');
  assert.equal(third.status, 'proposed');
  assert.equal(third.autoApproveOffered, false);
  assert.equal(mock.calls().length, 3);
  await assert.rejects(svc.setAutoApprove(added.id, true), { code: 'auto-approve-not-allowed' });
  await assert.rejects(svc.approve(summary, third.id, { title: 'Third' }, { alwaysAllow: true }), { code: 'auto-approve-not-allowed' });
  assert.equal(mock.calls().length, 3, 'a refused "always allow" sends nothing');
  policyOverride = {};

  // A disabled connection is not offered, so nothing of it can auto-run.
  await svc.setEnabled(added.id, false);
  proposals = (id) => [{ connection_id: id, tool: 'create_issue', arguments: { title: 'While off' }, action_item: 1 }];
  assert.equal((await svc.suggest(summary)).cards.some((c) => c.arguments.title === 'While off'), false);
  assert.equal(mock.calls().length, 3);
  await svc.setEnabled(added.id, true);

  // The switch turns it off: the next suggestion asks again.
  const off = await svc.setAutoApprove(added.id, false);
  assert.equal(off.autoApprove, false);
  proposals = (id) => [{ connection_id: id, tool: 'create_issue', arguments: { title: 'Fourth' }, action_item: 1 }];
  const fourth = (await svc.suggest(summary)).cards.find((c) => c.arguments.title === 'Fourth');
  assert.equal(fourth.status, 'proposed');
  assert.equal(fourth.autoApproveOffered, true);
  assert.equal(mock.calls().length, 3);
  // And it survives a restart either way.
  assert.equal((await service().list()).connections.find((c) => c.id === added.id).autoApprove, false);
});

test('share to Notion / email: a card under the note, run at once only on an "Always allow" app; other kinds refused', async () => {
  const { NOTION_LIKE_TOOLS } = require('../e2e/fixtures/mock-mcp-server');
  mock = await startMockMcpServer({ auth: 'none', tools: NOTION_LIKE_TOOLS });
  const svc = service();
  const notion = svc._stores.connections.add({ name: 'Notion', url: mock.url, kind: 'notion', auth: 'none' });
  await svc.refreshTools(notion.id);
  const other = svc._stores.connections.add({ name: 'Other', url: mock.url, kind: 'custom', auth: 'none' });

  // Not trusted: a proposed card under the note, nothing sent.
  const first = await svc.proposeShare(summary, { target: 'notion', connectionId: notion.id, arguments: { title: 'Release sync', content: 'Ship Friday.' } });
  assert.equal(first.auto, undefined);
  assert.equal(first.card.status, 'proposed');
  assert.equal(first.card.tool, 'notion-create-pages');
  assert.deepEqual((await svc.getCards(summary)).map((c) => c.id), [first.card.id], 'filed under the note');
  assert.deepEqual(mock.calls(), []);

  // Trusted: runs straight away through approve().
  await svc.setAutoApprove(notion.id, true);
  const second = await svc.proposeShare(summary, { target: 'notion', connectionId: notion.id, arguments: { title: 'Release sync', content: 'Ship Friday.' } });
  assert.equal(second.auto, true);
  assert.equal(second.card.status, 'done');
  assert.deepEqual(mock.calls(), [{ name: 'notion-create-pages', args: { pages: [{ properties: { title: 'Release sync' }, content: 'Ship Friday.' }] } }]);

  // The Notion shape is pinned to a Notion connection; placeholders and unknown targets are refused.
  await assert.rejects(svc.proposeShare(summary, { target: 'notion', connectionId: other.id, arguments: { title: 'x' } }), /Connect Notion/);
  await assert.rejects(svc.proposeShare(summary, { target: 'notion', connectionId: notion.id, arguments: { title: 'TBD' } }), /Fill in: title/);
  await assert.rejects(svc.proposeShare(summary, { target: 'linear', arguments: {} }), /Unknown destination/);

  // Email: the built-in draft, proposed (Email is not trusted by default).
  const mail = await svc.proposeShare(summary, { target: 'email', arguments: { subject: 'Release sync', body: 'Ship Friday.' } });
  assert.equal(mail.card.status, 'proposed');
  assert.equal(mail.card.tool, 'draft_email');
});

test('share cards: one per content, kept apart from suggestions, gone when dismissed or the note is deleted', async () => {
  const { svc, state } = await trustedService();
  const { id } = (await svc.list()).connections.find((c) => c.name === 'n8n');
  await svc.setAutoApprove(id, false);
  const send = (body) => svc.proposeShare(summary, { target: 'email', arguments: { subject: 'S'.repeat(250), body } });
  const first = await send('First');
  assert.equal((await send('First')).card.id, first.card.id, 'the same again brings up the waiting card');
  const { card } = await send('Second');
  assert.equal(card.arguments.subject.length, 200);
  assert.deepEqual(card.validationErrors, []);
  assert.deepEqual((await svc.getCards(summary)).map((c) => c.arguments.body), ['First', 'Second'], 'the first may hold edits');
  await svc.dismiss(summary, first.card.id);

  // The run after a note still happens, and neither run drops the card.
  state.proposals = [{ arguments: { title: 'Prep release notes' }, action_item: 1 }];
  assert.equal((await svc.suggest(summary, { auto: true })).skipped, false);
  await svc.suggest(summary);
  assert.deepEqual((await svc.getCards(summary)).map((c) => Boolean(c.share)), [true, false]);

  await svc.dismiss(summary, card.id);
  const file = svc._stores.cardsFile(summary);
  assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /Second/);
  await send('Third');
  removeNoteCards(dir, summary);
  assert.equal(fs.existsSync(file), false);

  await assert.rejects(send('x'.repeat(20001)), { code: 'note-too-long' });
});

test('a share card dismissed, or its note deleted, while suggestions are made does not come back', async () => {
  const { svc, state } = await trustedService();
  const file = svc._stores.cardsFile(summary);
  state.proposals = [];
  for (const gone of ['dismiss', 'forget']) {
    const { card } = await svc.proposeShare(summary, { target: 'email', arguments: { subject: 'S', body: 'Whole note' } });
    let release;
    state.gate = new Promise((resolve) => { release = resolve; });
    const runs = state.runs;
    const run = svc.suggest(summary);
    while (state.runs === runs) await new Promise((resolve) => setImmediate(resolve));
    if (gone === 'dismiss') await svc.dismiss(summary, card.id);
    else { fs.rmSync(summary); removeNoteCards(dir, summary); }
    release();
    await run;
    if (gone === 'dismiss') assert.doesNotMatch(fs.readFileSync(file, 'utf8'), /Whole note/);
    else assert.equal(fs.existsSync(file), false);
  }
});

test('cards that cannot be read just now are not written over', async () => {
  const { svc, state } = await trustedService();
  const { card } = await svc.proposeShare(summary, { target: 'email', arguments: { subject: 'S', body: 'Whole note' } });
  state.proposals = [];
  const file = svc._stores.cardsFile(summary);
  const read = fs.readFileSync;
  let release;
  state.gate = new Promise((resolve) => { release = resolve; });
  const run = svc.suggest(summary);
  while (!state.runs) await new Promise((resolve) => setImmediate(resolve));
  fs.readFileSync = (p, ...rest) => {
    if (p === file) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    return read(p, ...rest);
  };
  try {
    release();
    await assert.rejects(run, { code: 'read-failed' });
    await assert.rejects(svc.dismiss(summary, card.id), { code: 'read-failed' });
  } finally {
    fs.readFileSync = read;
  }
  assert.deepEqual((await svc.getCards(summary)).map((c) => c.id), [card.id]);
});

test('share on an "Always allow" app: a double click sends once', async () => {
  const { NOTION_LIKE_TOOLS } = require('../e2e/fixtures/mock-mcp-server');
  mock = await startMockMcpServer({ auth: 'none', tools: NOTION_LIKE_TOOLS });
  const svc = service();
  const notion = svc._stores.connections.add({ name: 'Notion', url: mock.url, kind: 'notion', auth: 'none' });
  await svc.refreshTools(notion.id);
  assert.equal((await svc.list()).connections.find((c) => c.id === notion.id).takesNotes, true);
  await svc.setAutoApprove(notion.id, true);
  const send = () => svc.proposeShare(summary, { target: 'notion', connectionId: notion.id, arguments: { title: 'Release sync', content: 'Ship.' } });
  const results = await Promise.allSettled([send(), send()]);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected']);
  assert.equal(mock.calls().length, 1);
});

test('share respects the org policy: actions off, or email drafts off', async () => {
  let policy = { actionsEnabled: false, endpointAllowlist: null, managed: true };
  const svc = service({ getPolicy: async () => policy });
  const args = { subject: 'Release sync', body: 'Ship Friday.' };

  await assert.rejects(svc.proposeShare(summary, { target: 'email', arguments: args }), (e) => e.code === 'disabled-by-org');
  assert.deepEqual(await svc.getCards(summary), [], 'nothing filed');

  policy = { actionsEnabled: true, endpointAllowlist: null, managed: true, emailDraftsAllowed: false };
  await assert.rejects(svc.proposeShare(summary, { target: 'email', arguments: args }), (e) => e.code === 'email-not-allowed');
  assert.deepEqual(await svc.getCards(summary), [], 'nothing filed');

  policy = { actionsEnabled: true, endpointAllowlist: null, managed: false, emailDraftsAllowed: true };
  const ok = await svc.proposeShare(summary, { target: 'email', arguments: args });
  assert.equal(ok.card.status, 'proposed');
});

/** A service with one connection on "Always allow", whose proposals the test sets. */
async function trustedService() {
  mock = await startMockMcpServer({ auth: 'bearer', token: 't' });
  const state = { proposals: [], runs: 0, gate: Promise.resolve() };
  const svc = service({
    runSuggest: async (_s, toolsFile) => {
      state.runs += 1;
      const id = JSON.parse(fs.readFileSync(toolsFile, 'utf8')).tools[0].connection_id;
      await state.gate;
      return { success: true, note: NOTE, proposals: state.proposals.map((p) => ({ connection_id: id, tool: 'create_issue', ...p })) };
    },
  });
  const { id } = await svc.addCustom({ name: 'n8n', url: mock.url, auth: 'bearer', token: 't' });
  await svc.setAutoApprove(id, true);
  return { svc, state };
}
const titles = () => mock.calls().map((c) => c.args.title);

test('always allow: overlapping suggestion runs for a note run its action once', async () => {
  const { svc, state } = await trustedService();
  state.proposals = [{ arguments: { title: 'Prep release notes' }, action_item: 1 }];
  const results = await Promise.all([svc.suggest(summary, { auto: true }), svc.suggest(summary), svc.suggest(summary)]);
  assert.equal(state.runs, 1);
  assert.deepEqual(titles(), ['Prep release notes']);
  for (const r of results) assert.deepEqual(r.cards.map((c) => c.status), ['done']);
});

test('a click during a run that is skipped still gets its suggestions', async () => {
  const { svc, state } = await trustedService();
  svc.setAutoSuggest(false);
  state.proposals = [{ arguments: { title: 'Prep release notes' }, action_item: 1 }];
  const [auto, clicked] = await Promise.all([svc.suggest(summary, { auto: true }), svc.suggest(summary)]);
  assert.equal(auto.skipped, true);
  assert.equal(clicked.cards.length, 1);
});

test('always allow: suggesting again asks before repeating an action', async () => {
  const { svc, state } = await trustedService();
  state.proposals = [{ arguments: { title: 'Prep release notes' }, action_item: 1 }];
  await svc.suggest(summary);
  // The model words the same action item differently, and proposes the second twice.
  state.proposals = [
    { arguments: { title: 'Prepare the release notes' }, action_item: 1 },
    { arguments: { title: 'Tell support' }, action_item: 2 },
    { arguments: { title: 'Tell support' }, action_item: 2 },
  ];
  const { cards } = await svc.suggest(summary);
  assert.deepEqual(titles(), ['Prep release notes', 'Tell support']);
  assert.deepEqual(cards.map((c) => c.status), ['done', 'proposed', 'done', 'proposed']);
  // It is still one click away.
  await svc.approve(summary, cards[1].id, cards[1].arguments);
  assert.equal(titles().length, 3);
});

test('always allow: a dismissed action does not run when suggested again', async () => {
  const { svc, state } = await trustedService();
  const { id } = (await svc.list()).connections.find((c) => c.name === 'n8n');
  await svc.setAutoApprove(id, false);
  state.proposals = [{ arguments: { title: 'Prep release notes' }, action_item: 1 }];
  const { cards } = await svc.suggest(summary);
  await svc.dismiss(summary, cards[0].id);
  await svc.setAutoApprove(id, true);
  await svc.suggest(summary);
  assert.deepEqual(titles(), []);
});

test('an action approved while suggestions are being made keeps its card', async () => {
  const { svc, state } = await trustedService();
  const { id } = (await svc.list()).connections.find((c) => c.name === 'n8n');
  await svc.setAutoApprove(id, false);
  state.proposals = [{ arguments: { title: 'Prep release notes' }, action_item: 1 }];
  const { cards } = await svc.suggest(summary);
  let open;
  state.gate = new Promise((resolve) => { open = resolve; });
  const again = svc.suggest(summary);
  await svc.approve(summary, cards[0].id, cards[0].arguments);
  open();
  assert.deepEqual((await again).cards.map((c) => c.status), ['done', 'proposed']);
});

test('an approval that is still being checked when new suggestions arrive goes through', async () => {
  const { svc, state } = await trustedService();
  const { id } = (await svc.list()).connections.find((c) => c.name === 'n8n');
  await svc.setAutoApprove(id, false);
  state.proposals = [{ arguments: { title: 'Prep release notes' }, action_item: 1 }];
  const { cards } = await svc.suggest(summary);
  let approval;
  // Called when the answer of the model is read, right before the cards are written.
  Object.defineProperty(state.proposals[0], 'reason', {
    enumerable: true,
    get: () => { approval ??= svc.approve(summary, cards[0].id, cards[0].arguments); return ''; },
  });
  const again = await svc.suggest(summary);
  await approval;
  assert.deepEqual(titles(), ['Prep release notes']);
  assert.equal(again.cards.length, 2);
});

test('two approvals of one card at the same moment run it once', async () => {
  const { svc, state } = await trustedService();
  const { id } = (await svc.list()).connections.find((c) => c.name === 'n8n');
  await svc.setAutoApprove(id, false);
  state.proposals = [{ arguments: { title: 'Prep release notes' }, action_item: 1 }];
  const { cards } = await svc.suggest(summary);
  const approve = () => svc.approve(summary, cards[0].id, cards[0].arguments);
  const [first, second] = await Promise.allSettled([approve(), approve()]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(second.reason?.code, 'invalid-state');
  assert.deepEqual(titles(), ['Prep release notes']);
});

test('a deleted note takes its action cards along; other notes and the audit log stay', async () => {
  mock = await startMockMcpServer({ auth: 'bearer', token: 't' });
  const svc = service({
    runSuggest: async (_s, toolsFile) => {
      const id = JSON.parse(fs.readFileSync(toolsFile, 'utf8')).tools[0].connection_id;
      return { success: true, note: NOTE, proposals: [{ connection_id: id, tool: 'create_issue', arguments: { title: 'Prep release notes' }, action_item: 1 }] };
    },
  });
  await svc.addCustom({ name: 'n8n', url: mock.url, auth: 'bearer', token: 't' });
  const other = path.join(dir, 'output', 'other_summary.json');
  fs.writeFileSync(other, '{}');
  await svc.suggest(summary);
  await svc.suggest(other);
  const { cardsFile } = svc._stores;
  assert.ok(fs.existsSync(cardsFile(summary)));
  assert.equal(removeNoteCards(dir, summary), true);
  assert.equal(fs.existsSync(cardsFile(summary)), false);
  assert.ok(fs.existsSync(cardsFile(other)), 'another note keeps its cards');
  assert.equal(removeNoteCards(dir, summary), true, 'nothing left is fine');
  assert.equal((await svc.getCards(summary)).length, 0);
});

test('a suggestion still running when its note is deleted writes no cards', async () => {
  mock = await startMockMcpServer({ auth: 'bearer', token: 't' });
  const svc = service({
    runSuggest: async (_s, toolsFile) => {
      const id = JSON.parse(fs.readFileSync(toolsFile, 'utf8')).tools[0].connection_id;
      // The user deletes the note while the model works.
      fs.rmSync(summary);
      removeNoteCards(dir, summary);
      return { success: true, note: NOTE, proposals: [{ connection_id: id, tool: 'create_issue', arguments: { title: 'Prep release notes' }, action_item: 1 }] };
    },
  });
  await svc.addCustom({ name: 'n8n', url: mock.url, auth: 'bearer', token: 't' });
  const result = await svc.suggest(summary);
  assert.equal(result.skipped, true);
  assert.equal(fs.existsSync(svc._stores.cardsFile(summary)), false);
});
