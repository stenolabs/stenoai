'use strict';

/**
 * Suggested actions: the service behind the Connect page's "Turn meetings
 * into actions" section and the action cards under a note.
 *
 *   connections  mcp-connections.js (config) + mcp-secret-store.js (secrets)
 *   auth         bearer / custom header token, or OAuth 2.1 (mcp-oauth.js)
 *   transport    Streamable HTTP (mcp-remote-client.js); a command on this
 *                computer over stdio (mcp-stdio-client.js); or the built-in
 *                Email drafts, which open a mailto: draft (mcp-email.js)
 *   suggestions  the configured summariser provider, via the Python CLI
 *                `suggest-actions` (src/action_suggest.py), given ONLY the
 *                note's summary and action items plus the enabled tools
 *   cards        <userData>/mcp-actions/<hash>.json, one file per note
 *   audit        <userData>/mcp-actions-audit.jsonl (mcp-audit-log.js)
 *
 * Rules this module enforces, whatever the renderer asks for:
 *   - Nothing runs without approve(). The one way round the card is a
 *     connection the user marked "Always allow" (autoApprove): its proposals
 *     go through the same approve() right away, and only when the org policy
 *     allows that, the connection is enabled and allowed, and the arguments
 *     validate; anything else still gets a card (see autoRunnable()), and so
 *     does an action already dealt with (see alreadyHandled()).
 *   - approve() sends exactly the arguments it is given, after validating
 *     them against the tool's schema, to a tool the enabled connection
 *     actually listed. Dismiss sends nothing.
 *   - The org adapter's policy (actions disabled / endpoint allowlist /
 *     local commands / email drafts) is checked before every call, not only
 *     when the UI renders.
 *   - Tokens never reach logs, errors, the renderer or a child process.
 *   - A local command runs only as the user saved it, after a native
 *     confirmation in the main process (confirmLocalCommand); suggestions
 *     and chat choose a tool and its arguments, never what is executed.
 *
 * Electron-free: everything with side effects is injected, so the whole flow
 * runs under node --test against the mock MCP server (mcp-actions.test.js).
 */

const { isDeepStrictEqual } = require('node:util');
const crypto = require('node:crypto');
const nodeFs = require('node:fs');
const nodePath = require('node:path');

const oauth = require('./mcp-oauth');
const remote = require('./mcp-remote-client');
const { createConnectionsStore, normalizeEndpointUrl, normalizeHeaderName, normalizeLocalCommand, cleanName } = require('./mcp-connections');
const email = require('./mcp-email');
const { createStdioPool } = require('./mcp-stdio-client');
const { createSecretStore } = require('./mcp-secret-store');
const { createAuditLog } = require('./mcp-audit-log');
const { connectorById, publicCatalogue } = require('./mcp-connectors');
const { validateArguments, compactSchema } = require('./mcp-schema');
const { startLoopback: defaultStartLoopback } = require('./mcp-oauth-loopback');
const { redactCredentials } = require('./diagnostics-filter');
const { checkProposal, placeholderArguments, noteText } = require('./mcp-proposals');
const simpleActions = require('./mcp-simple-actions');

const MAX_PROPOSALS = 5;
const MAX_PROMPT_TOOLS = 60;
const MAX_TOKEN_LENGTH = 8192;
const MCP_PROTOCOL_PROBE_VERSION = '2025-06-18';
const SIMPLE_ACTIONS_TTL_MS = 10 * 60 * 1000;
const SHARE_TITLE_MAX = 200; // the create_page schema's limit (mcp-simple-actions.js)

/** A string cut to `max` characters, with an ellipsis and never half a character. */
function clip(value, max) {
  if (typeof value !== 'string' || value.length <= max) return value;
  return `${value.slice(0, max - 1).replace(/[\ud800-\udbff]$/, '').trimEnd()}…`;
}

class ActionError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = 'ActionError';
    this.code = code;
  }
}

function isValidToken(token) {
  return typeof token === 'string' && token.length > 0 && token.length <= MAX_TOKEN_LENGTH && /^[\x20-\x7e]+$/.test(token);
}

function originOf(url) {
  return new URL(url).origin;
}

function allowedByList(url, allowlist) {
  if (!Array.isArray(allowlist)) return true;
  let target;
  try {
    target = new URL(url);
  } catch {
    return false;
  }
  return allowlist.some((entry) => {
    if (typeof entry !== 'string' || !entry) return false;
    try {
      const e = new URL(entry);
      if (e.origin !== target.origin) return false;
      const prefix = e.pathname.replace(/\/+$/, '');
      return !prefix || target.pathname === prefix || target.pathname.startsWith(`${prefix}/`);
    } catch {
      return false;
    }
  });
}

/** 'http' (a URL endpoint), 'stdio' (a command on this computer) or 'builtin' (Email drafts). */
function transportOf(c) {
  if (c?.transport === 'stdio' || c?.transport === 'builtin') return c.transport;
  return 'http';
}

/** Where a connection runs: a local command and Email drafts never leave this computer. */
function localityOf(c) {
  if (transportOf(c) !== 'http') return 'device';
  return normalizeEndpointUrl(c.url)?.locality || 'internet';
}

/** The URL origin of an HTTP endpoint; null for a local command or Email drafts. */
function connectionOrigin(c) {
  if (transportOf(c) !== 'http') return null;
  return normalizeEndpointUrl(c.url)?.origin || null;
}

/** For logs and the audit line: an origin, never a command line or an address. */
function logLabel(c) {
  const transport = transportOf(c);
  if (transport === 'stdio') return 'local server';
  if (transport === 'builtin') return c.kind;
  return connectionOrigin(c) || 'endpoint';
}

/**
 * Whether the org policy allows this connection: the endpoint allowlist for
 * URLs; for a local command, localCommandsAllowed (off by default once an org
 * restricts endpoints); for Email drafts, emailDraftsAllowed.
 */
function connectionAllowed(c, policy) {
  const transport = transportOf(c);
  if (transport === 'builtin') return policy.emailDraftsAllowed !== false;
  if (transport === 'stdio') return policy.localCommandsAllowed !== false;
  return allowedByList(c.url, policy.endpointAllowlist);
}

/** How a local command reads in the UI: the command and its arguments, bounded. */
function commandLine(c) {
  const text = [c.command, ...(Array.isArray(c.args) ? c.args : [])].map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ');
  return text.length > 300 ? `${text.slice(0, 299)}…` : text;
}

/** Public view of a connection for the renderer: no secrets, a locality, the policy verdict. */
function publicConnection(c, policy) {
  const transport = transportOf(c);
  return {
    id: c.id,
    name: c.name,
    url: c.url || '',
    origin: connectionOrigin(c),
    locality: localityOf(c),
    kind: c.kind,
    transport,
    builtin: transport === 'builtin',
    ...(transport === 'stdio' ? { command: commandLine(c), envKeys: Array.isArray(c.envKeys) ? c.envKeys : [] } : {}),
    auth: c.auth,
    headerName: c.headerName || null,
    enabled: c.enabled === true,
    autoApprove: c.autoApprove === true,
    account: c.account || null,
    status: c.status || 'ok',
    tools: (c.tools || []).map((t) => ({ name: t.name, title: t.title || null, description: t.description || '', readOnly: t.readOnly === true })),
    toolsFetchedAt: c.toolsFetchedAt || null,
    blockedByPolicy: !connectionAllowed(c, policy),
    ...(c.kind === 'notion' ? { takesNotes: Boolean(simpleActions.notionPageTool(c.tools)) } : {}),
  };
}

const LOCAL_ERROR_CODES = new Set(['command-not-found', 'local-timeout', 'local-exited', 'local-failed']);

function createActionsService({
  userDataDir,
  safeStorage,
  fetch: fetchImpl,
  openAuthorizeUrl,
  runSuggest,
  getPolicy = async () => ({ actionsEnabled: true, endpointAllowlist: null, managed: false }),
  log = () => {},
  now = () => Date.now(),
  createClient,
  createTransport,
  startLoopback = defaultStartLoopback,
  clientInfo = { name: 'Steno', version: '0' },
  clientMetadataUrl = oauth.CLIENT_METADATA_URL,
  fs = nodeFs,
  path = nodePath,
  oauthTimeoutMs,
  // Email drafts: open a mailto: URL (validated again by the caller) and
  // put a long body on the clipboard.
  openMailto = async () => { throw new Error('openMailto not configured'); },
  writeClipboard = null,
  // Local command servers: a native confirmation of exactly what will run,
  // before it is saved. Absent means local commands cannot be added.
  confirmLocalCommand = null,
  stdioPool = null,
}) {
  const connections = createConnectionsStore({ file: path.join(userDataDir, 'mcp-connections.json'), fs, path, now });
  const local = stdioPool || createStdioPool({ clientInfo, log });
  const secrets = createSecretStore({ dir: path.join(userDataDir, 'mcp-credentials'), safeStorage, fs, path });
  const audit = createAuditLog({ file: path.join(userDataDir, 'mcp-actions-audit.jsonl'), fs, path, now: () => new Date(now()) });
  const cardsDir = path.join(userDataDir, 'mcp-actions');
  const tokenManagers = new Map();
  const running = new Set();
  /** Suggestion runs in progress, by the note's cards file. */
  const suggesting = new Map();
  const sharing = new Set(); // note + connection of each "Send to" under way
  const simpleCache = new Map(); // connection id -> { key, at, actions }
  let activeAuth = null;

  const secretKey = (id) => `conn:${id}`;
  const registrationKey = (issuer) => `dcr:${issuer}`;

  // Registrations a server rejected that could not be deleted: not offered
  // again in this run, so the next sign-in registers anew.
  const rejectedClients = new Set();
  const rejectedKey = (issuer, clientId) => `${issuer}\u0000${clientId}`;
  const registrations = {
    get: async (issuer) => {
      const cached = secrets.load(registrationKey(issuer), originOf(issuer));
      return cached && rejectedClients.has(rejectedKey(issuer, cached.client_id)) ? null : cached;
    },
    save: async (issuer, record) => secrets.save(registrationKey(issuer), originOf(issuer), record),
    remove: async (issuer) => secrets.remove(registrationKey(issuer)),
  };

  /**
   * The server answered invalid_client: it has forgotten the client Steno
   * registered with it (deleted, expired, server reset). Drop that stored
   * registration so the next sign-in registers again instead of reusing a
   * client id the server rejects every time. Only the registration for this
   * client id goes; a newer one saved meanwhile stays.
   */
  async function forgetRejectedRegistration(e, issuer, clientId) {
    if (e?.oauthError !== 'invalid_client') return;
    await forgetRegistration(issuer, clientId);
  }

  async function forgetRegistration(issuer, clientId) {
    if (!issuer || !clientId) return;
    try {
      // Compared and deleted in one go, with no await between: a sign-in
      // that saves a new registration meanwhile keeps it.
      const cached = secrets.load(registrationKey(issuer), originOf(issuer));
      if (cached?.client_id !== clientId) return;
      if (secrets.remove(registrationKey(issuer))) {
        log(`[actions] ${originOf(issuer)} no longer knows the registered client; it registers again at the next sign-in`);
        return;
      }
    } catch (_) { /* below */ }
    rejectedClients.add(rejectedKey(issuer, clientId));
    log(`[actions] ${originOf(issuer)} no longer knows the registered client, which could not be deleted; it is not used again`);
  }

  // ── policy ────────────────────────────────────────────────────────────
  async function policy() {
    try {
      const p = await getPolicy();
      const endpointAllowlist = Array.isArray(p?.endpointAllowlist) ? p.endpointAllowlist : null;
      return {
        actionsEnabled: p?.actionsEnabled !== false,
        endpointAllowlist,
        // An org that restricts endpoints has not allowed arbitrary local
        // programs either, unless it says so.
        localCommandsAllowed: p?.localCommandsAllowed === true || (p?.localCommandsAllowed !== false && !endpointAllowlist),
        emailDraftsAllowed: p?.emailDraftsAllowed !== false,
        // "Always allow" per app: on unless a managed org turns it off.
        autoApproveAllowed: p?.autoApproveAllowed !== false,
        managed: p?.managed === true,
        reason: p?.reason || null,
      };
    } catch (_) {
      // getPolicy is expected to fail closed itself; this is the backstop.
      return {
        actionsEnabled: false, endpointAllowlist: [], localCommandsAllowed: false, emailDraftsAllowed: false, autoApproveAllowed: false, managed: true, reason: 'policy-unavailable',
      };
    }
  }

  function notAllowedError(connection) {
    const transport = transportOf(connection);
    if (transport === 'stdio') return new ActionError('local-not-allowed', 'Your organisation does not allow local commands');
    if (transport === 'builtin') return new ActionError('email-not-allowed', 'Your organisation has turned off email drafts');
    return new ActionError('endpoint-not-allowed', 'Your organisation does not allow this endpoint');
  }

  /** Policy check before any call. `target`: a connection, or a URL about to be added. */
  async function assertAllowed(target) {
    const p = await policy();
    if (!p.actionsEnabled) throw new ActionError('disabled-by-org', 'Your organisation has turned off actions');
    if (!target) return p;
    const connection = typeof target === 'string' ? { url: target } : target;
    if (!connectionAllowed(connection, p)) throw notAllowedError(connection);
    return p;
  }

  // ── built-in Email drafts ─────────────────────────────────────────────
  // Not stored as a connection: always present, on unless the user (or the
  // org) turned it off. It has one tool, draft_email, run locally on Approve.
  function emailConnection() {
    return {
      id: email.EMAIL_CONNECTION_ID,
      name: 'Email',
      url: null,
      transport: 'builtin',
      kind: email.EMAIL_KIND,
      auth: 'none',
      enabled: connections.getBuiltinEnabled(email.EMAIL_KIND),
      autoApprove: connections.getBuiltinAutoApprove(email.EMAIL_KIND),
      status: 'ok',
      account: null,
      tools: [email.EMAIL_TOOL],
      toolsFetchedAt: 1,
    };
  }

  function getConnection(id) {
    return id === email.EMAIL_CONNECTION_ID ? emailConnection() : connections.get(id);
  }

  function allConnections() {
    return [...connections.list(), emailConnection()];
  }

  // ── local command servers ─────────────────────────────────────────────
  const localSecretOrigin = (connection) => `local:${connection.id}`;

  function stdioSpec(connection) {
    const saved = secrets.load(secretKey(connection.id), localSecretOrigin(connection));
    const env = saved && saved.type === 'env' && saved.env && typeof saved.env === 'object' ? saved.env : {};
    if ((connection.envKeys || []).some((k) => typeof env[k] !== 'string')) {
      throw new ActionError('needs-auth', 'The environment variables for this command are missing');
    }
    return { id: connection.id, command: connection.command, args: connection.args || [], env };
  }

  /** tools/list on any transport. */
  async function listToolsOf(connection) {
    const transport = transportOf(connection);
    if (transport === 'builtin') return connection.tools;
    if (transport === 'stdio') return local.listTools(stdioSpec(connection));
    return remote.listTools(clientOptions(connection));
  }

  /** One tool call on any transport: { isError, link, text, clipboard? }. */
  async function callToolOf(connection, name, args) {
    const transport = transportOf(connection);
    if (transport === 'builtin') {
      if (name !== email.EMAIL_TOOL_NAME) throw new ActionError('tool-unavailable', 'Unknown action');
      try {
        return await email.runDraftEmail(args, { openMailto, writeClipboard });
      } catch (e) {
        if (e instanceof email.EmailDraftError) throw new ActionError('invalid-arguments', 'Check the email addresses');
        throw new ActionError('mail-app-failed', 'Could not open your mail app');
      }
    }
    if (transport === 'stdio') return local.callTool(stdioSpec(connection), name, args);
    return remote.callTool(clientOptions(connection), name, args);
  }

  // ── auth ──────────────────────────────────────────────────────────────
  function tokenManagerFor(connection) {
    let tm = tokenManagers.get(connection.id);
    if (tm && tm.url === connection.url) return tm;
    const origin = originOf(connection.url);
    tm = new oauth.TokenManager({
      load: async () => {
        const v = secrets.load(secretKey(connection.id), origin);
        return v && v.type === 'oauth' ? v : null;
      },
      save: async (record) => secrets.save(secretKey(connection.id), origin, { ...record, type: 'oauth' }),
      fetch: fetchImpl,
      now,
    });
    tm.url = connection.url;
    tokenManagers.set(connection.id, tm);
    return tm;
  }

  function markNeedsReauth(connection, e) {
    const record = secrets.load(secretKey(connection.id), originOf(connection.url));
    // A refresh that failed for a client this connection no longer signs in
    // as: a newer sign-in replaced it meanwhile and the connection is fine.
    if (e?.clientId && record?.client?.client_id && record.client.client_id !== e.clientId) {
      return forgetRejectedRegistration(e, String(e.issuer || '').replace(/\/$/, ''), e.clientId);
    }
    connections.update(connection.id, { status: 'needs-auth' });
    // The client of the request that failed, not whatever is stored now: a
    // sign-in may have saved a new one while that request ran. Registrations
    // are kept under the issuer the resource named, which need not be spelt
    // like the authorization server's own.
    if (e?.oauthError !== 'invalid_client') return undefined;
    // A record saved before registrationIssuer existed: the issuer as the
    // resource names it is the authorization server's without a trailing slash.
    const issuer = record?.client?.client_id === e.clientId && record?.registrationIssuer
      ? record.registrationIssuer
      : String(e.issuer || '').replace(/\/$/, '');
    return forgetRejectedRegistration(e, issuer, e.clientId);
  }

  /** { authProvider?, headers } for one connection. Throws if its secret is gone. */
  function authFor(connection) {
    const origin = originOf(connection.url);
    if (connection.auth === 'none') return { headers: {} };
    if (connection.auth === 'bearer' || connection.auth === 'header') {
      const secret = secrets.load(secretKey(connection.id), origin);
      if (!secret || !isValidToken(secret.token)) throw new ActionError('needs-auth', 'The token for this connection is missing');
      if (connection.auth === 'bearer') return { authProvider: { token: async () => secret.token }, headers: {} };
      return { headers: { [connection.headerName]: secret.token } };
    }
    const tm = tokenManagerFor(connection);
    let last = null;
    return {
      headers: {},
      authProvider: {
        token: async () => {
          try {
            last = await tm.accessToken();
            return last;
          } catch (e) {
            if (e instanceof oauth.ReauthRequiredError) await markNeedsReauth(connection, e);
            throw e;
          }
        },
        onUnauthorized: async () => {
          try {
            await tm.refresh(last);
          } catch (e) {
            if (e instanceof oauth.ReauthRequiredError) await markNeedsReauth(connection, e);
            throw e;
          }
        },
      },
    };
  }

  function clientOptions(connection) {
    const auth = authFor(connection);
    return {
      url: connection.url,
      ...auth,
      fetch: fetchImpl,
      clientInfo,
      ...(createClient ? { createClient } : {}),
      ...(createTransport ? { createTransport } : {}),
    };
  }

  function classifyError(e) {
    const name = e?.constructor?.name || e?.name || '';
    if (e instanceof oauth.ReauthRequiredError || name === 'UnauthorizedError' || e?.code === 'needs-auth' || /\b401\b/.test(String(e?.message))) {
      return 'needs-auth';
    }
    if (e instanceof ActionError) return e.code;
    if (typeof e?.code === 'string' && LOCAL_ERROR_CODES.has(e.code)) return e.code;
    return 'error';
  }

  // ── connections ───────────────────────────────────────────────────────
  async function list() {
    const p = await policy();
    return {
      connections: allConnections().map((c) => publicConnection(c, p)),
      connectors: publicCatalogue(),
      autoSuggest: connections.getAutoSuggest(),
      policy: {
        actionsEnabled: p.actionsEnabled,
        managed: p.managed,
        endpointAllowlist: p.endpointAllowlist,
        localCommandsAllowed: p.localCommandsAllowed,
        emailDraftsAllowed: p.emailDraftsAllowed,
        autoApproveAllowed: p.autoApproveAllowed,
        reason: p.reason,
      },
      secureStorage: secrets.available(),
    };
  }

  async function refreshTools(id) {
    const connection = getConnection(id);
    if (!connection) throw new ActionError('not-found', 'Connection not found');
    if (transportOf(connection) === 'builtin') return publicConnection(connection, await policy());
    await assertAllowed(connection);
    try {
      const tools = await listToolsOf(connection);
      connections.update(id, { tools, toolsFetchedAt: now(), status: 'ok', lastError: null });
      log(`[actions] ${logLabel(connection)} listed ${tools.length} tools`);
    } catch (e) {
      const status = classifyError(e);
      connections.update(id, { status: status === 'needs-auth' ? 'needs-auth' : 'error', lastError: status });
      log(`[actions] ${logLabel(connection)} tools/list failed (${status})`);
      const message = status === 'needs-auth' ? 'Sign in again to use this connection'
        : transportOf(connection) === 'stdio' ? 'Could not start this command' : 'Could not reach this endpoint';
      throw new ActionError(status, message);
    }
    return publicConnection(connections.get(id), await policy());
  }

  /**
   * Add a command that runs on this computer as an MCP server over stdio.
   * The user confirms exactly what will run in a native dialog first; the
   * environment values are stored encrypted, like tokens.
   */
  async function addLocal({ name, command, args, env } = {}) {
    let spec;
    try {
      spec = normalizeLocalCommand({ command, args, env });
    } catch (e) {
      if (e.code === 'env-not-allowed') {
        // Validated here, in main, whatever the renderer checked: these
        // variables make a runtime load or run code of their own.
        const err = new ActionError('env-not-allowed', `${e.variable} cannot be set for a local server`);
        err.variable = e.variable;
        throw err;
      }
      throw new ActionError(e.code || 'invalid-command', 'Check the command');
    }
    const p = await assertAllowed();
    if (!p.localCommandsAllowed) throw new ActionError('local-not-allowed', 'Your organisation does not allow local commands');
    const envKeys = Object.keys(spec.env);
    if (envKeys.length && !secrets.available()) throw new ActionError('secure-storage', 'Could not store the variables securely');
    if (typeof confirmLocalCommand !== 'function') throw new ActionError('local-not-allowed', 'Local commands are not available');
    // The dialog shows the same cleaned name the connection will carry, and
    // the variable values, not only their names (local-command-confirm.js).
    const shownName = cleanName(name, '');
    const confirmed = await confirmLocalCommand({ name: shownName, command: spec.command, args: spec.args, envKeys, env: spec.env });
    if (confirmed !== true) throw new ActionError('not-confirmed', 'Not added');
    const connection = connections.addLocal({ name: shownName, command: spec.command, args: spec.args, envKeys });
    if (envKeys.length) {
      try {
        secrets.save(secretKey(connection.id), localSecretOrigin(connection), { type: 'env', env: spec.env });
      } catch (_) {
        connections.remove(connection.id);
        throw new ActionError('secure-storage', 'Could not store the variables securely');
      }
    }
    log('[actions] local server added');
    try {
      return await refreshTools(connection.id);
    } catch (_) {
      // Kept, so the user can see the problem and retry or remove it.
      return publicConnection(connections.get(connection.id), await policy());
    }
  }

  /** Add a custom endpoint (bearer / header / none) and list its tools. */
  async function addCustom({ name, url, auth, headerName, token }) {
    const endpoint = normalizeEndpointUrl(url);
    if (!endpoint) throw new ActionError('invalid-url', 'Enter an https URL, or http on this computer or your network');
    if (!['none', 'bearer', 'header', 'oauth'].includes(auth)) throw new ActionError('invalid-auth', 'Choose how to sign in');
    if ((auth === 'bearer' || auth === 'header') && !isValidToken(token)) throw new ActionError('invalid-token', 'Enter the token');
    if (auth === 'header' && !normalizeHeaderName(headerName)) throw new ActionError('invalid-header', 'Enter a valid header name');
    await assertAllowed(endpoint.url);
    const connection = connections.add({ name, url: endpoint.url, kind: 'custom', auth, headerName });
    try {
      if (auth === 'bearer' || auth === 'header') {
        secrets.save(secretKey(connection.id), endpoint.origin, { type: auth, token });
      }
    } catch (e) {
      connections.remove(connection.id);
      throw new ActionError('secure-storage', 'Could not store the token securely');
    }
    if (auth === 'oauth') return authorize(connection.id);
    try {
      return await refreshTools(connection.id);
    } catch (e) {
      // Keep the connection so the user can see the problem and retry or remove it.
      return publicConnection(connections.get(connection.id), await policy());
    }
  }

  async function connectConnector(connectorId) {
    const connector = connectorById(connectorId);
    if (!connector) throw new ActionError('not-found', 'Unknown connector');
    if (connector.status !== 'available' && !connector.staticClient) {
      throw new ActionError('needs-registration', 'This connector is not available yet');
    }
    await assertAllowed(connector.url);
    const existing = connections.list().find((c) => c.kind === connector.id);
    if (existing) return authorize(existing.id);
    const connection = connections.add({ name: connector.name, url: connector.url, kind: connector.id, auth: 'oauth' });
    connections.update(connection.id, { status: 'needs-auth' });
    try {
      return await authorize(connection.id);
    } catch (e) {
      remove(connection.id);
      throw e;
    }
  }

  async function probe(url) {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        'mcp-protocol-version': MCP_PROTOCOL_PROBE_VERSION,
      },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 0, method: 'initialize',
        params: { protocolVersion: MCP_PROTOCOL_PROBE_VERSION, capabilities: {}, clientInfo },
      }),
    });
    try { await res.body?.cancel?.(); } catch (_) {}
    return { status: res.status, challenge: oauth.parseWwwAuthenticate(res.headers.get('www-authenticate')) };
  }

  function cancelAuthorize() {
    if (!activeAuth) return false;
    activeAuth.close();
    activeAuth = null;
    return true;
  }

  /** OAuth 2.1 sign-in for an existing OAuth connection. Resolves the public connection. */
  async function authorize(id) {
    const connection = connections.get(id);
    if (!connection) throw new ActionError('not-found', 'Connection not found');
    if (connection.auth !== 'oauth') throw new ActionError('invalid-auth', 'This connection does not use sign-in');
    await assertAllowed(connection.url);
    cancelAuthorize();
    const serverUrl = new URL(connection.url);
    const allowLoopbackHttp = serverUrl.protocol === 'http:' && oauth.isLoopbackHost(serverUrl.hostname);
    const vendor = connectorById(connection.kind);

    let flow;
    let dcrIssuer = null;
    let reusedClient = null;
    try {
      const { challenge } = await probe(connection.url);
      const pr = await oauth.discoverProtectedResource({ serverUrl: connection.url, fetch: fetchImpl, challenge, allowLoopbackHttp });
      const asMeta = await oauth.discoverAuthServer({ issuer: pr.issuer, fetch: fetchImpl, allowLoopbackHttp });
      const cached = vendor?.noDcrCache ? null : await registrations.get(pr.issuer);
      let preferredPort = 0;
      try {
        if (cached?.redirect_uri) preferredPort = Number(new URL(cached.redirect_uri).port) || 0;
      } catch (_) { /* ignore */ }
      const state = oauth.randomState();
      flow = await startLoopback({ state, preferredPort, ...(oauthTimeoutMs ? { timeoutMs: oauthTimeoutMs } : {}) });
      activeAuth = flow;
      const previous = secrets.load(secretKey(id), originOf(connection.url));
      const scope = [pr.scope, previous?.tokens?.scope]
        .filter(Boolean).join(' ').split(/\s+/).filter((s, i, all) => s && all.indexOf(s) === i).join(' ');
      const client = await oauth.chooseClient({
        asMeta, issuer: pr.issuer, redirectUri: flow.redirectUri, scope, fetch: fetchImpl, registrations, vendor, clientMetadataUrl,
      });
      if (client.method === 'dcr') {
        dcrIssuer = pr.issuer;
        if (client.reused) reusedClient = client;
      }
      const pkce = oauth.pkcePair();
      const authorizeUrl = oauth.buildAuthorizeUrl({
        asMeta, client, redirectUri: flow.redirectUri, state, challenge: pkce.challenge, scope, resource: pr.resource,
      });
      await openAuthorizeUrl(authorizeUrl);
      const { code } = await flow.result;
      let tokens;
      try {
        tokens = await oauth.exchangeCode({
          fetch: fetchImpl, asMeta, client, code, verifier: pkce.verifier, redirectUri: flow.redirectUri, resource: pr.resource, now: now(),
        });
      } catch (e) {
        await forgetRejectedRegistration(e, pr.issuer, e?.clientId);
        throw e;
      }
      secrets.save(secretKey(id), originOf(connection.url), {
        type: 'oauth',
        tokens,
        // A public client's id is enough; a confidential client's secret stays in this envelope.
        client: { client_id: client.client_id, client_secret: client.client_secret, token_endpoint_auth_method: client.token_endpoint_auth_method },
        asMeta: { issuer: asMeta.issuer, token_endpoint: asMeta.token_endpoint, authorization_endpoint: asMeta.authorization_endpoint },
        resource: pr.resource,
        // Where a dynamic registration of this client is kept, to drop it once
        // the server no longer knows the client.
        ...(client.method === 'dcr' ? { registrationIssuer: pr.issuer } : {}),
      });
      tokenManagers.delete(id);
      connections.update(id, { status: 'ok', lastError: null });
      log(`[actions] ${originOf(connection.url)} signed in (${client.method})`);
    } catch (e) {
      const code = e?.code || 'error';
      const provider = e?.providerError
        ? ` provider=${e.providerError}${e.providerDescription ? ` "${redactProviderText(e.providerDescription)}"` : ''}`
        : '';
      log(`[actions] ${originOf(connection.url)} sign-in failed (${code})${provider}`);
      connections.update(id, { status: 'needs-auth' });
      // A server that forgot the client usually shows an error page and never
      // comes back to Steno. A sign-in with a stored registration that did not
      // come back, or that the server refused as unknown, registers anew next
      // time; the worst case is one spare registration.
      if (reusedClient && (code === 'timeout' || code === 'cancelled'
        || e?.providerError === 'invalid_client' || e?.providerError === 'unauthorized_client')) {
        await forgetRegistration(dcrIssuer, reusedClient.client_id);
      }
      if (e instanceof ActionError) throw e;
      const mapped = authorizeFailureCode(connection.kind, e);
      if (mapped) throw new ActionError(mapped, 'Sign-in did not complete');
      throw new ActionError(code === 'cancelled' || code === 'timeout' || code === 'denied' ? code : (e instanceof oauth.OAuthFlowError ? code : 'auth-failed'),
        code === 'needs-registration' ? 'This service needs Steno to be registered with it first' : 'Sign-in did not complete');
    } finally {
      if (flow && activeAuth === flow) activeAuth = null;
      if (flow) flow.close();
    }
    try {
      return await refreshTools(id);
    } catch (_) {
      return publicConnection(connections.get(id), await policy());
    }
  }

  async function setEnabled(id, enabled) {
    if (id === email.EMAIL_CONNECTION_ID) {
      connections.setBuiltinEnabled(email.EMAIL_KIND, enabled === true);
      return publicConnection(emailConnection(), await policy());
    }
    const c = connections.update(id, { enabled: enabled === true });
    if (!c) throw new ActionError('not-found', 'Connection not found');
    if (!c.enabled && transportOf(c) === 'stdio') local.stop(id);
    return publicConnection(c, await policy());
  }

  /**
   * "Always allow" for one app: its actions run without a card from now on
   * (autoRunnable decides each time). Turning it on is refused while the org
   * policy forbids it, so a managed org's setting cannot be undone from the
   * renderer; turning it off always works.
   */
  async function setAutoApprove(id, value) {
    const on = value === true;
    if (on) {
      const p = await policy();
      if (!p.actionsEnabled) throw new ActionError('disabled-by-org', 'Your organisation has turned off actions');
      if (!p.autoApproveAllowed) throw new ActionError('auto-approve-not-allowed', 'Your organisation requires approving each action');
    }
    if (id === email.EMAIL_CONNECTION_ID) {
      connections.setBuiltinAutoApprove(email.EMAIL_KIND, on);
      return publicConnection(emailConnection(), await policy());
    }
    const c = connections.update(id, { autoApprove: on });
    if (!c) throw new ActionError('not-found', 'Connection not found');
    log(`[actions] ${logLabel(c)} always allow ${on ? 'on' : 'off'}`);
    return publicConnection(c, await policy());
  }

  /**
   * Whether a proposal on this connection may run without a card: the user
   * chose "Always allow" for it, the org allows that, the connection is on
   * and allowed, and the card has no validation problems. Destructive tools
   * never reach a card in the first place.
   */
  function autoRunnable(connection, card, p) {
    return Boolean(connection)
      && connection.autoApprove === true
      && connection.enabled === true
      && p.actionsEnabled
      && p.autoApproveAllowed !== false
      && connectionAllowed(connection, p)
      && (!Array.isArray(card.validationErrors) || card.validationErrors.length === 0);
  }

  function remove(id) {
    if (id === email.EMAIL_CONNECTION_ID) throw new ActionError('invalid-state', 'Turn Email drafts off instead');
    tokenManagers.delete(id);
    local.stop(id);
    secrets.remove(secretKey(id));
    return connections.remove(id);
  }

  /** App quit: stop every local server now. */
  function shutdown() {
    local.stopAll({ sync: true });
  }

  function setAutoSuggest(value) {
    return connections.setAutoSuggest(value === true);
  }

  // ── cards ─────────────────────────────────────────────────────────────
  function cardsFile(summaryPath) {
    return noteCardsFile(userDataDir, summaryPath, path);
  }

  /** `strict`: a file that is there but cannot be read now is an error, not an empty list to write back. */
  function readCards(summaryPath, { strict = false } = {}) {
    let raw;
    try {
      raw = fs.readFileSync(cardsFile(summaryPath), 'utf8');
    } catch (e) {
      if (strict && e.code !== 'ENOENT') throw new ActionError('read-failed', 'The saved actions could not be read');
      return [];
    }
    try {
      const data = JSON.parse(raw);
      return Array.isArray(data.cards) ? data.cards : [];
    } catch (_) {
      return [];
    }
  }

  function writeCards(summaryPath, cards) {
    fs.mkdirSync(cardsDir, { recursive: true });
    const file = cardsFile(summaryPath);
    const tmp = `${file}.${process.pid}.${crypto.randomUUID()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, note: path.basename(summaryPath), cards }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  }

  function enrichCard(card, p) {
    const connection = getConnection(card.connectionId);
    const tool = connection?.tools?.find((t) => t.name === card.tool) || null;
    // A simple action's card edits the flat fields; card.tool is the vendor
    // tool it translates to, and sendTemplate is how (see mcp-simple-actions.js).
    const simple = card.simple && typeof card.simple === 'object' ? card.simple : null;
    return {
      ...card,
      connectionName: connection?.name || card.connectionName,
      connectionAvailable: Boolean(connection && connection.enabled && tool && connectionAllowed(connection, p)),
      connectionKind: connection?.kind || null,
      origin: connection ? connectionOrigin(connection) : null,
      locality: connection ? localityOf(connection) : null,
      inputSchema: simple ? simple.schema : tool?.inputSchema || null,
      toolTitle: simple ? simple.title : tool?.title || null,
      toolDescription: simple ? simple.description || null : tool?.description || null,
      sendTemplate: simple ? simple.template : null,
      // "Always allow for <app>" is offered until the user chooses it, and never where the org forbids it.
      autoApproveOffered: Boolean(connection) && connection.autoApprove !== true && p.actionsEnabled && p.autoApproveAllowed !== false,
      autoApproved: card.autoApproved === true,
    };
  }

  /**
   * Run the fresh proposals of connections marked "Always allow", each
   * through approve() (same checks, same audit line, marked autoApproved). A
   * run that cannot happen (connection gone, tool missing) leaves its card
   * proposed, so the user still sees it.
   */
  async function autoRun(key, cards, p) {
    for (const card of cards) {
      if (card.status !== 'proposed' || !autoRunnable(getConnection(card.connectionId), card, p)) continue;
      try {
        await approve(key, card.id, card.arguments, { auto: true });
      } catch (e) {
        log(`[actions] auto-run skipped (${e?.code || e?.name || 'error'})`);
      }
    }
  }

  async function getCards(summaryPath) {
    const p = await policy();
    return readCards(summaryPath).map((c) => enrichCard(c, p));
  }

  function usableConnections(p) {
    return allConnections().filter((c) => c.enabled && c.status !== 'needs-auth'
      && connectionAllowed(c, p) && (c.tools || []).length > 0);
  }

  /**
   * Tool catalogue for the model: write-capable tools of enabled, allowed
   * connections. Tools the server marks destructive (delete, overwrite) are
   * never suggested.
   */
  function toolCatalogue(p) {
    const out = [];
    for (const c of usableConnections(p)) {
      for (const t of c.tools) {
        if (t.readOnly || t.destructive) continue;
        out.push({
          connection_id: c.id,
          connection_name: c.name,
          tool: t.name,
          description: (t.description || t.title || '').slice(0, 400),
          input_schema: compactSchema(t.inputSchema),
        });
        if (out.length >= MAX_PROMPT_TOOLS) return out;
      }
    }
    return out;
  }

  /** Run a vendor read tool for a simple action's prefetch; resolves the result text. */
  async function prefetchRead(connection, name, args) {
    await assertAllowed(connection.url);
    const res = await remote.callTool(clientOptions(connection), name, args);
    if (res.isError) {
      const err = new Error('prefetch failed');
      err.code = 'tool-error';
      throw err;
    }
    return res.text;
  }

  /**
   * The simple actions of one connection (mcp-simple-actions.js), prefetched
   * values included, cached for a few minutes per tools list. [] for an
   * unknown kind or when the vendor tool is missing: the generic path then.
   */
  async function simpleActionsOf(connection) {
    if (!simpleActions.hasSimpleActions(connection.kind)) return [];
    const key = `${connection.toolsFetchedAt || 0}:${(connection.tools || []).length}`;
    const hit = simpleCache.get(connection.id);
    if (hit && hit.key === key && now() - hit.at < SIMPLE_ACTIONS_TTL_MS) return hit.actions;
    const actions = await simpleActions.buildSimpleActions({
      kind: connection.kind,
      tools: connection.tools,
      read: (name, args) => prefetchRead(connection, name, args),
      log,
    });
    simpleCache.set(connection.id, { key, at: now(), actions });
    return actions;
  }

  /**
   * What the summariser is offered: a known connector's simple actions when
   * it has them, otherwise the connection's write tools (src/action_suggest.py
   * shortlists and compacts those against the note).
   */
  async function suggestCatalogue(p) {
    const out = [];
    for (const c of usableConnections(p)) {
      const simple = await simpleActionsOf(c);
      if (simple.length) {
        for (const a of simple) {
          out.push({
            connection_id: c.id, connection_name: c.name, tool: a.id, title: a.title, description: a.description,
            input_schema: a.schema, simple: true, simpleAction: a,
          });
        }
        continue;
      }
      if (transportOf(c) === 'builtin') {
        // Flat by design, so src/action_suggest.py always keeps it (like a
        // simple action); `kind` tells it to ground the recipients.
        out.push({
          connection_id: c.id, connection_name: c.name, tool: email.EMAIL_TOOL.name, title: email.EMAIL_TOOL.title,
          description: email.EMAIL_TOOL.description, input_schema: email.EMAIL_TOOL.inputSchema, simple: true, kind: c.kind,
        });
        continue;
      }
      for (const t of c.tools) {
        if (t.readOnly || t.destructive) continue;
        out.push({
          connection_id: c.id,
          connection_name: c.name,
          tool: t.name,
          title: t.title || null,
          description: (t.description || t.title || '').slice(0, 400),
          input_schema: compactSchema(t.inputSchema),
        });
        if (out.length >= MAX_PROMPT_TOOLS) return out;
      }
    }
    return out;
  }

  async function hasUsableConnections() {
    const p = await policy();
    return p.actionsEnabled && toolCatalogue(p).length > 0;
  }

  /**
   * Suggest actions for this note, one run at a time. The run after a note is
   * generated and a click on "Suggest actions" can overlap, and with "Always
   * allow" each would run the same action. A second call takes the result of
   * the run already going, unless that one turns out to have been skipped.
   */
  async function suggest(summaryPath, { auto = false } = {}) {
    const key = cardsFile(summaryPath);
    while (suggesting.has(key)) {
      const result = await suggesting.get(key);
      if (auto || !result.skipped) return result;
    }
    const run = runSuggestion(summaryPath, { auto }).finally(() => suggesting.delete(key));
    suggesting.set(key, run);
    return run;
  }

  /**
   * Whether the user or an earlier run already dealt with what this card
   * proposes: the same app was used, or dismissed, for the same action item,
   * or with the same arguments. A failed run counts too, since the app may
   * have carried it out before the answer was lost.
   */
  function alreadyHandled(card, history) {
    return history.some((c) => c.connectionId === card.connectionId
      && ((card.actionItem && c.actionItem === card.actionItem)
        || (c.tool === card.tool && isDeepStrictEqual(c.arguments, card.arguments))));
  }

  /**
   * Ask the summariser for up to five tool calls for this note. `auto` is the
   * after-generation path: it respects the auto-suggest setting and never
   * replaces cards the note already has.
   */
  async function runSuggestion(summaryPath, { auto }) {
    const p = await policy();
    if (!p.actionsEnabled) throw new ActionError('disabled-by-org', 'Your organisation has turned off actions');
    // Cards the user filed with "Send to" are not suggestions: they neither
    // stop the first run after a note nor go when suggestions are replaced.
    const all = readCards(summaryPath);
    const existing = all.filter((c) => !c.share);
    if (auto && (!connections.getAutoSuggest() || existing.length > 0)) return { skipped: true, cards: all.map((c) => enrichCard(c, p)) };
    if (!toolCatalogue(p).length) {
      if (auto) return { skipped: true, cards: all.map((c) => enrichCard(c, p)) };
      throw new ActionError('no-connections', 'Connect a tool first');
    }
    // After each note, only when the user connected something: the built-in
    // Email drafts alone never start a model run nobody asked for.
    if (auto && !usableConnections(p).some((c) => transportOf(c) !== 'builtin')) return { skipped: true, cards: all.map((c) => enrichCard(c, p)) };
    const catalogue = await suggestCatalogue(p);

    const tmpDir = path.join(userDataDir, 'tmp');
    fs.mkdirSync(tmpDir, { recursive: true });
    const toolsFile = path.join(tmpDir, `mcp-tools-${crypto.randomUUID()}.json`);
    const forModel = catalogue.map(({ simpleAction, ...entry }) => entry);
    fs.writeFileSync(toolsFile, JSON.stringify({ tools: forModel, max_proposals: MAX_PROPOSALS }), { mode: 0o600, flag: 'wx' });
    let result;
    try {
      result = await runSuggest(summaryPath, toolsFile);
    } finally {
      try { fs.unlinkSync(toolsFile); } catch (_) {}
    }
    if (!result || result.success !== true) {
      throw new ActionError(result?.error_code || 'suggest-failed', 'Could not suggest actions');
    }

    const byKey = new Map(catalogue.map((t) => [`${t.connection_id}\u0000${t.tool}`, t]));
    const proposals = (Array.isArray(result.proposals) ? result.proposals : []).slice(0, MAX_PROPOSALS);
    // The note context the Python side showed the model (title, summary,
    // action items): what a proposal must cite and draw identifiers from.
    const note = result.note && typeof result.note === 'object' ? result.note : null;
    const fresh = [];
    const dropped = { uncited: 0, placeholder: 0, 'ungrounded-id': 0, 'ungrounded-email': 0 };
    for (const proposal of proposals) {
      // src/action_suggest.py already repaired names; this is the backstop.
      const sameConnection = catalogue.filter((t) => t.connection_id === proposal.connection_id).map((t) => t.tool);
      const toolName = simpleActions.resolveToolName(proposal.tool, sameConnection);
      const entry = toolName ? byKey.get(`${proposal.connection_id}\u0000${toolName}`) : null;
      if (!entry || !proposal.arguments || typeof proposal.arguments !== 'object' || Array.isArray(proposal.arguments)) continue;
      const connection = getConnection(entry.connection_id);
      const simple = entry.simpleAction || null;
      const tool = connection.tools.find((t) => t.name === (simple ? simple.vendorTool : entry.tool));
      if (!tool) continue;
      const schema = simple ? simple.schema : tool.inputSchema;
      let args = simple ? simpleActions.coerceArguments(schema, proposal.arguments) : proposal.arguments;
      // A draft keeps only recipients written in the note; the user fills in the rest.
      if (transportOf(connection) === 'builtin') args = email.groundRecipients(simpleActions.coerceArguments(schema, args), noteText(note)).args;
      const check = checkProposal({ ...proposal, arguments: args }, schema, note);
      if (!check.ok) {
        dropped[check.reason] += 1;
        continue;
      }
      fresh.push({
        actionItem: check.actionItem.slice(0, 400),
        id: crypto.randomUUID(),
        connectionId: connection.id,
        connectionName: connection.name,
        tool: tool.name,
        ...(simple ? { simple: simpleCardPart(simple) } : {}),
        arguments: args,
        reason: typeof proposal.reason === 'string' ? proposal.reason.slice(0, 300) : '',
        validationErrors: validateArguments(schema, args),
        status: 'proposed',
        createdAt: now(),
        updatedAt: now(),
      });
    }
    // Deleted while the model ran: its cards went with it and stay gone.
    if (!fs.existsSync(summaryPath)) {
      log('[actions] the note was deleted while suggestions ran; they are dropped');
      return { skipped: true, cards: [] };
    }
    // Keep the history (approved, failed, dismissed); replace open proposals.
    // Read again: the user may have approved or dismissed a card meanwhile.
    // One whose approval is still being checked is on disk as proposed.
    const history = readCards(summaryPath, { strict: true }).filter((c) => c.share || c.status !== 'proposed' || running.has(c.id));
    writeCards(summaryPath, [...history, ...fresh]);
    const droppedTotal = Object.values(dropped).reduce((a, b) => a + b, 0);
    log(`[actions] suggested ${fresh.length} action(s) from ${proposals.length} proposal(s)`
      + (droppedTotal ? `; dropped ${droppedTotal} (uncited ${dropped.uncited}, placeholder ${dropped.placeholder}, invented id ${dropped['ungrounded-id']}, invented email ${dropped['ungrounded-email']})` : ''));
    // Suggested again, an action that was already dealt with waits for a click.
    await autoRun(summaryPath, fresh.filter((c, i) => !alreadyHandled(c, history)
      && !fresh.slice(0, i).some((d) => d.connectionId === c.connectionId && d.tool === c.tool
        && isDeepStrictEqual(d.arguments, c.arguments))), p);
    return { skipped: false, cards: await getCards(summaryPath) };
  }

  function updateCard(summaryPath, cardId, patch) {
    const cards = readCards(summaryPath, { strict: true });
    const i = cards.findIndex((c) => c.id === cardId);
    if (i === -1) throw new ActionError('not-found', 'Action not found');
    cards[i] = { ...cards[i], ...patch, updatedAt: now() };
    writeCards(summaryPath, cards);
    return cards[i];
  }

  async function dismiss(summaryPath, cardId) {
    const cards = readCards(summaryPath, { strict: true });
    const card = cards.find((c) => c.id === cardId);
    if (!card) throw new ActionError('not-found', 'Action not found');
    if (card.status === 'running' || card.status === 'done') throw new ActionError('invalid-state', 'This action can no longer be dismissed');
    if (card.share) {
      // A "Send to" card holds the whole note. Nothing refers to it once it is
      // dismissed (a suggestion stays so it is not made again), so it goes.
      writeCards(summaryPath, cards.filter((c) => c.id !== cardId));
    } else {
      updateCard(summaryPath, cardId, { status: 'dismissed' });
    }
    return getCards(summaryPath);
  }

  /**
   * Run one approved action with exactly `args`. Re-checks policy, the
   * connection, that the tool is one it listed, and the schema.
   *   alwaysAllow  the user chose "Always allow for <app>": the connection is
   *                marked autoApprove once the arguments validate (and only
   *                where the org allows it), then this action runs as usual.
   *   auto         internal: the run was started by autoRun(), so the card
   *                and the audit line say so.
   */
  async function approve(summaryPath, cardId, args, options = {}) {
    // Claimed before anything is awaited: a click and an automatic run of the
    // same card can come at the same moment.
    if (running.has(cardId)) throw new ActionError('invalid-state', 'This action is already running');
    running.add(cardId);
    try {
      return await approveClaimed(summaryPath, cardId, args, options);
    } finally {
      running.delete(cardId);
    }
  }

  async function approveClaimed(summaryPath, cardId, args, { alwaysAllow = false, auto = false }) {
    const card = readCards(summaryPath).find((c) => c.id === cardId);
    if (!card) throw new ActionError('not-found', 'Action not found');
    if (card.status !== 'proposed' && card.status !== 'failed') throw new ActionError('invalid-state', 'This action has already run');
    const connection = getConnection(card.connectionId);
    if (!connection || !connection.enabled) throw new ActionError('connection-unavailable', 'The connection for this action is off or removed');
    await assertAllowed(connection);
    const tool = (connection.tools || []).find((t) => t.name === card.tool);
    if (!tool) throw new ActionError('tool-unavailable', 'The endpoint no longer offers this tool');
    const simple = card.simple && typeof card.simple === 'object' ? card.simple : null;
    // A simple action is checked on its own flat fields (what the user
    // edited), then translated; the vendor payload is checked again.
    let errors = validateArguments(simple ? simple.schema : tool.inputSchema, args);
    const callArgs = simple && !errors.length ? simpleActions.fillTemplate(simple.template, args) : args;
    if (simple && !errors.length) errors = validateArguments(tool.inputSchema, callArgs);
    if (errors.length) {
      updateCard(summaryPath, cardId, { arguments: args, validationErrors: errors });
      const err = new ActionError('invalid-arguments', 'Some fields need fixing');
      err.validationErrors = errors;
      throw err;
    }
    if (alwaysAllow === true) await setAutoApprove(connection.id, true);

    // A manual retry of a run that started automatically is the user's own approval.
    updateCard(summaryPath, cardId, { status: 'running', arguments: args, validationErrors: [], autoApproved: auto === true });
    let outcome;
    try {
      const res = await callToolOf(connection, tool.name, callArgs);
      outcome = res.isError
        ? { status: 'failed', result: { status: 'tool-error', link: res.link, text: res.text, detail: failureDetail(res.text) } }
        : { status: 'done', result: { status: 'ok', link: res.link, text: res.text, ...(res.clipboard ? { clipboard: true } : {}) } };
    } catch (e) {
      const status = classifyError(e);
      if (status === 'needs-auth' && transportOf(connection) === 'http') connections.update(connection.id, { status: 'needs-auth' });
      outcome = { status: 'failed', result: { status, link: null, text: '', detail: status === 'needs-auth' ? '' : failureDetail(e?.message) } };
    }
    audit.append({
      connectionId: connection.id,
      connectionName: connection.name,
      origin: connectionOrigin(connection) || logLabel(connection),
      tool: tool.name,
      arguments: callArgs,
      status: outcome.result.status,
      link: outcome.result.link,
      noteId: path.basename(cardsFile(summaryPath), '.json'),
      autoApproved: auto === true,
    });
    log(`[actions] ${logLabel(connection)} ${tool.name} -> ${outcome.result.status}${auto ? ' (always allow)' : ''}`);
    updateCard(summaryPath, cardId, { ...outcome, approvedAt: now() });
    return (await getCards(summaryPath)).find((c) => c.id === cardId);
  }

  function recent(limit = 50) {
    return audit.recent(limit);
  }

  // ── chat agent (chat-agent.js) ──────────────────────────────────────────
  // Chat offers the model the enabled connections' tools. Read-only tools run
  // straight away through callReadTool; anything else becomes an action card
  // (proposeChatAction) under a chat key instead of a note, and runs only
  // through the same approve() as a note's cards: same validation, policy
  // re-check and audit line. Destructive tools are never offered.

  /**
   * Tools the chat model may use, per enabled and allowed connection. A known
   * connector's simple actions come first; `simpleOnly` (a small local model)
   * offers only those for that connector instead of its raw vendor tools.
   */
  async function chatToolset({ simpleOnly = false } = {}) {
    const p = await policy();
    if (!p.actionsEnabled) return [];
    const out = [];
    for (const c of usableConnections(p)) {
      // Curated: a connector Steno ships (mcp-connectors.js) or Email drafts.
      // A custom URL or a local command is whatever the user pointed at, so
      // chat shows what a read on it actually asked for (chat-agent.js).
      const curated = transportOf(c) === 'builtin' || Boolean(connectorById(c.kind));
      const simple = await simpleActionsOf(c);
      for (const a of simple) {
        out.push({
          connectionId: c.id,
          connectionName: c.name,
          tool: a.id,
          title: a.title,
          description: a.description,
          inputSchema: a.schema,
          readOnly: false,
          curated,
          simple: a,
        });
      }
      if (simpleOnly && simple.length) continue;
      for (const t of c.tools) {
        if (t.destructive) continue;
        out.push({
          connectionId: c.id,
          connectionName: c.name,
          tool: t.name,
          title: t.title || null,
          description: (t.description || t.title || '').slice(0, 400),
          inputSchema: compactSchema(t.inputSchema),
          readOnly: t.readOnly === true,
          curated,
        });
        if (out.length >= MAX_PROMPT_TOOLS) return out;
      }
    }
    return out;
  }

  function chatTool(connectionId, toolName) {
    const connection = getConnection(connectionId);
    if (!connection || !connection.enabled) throw new ActionError('connection-unavailable', 'The connection is off or removed');
    const tool = (connection.tools || []).find((t) => t.name === toolName);
    if (!tool || tool.destructive) throw new ActionError('tool-unavailable', 'The endpoint does not offer this tool');
    return { connection, tool };
  }

  /** Run a tool the server marks read-only. Returns { text, isError }. */
  async function callReadTool(connectionId, toolName, args) {
    const { connection, tool } = chatTool(connectionId, toolName);
    if (!tool.readOnly) throw new ActionError('not-read-only', 'This tool needs approval');
    await assertAllowed(connection);
    const errors = validateArguments(tool.inputSchema, args);
    if (errors.length) return { isError: true, text: `Invalid arguments: ${errors.map((e) => `${e.path} ${e.message}`).join('; ')}` };
    try {
      const res = await callToolOf(connection, tool.name, args);
      log(`[actions] chat read ${logLabel(connection)} ${tool.name} -> ${res.isError ? 'tool-error' : 'ok'}`);
      return { isError: res.isError, text: res.text };
    } catch (e) {
      const status = classifyError(e);
      if (status === 'needs-auth' && transportOf(connection) === 'http') connections.update(connection.id, { status: 'needs-auth' });
      log(`[actions] chat read ${logLabel(connection)} ${tool.name} -> ${status}`);
      return { isError: true, text: status === 'needs-auth' ? 'The connection needs the user to sign in again.' : 'The tool could not be reached.' };
    }
  }

  /**
   * Turn a model's write call into an action card under `chatKey`. Required
   * arguments that are missing or placeholders are refused (the model is told
   * to ask the user) rather than shown as a card. On a connection marked
   * "Always allow" the card runs straight away (autoRun) and comes back
   * finished with `auto: true`; the caller then need not wait on it.
   * `share` marks a "Send to" card (proposeShare). Sending the same content
   * to the same app again brings up the card that is still waiting; other
   * content gets a card of its own, since the user may have edited the first.
   */
  async function proposeChatAction(chatKey, { connectionId, tool: toolName, arguments: args, reason, simple: simpleId }, { share = false } = {}) {
    const p = await policy();
    if (!p.actionsEnabled) throw new ActionError('disabled-by-org', 'Your organisation has turned off actions');
    let connection;
    let tool;
    let simple = null;
    if (typeof simpleId === 'string' && simpleId) {
      // Looked up again here rather than trusted from the caller.
      connection = getConnection(connectionId);
      if (!connection || !connection.enabled) throw new ActionError('connection-unavailable', 'The connection is off or removed');
      simple = (await simpleActionsOf(connection)).find((a) => a.id === simpleId) || null;
      tool = simple ? (connection.tools || []).find((t) => t.name === simple.vendorTool) : null;
      if (!simple || !tool) throw new ActionError('tool-unavailable', 'The endpoint does not offer this tool');
    } else {
      ({ connection, tool } = chatTool(connectionId, toolName));
      if (tool.readOnly) throw new ActionError('invalid-state', 'Read-only tools do not need approval');
    }
    if (!connectionAllowed(connection, p)) throw notAllowedError(connection);
    const schema = simple ? simple.schema : tool.inputSchema;
    const raw = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    let safeArgs = simple ? simpleActions.coerceArguments(schema, raw) : raw;
    if (transportOf(connection) === 'builtin') {
      // The user may have typed the addresses in chat; drop only example
      // or malformed ones, which the card would refuse anyway.
      safeArgs = simpleActions.coerceArguments(schema, safeArgs);
      for (const key of ['to', 'cc']) {
        if (!Object.hasOwn(safeArgs, key)) continue;
        const list = (Array.isArray(safeArgs[key]) ? safeArgs[key] : [safeArgs[key]]).filter((v) => typeof v === 'string' && !email.isPlaceholderEmail(v));
        safeArgs = { ...safeArgs, [key]: list.map((v) => v.trim()) };
        if (!list.length) delete safeArgs[key];
      }
    }
    const missing = placeholderArguments(schema, safeArgs);
    if (missing.length) return { rejected: 'placeholder', missing };
    // Deleted meanwhile: nothing that quotes the note is written again.
    if (share && !fs.existsSync(chatKey)) throw new ActionError('not-found', 'The note is gone');
    let card = {
      id: crypto.randomUUID(),
      connectionId: connection.id,
      connectionName: connection.name,
      tool: tool.name,
      ...(simple ? { simple: simpleCardPart(simple) } : {}),
      ...(share ? { share: true } : {}),
      arguments: safeArgs,
      reason: typeof reason === 'string' ? reason.slice(0, 300) : '',
      validationErrors: validateArguments(schema, safeArgs),
      status: 'proposed',
      createdAt: now(),
      updatedAt: now(),
    };
    const cards = readCards(chatKey, { strict: true });
    const auto = autoRunnable(connection, card, p);
    // Not on an "Always allow" app: it runs at once with the note as it is,
    // and a waiting card may hold edits.
    const same = (c) => isDeepStrictEqual(
      [c.connectionId, c.tool, c.simple, c.arguments],
      JSON.parse(JSON.stringify([card.connectionId, card.tool, card.simple, card.arguments])).map((v) => v ?? undefined),
    );
    const waiting = share && !auto ? cards.find((c) => c.share && c.status === 'proposed' && !running.has(c.id) && same(c)) : null;
    if (waiting) card = waiting;
    else writeCards(chatKey, [...cards, card]);
    if (auto) {
      await autoRun(chatKey, [card], p);
      const ran = readCards(chatKey).find((c) => c.id === card.id);
      if (ran && ran.status !== 'proposed') return { card: enrichCard(ran, p), auto: true };
    }
    return { card: enrichCard(card, p) };
  }

  /**
   * "Send to" from a note's Share menu: the user picked a destination and
   * Steno filled in the note, so no model is involved. Only two shapes are
   * accepted, each pinned to its connection kind: a Notion page (the curated
   * create_page simple action) and the built-in email draft. The card then
   * goes through the same path as a suggested one: shown for approval under
   * the note, or run at once when the connection is marked "Always allow".
   */
  async function proposeShare(summaryPath, { target, connectionId, arguments: args } = {}) {
    if (target !== 'notion' && target !== 'email') throw new ActionError('invalid-input', 'Unknown destination');
    const id = target === 'email' ? email.EMAIL_CONNECTION_ID : connectionId;
    // One at a time per note and app: on an "Always allow" app a second click
    // while the first is under way would send the note twice.
    const key = `${cardsFile(summaryPath)}\u0000${id}`;
    if (sharing.has(key)) throw new ActionError('invalid-state', 'This note is already being sent');
    sharing.add(key);
    try {
      return await proposeShareClaimed(summaryPath, target, id, args && typeof args === 'object' ? args : {});
    } finally {
      sharing.delete(key);
    }
  }

  async function proposeShareClaimed(summaryPath, target, id, args) {
    let call;
    if (target === 'notion') {
      const connection = getConnection(id);
      if (!connection || connection.kind !== 'notion') throw new ActionError('connection-unavailable', 'Connect Notion first');
      call = { simple: 'create_page', arguments: { ...args, title: clip(args.title, SHARE_TITLE_MAX) } };
    } else {
      // The card could never be approved, and a shortened note would go out
      // unnoticed, so say that it does not fit.
      if (typeof args.body === 'string' && args.body.length > email.MAX_BODY) {
        throw new ActionError('note-too-long', 'The note is too long for an email draft');
      }
      call = { tool: email.EMAIL_TOOL_NAME, arguments: { ...args, subject: clip(args.subject, email.MAX_SUBJECT) } };
    }
    const result = await proposeChatAction(summaryPath, { connectionId: id, reason: '', ...call }, { share: true });
    if (result.rejected) throw new ActionError('invalid-arguments', `Fill in: ${result.missing.join(', ')}`);
    return result;
  }

  return {
    list, addCustom, addLocal, shutdown, connectConnector, authorize, cancelAuthorize, refreshTools, setEnabled, remove, setAutoSuggest, setAutoApprove,
    getCards, suggest, approve, dismiss, recent, hasUsableConnections,
    chatToolset, callReadTool, proposeChatAction, proposeShare,
    // exposed for tests
    _stores: { connections, secrets, audit, cardsFile, local },
  };
}

/** The file that keeps a note's action cards. */
function noteCardsFile(userDataDir, summaryPath, path = nodePath) {
  const id = crypto.createHash('sha256').update(path.basename(summaryPath)).digest('hex').slice(0, 32);
  return path.join(userDataDir, 'mcp-actions', `${id}.json`);
}

/**
 * A deleted note's action cards go with it: they hold the arguments of its
 * proposed and sent actions, so text from the note, and a later note of the
 * same name would otherwise show them again. The audit log is not touched.
 * Never throws; true when nothing is left.
 */
function removeNoteCards(userDataDir, summaryPath) {
  try {
    nodeFs.rmSync(noteCardsFile(userDataDir, summaryPath), { force: true });
    return true;
  } catch (_) {
    return false;
  }
}

/** What a card keeps of a simple action: enough to edit, preview and translate it. */
function simpleCardPart(action) {
  return { action: action.id, title: action.title, description: action.description, schema: action.schema, template: action.template };
}

/**
 * The endpoint's own failure message for the card's Details disclosure: the
 * tool result's error text or the JSON-RPC error message, one paragraph,
 * about 300 characters, with tokens and credentialed URLs redacted.
 */
function failureDetail(text) {
  if (typeof text !== 'string' || !text.trim()) return '';
  const flat = redactCredentials(text)
    .replace(/https?:\/\/[^\s/@]+:[^\s/@]+@\S+/gi, '[redacted-url]')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > 300 ? `${flat.slice(0, 299)}…` : flat;
}

/** Provider text for the log only: one line, no credentials, no email addresses. */
function redactProviderText(text) {
  return redactCredentials(String(text))
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/[^\s@"]+@[^\s@"]+/g, '[email]')
    .slice(0, 200);
}

/**
 * Provider-specific meaning of a failed authorize callback, or null for the
 * generic handling. Atlassian's Rovo MCP refuses accounts with no Jira or
 * Confluence site ("Your account isn't associated with a supported site"),
 * either as an error callback whose description mentions the site, or by
 * ending the flow without a code. A plain access_denied (the user clicked
 * Cancel) keeps the generic "denied".
 */
function authorizeFailureCode(kind, err) {
  if (kind !== 'atlassian' || !err) return null;
  if (err.code === 'no-code') return 'atlassian-no-site';
  if ((err.code === 'denied' || err.code === 'authorize-failed')
    && /\b(site|supported)\b/i.test(String(err.providerDescription || ''))) {
    return 'atlassian-no-site';
  }
  return null;
}

module.exports = { createActionsService, removeNoteCards, ActionError, allowedByList, publicConnection, connectionAllowed, authorizeFailureCode, redactProviderText, failureDetail };
