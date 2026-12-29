'use strict';

// Main-process HTTP for the update check and the Google/Outlook calendar
// connections (#243). Every call takes a `fetch`; the app passes Electron's
// net.fetch, which follows the OS system proxy (PAC included) and the OS trust
// store, like the org adapter calls already do. Node's https.request honours
// neither, so these calls failed behind a corporate proxy or TLS inspection.
//
// Behaviour is kept from the https.request versions: responses are judged by
// their JSON body (an `error` field), not by HTTP status, and the same error
// messages reach the callers.

const GOOGLE_TOKEN_URL = 'https://oauth2.googleapis.com/token';
const GOOGLE_REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const GOOGLE_CALENDAR_API = 'https://www.googleapis.com/calendar/v3';
const GRAPH_API = 'https://graph.microsoft.com/v1.0';
const UPDATE_TIMEOUT_MS = 10000;

function isAbort(error) {
  return error?.name === 'AbortError' || error?.name === 'TimeoutError';
}

async function getText(fetch, url, init = {}) {
  // Cookies are never wanted here; net.fetch defaults to including them.
  const res = await fetch(url, { ...init, credentials: 'omit' });
  return res.text();
}

async function postForm(fetch, url, params) {
  return getText(fetch, url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(params).toString(),
  });
}

/**
 * POST an OAuth token request; reject with `${label}: …` on an error body. The
 * message prefers the provider's description, so the OAuth error code itself
 * (`invalid_grant`, ...) rides along as `oauthError` for callers that must tell
 * a refused grant from a passing failure.
 */
async function requestToken(fetch, url, params, { label, parseError, stampExpiry = false }) {
  const data = await postForm(fetch, url, params);
  let parsed;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new Error(parseError);
  }
  if (parsed.error) {
    const err = new Error(`${label}: ${parsed.error_description || parsed.error}`);
    if (typeof parsed.error === 'string') err.oauthError = parsed.error;
    throw err;
  }
  if (stampExpiry) parsed.expires_at = Date.now() + (parsed.expires_in * 1000);
  return parsed;
}

/** A calendar list: reject on an error body or unparseable response. */
async function requestList(fetch, url, { accessToken, signal, field, label, parseError }) {
  const data = await getText(fetch, url, { headers: { Authorization: `Bearer ${accessToken}` }, signal });
  let parsed;
  try {
    parsed = JSON.parse(data);
  } catch {
    throw new Error(parseError);
  }
  if (parsed.error) throw new Error(`${label}: ${parsed.error.message || parsed.error}`);
  return parsed[field] || [];
}

/**
 * Events for one calendar: best effort, a failure yields []. With `strict`
 * (meeting detection) a failed request rejects instead, so it cannot read as
 * an empty calendar and overwrite a good cached list. An abort always
 * rejects: a caller that gave up must not take the result for "no events".
 */
async function requestEvents(fetch, url, { headers, signal, field, warn, calendarLabel, strict = false }) {
  const fail = (error) => {
    if (strict || signal?.aborted) throw error;
    return [];
  };
  let data;
  try {
    data = await getText(fetch, url, { headers, signal });
  } catch (err) {
    return fail(err);
  }
  let parsed;
  try {
    parsed = JSON.parse(data);
  } catch (err) {
    warn(`Failed to parse ${calendarLabel}:`, err);
    return fail(err);
  }
  if (!parsed || typeof parsed !== 'object') return fail(new Error(`Calendar API error: unexpected response`));
  if (parsed.error) return fail(new Error(`Calendar API error: ${parsed.error.message || parsed.error}`));
  return parsed[field] || [];
}

function createMainHttp({
  fetch,
  googleClientId,
  googleClientSecret,
  outlookClientId,
  outlookTokenUrl,
  normalizeOutlookEvent = (event) => event,
  warn = console.warn,
}) {
  if (typeof fetch !== 'function') throw new TypeError('createMainHttp needs a fetch function');

  return {
    exchangeGoogleCode(code, codeVerifier, port) {
      return requestToken(fetch, GOOGLE_TOKEN_URL, {
        code,
        client_id: googleClientId,
        client_secret: googleClientSecret,
        redirect_uri: `http://127.0.0.1:${port}/callback`,
        grant_type: 'authorization_code',
        code_verifier: codeVerifier,
      }, { label: 'Token exchange failed', parseError: 'Failed to parse token response', stampExpiry: true });
    },

    refreshGoogleToken(refreshToken) {
      return requestToken(fetch, GOOGLE_TOKEN_URL, {
        client_id: googleClientId,
        client_secret: googleClientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }, { label: 'Refresh failed', parseError: 'Failed to parse refresh response' });
    },

    async revokeGoogleToken(token) {
      // Best effort: the local disconnect has already happened.
      try {
        const query = new URLSearchParams({ token }).toString();
        await getText(fetch, `${GOOGLE_REVOKE_URL}?${query}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        });
      } catch {
        // ignore
      }
    },

    fetchGoogleCalendarList(accessToken, signal) {
      return requestList(fetch, `${GOOGLE_CALENDAR_API}/users/me/calendarList`, {
        accessToken, signal, field: 'items',
        label: 'Calendar API error', parseError: 'Failed to parse calendar list response',
      });
    },

    fetchGoogleEventsForCalendar(accessToken, calendarId, params, signal, { strict = false } = {}) {
      return requestEvents(fetch,
        `${GOOGLE_CALENDAR_API}/calendars/${encodeURIComponent(calendarId)}/events?${params.toString()}`, {
          headers: { Authorization: `Bearer ${accessToken}` }, signal, field: 'items', warn,
          calendarLabel: `Google events for calendar ${calendarId}`, strict,
        });
    },

    exchangeOutlookCode(code, codeVerifier, port) {
      // Must match the redirect_uri of the authorization request (IP literal).
      return requestToken(fetch, outlookTokenUrl, {
        code,
        client_id: outlookClientId,
        redirect_uri: `http://127.0.0.1:${port}`,
        grant_type: 'authorization_code',
        code_verifier: codeVerifier,
      }, { label: 'Token exchange failed', parseError: 'Failed to parse token response', stampExpiry: true });
    },

    refreshOutlookToken(refreshToken) {
      // No `scope`: a refresh inherits what the refresh token was granted (see
      // main.js startOutlookAuth); asking for more breaks older connections.
      return requestToken(fetch, outlookTokenUrl, {
        client_id: outlookClientId,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
      }, { label: 'Refresh failed', parseError: 'Failed to parse refresh response' });
    },

    fetchOutlookCalendarList(accessToken, signal) {
      return requestList(fetch, `${GRAPH_API}/me/calendars`, {
        accessToken, signal, field: 'value',
        label: 'Outlook API error', parseError: 'Failed to parse Outlook calendar list response',
      });
    },

    async fetchOutlookEventsForCalendar(accessToken, calendarId, params, signal, { strict = false } = {}) {
      const events = await requestEvents(fetch,
        `${GRAPH_API}/me/calendars/${encodeURIComponent(calendarId)}/calendarView?${params.toString()}`, {
          headers: { Authorization: `Bearer ${accessToken}`, Prefer: 'outlook.timezone="UTC"' },
          signal, field: 'value', warn, calendarLabel: `Outlook events for calendar ${calendarId}`, strict,
        });
      try {
        return events.map(normalizeOutlookEvent);
      } catch (err) {
        warn(`Failed to parse Outlook events for calendar ${calendarId}:`, err);
        if (strict) throw err;
        return [];
      }
    },

    /**
     * The latest GitHub release, following redirects (a renamed or
     * transferred repo answers 301) within one 10 s budget.
     * Resolves { success: true, release } or { success: false, error }.
     */
    async fetchLatestRelease(url, { timeoutMs = UPDATE_TIMEOUT_MS } = {}) {
      let data;
      try {
        data = await getText(fetch, url, {
          headers: { 'User-Agent': 'Steno-Updater' },
          redirect: 'follow',
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        if (isAbort(error)) return { success: false, error: 'Update check timeout' };
        return { success: false, error: error?.message || 'Update check failed' };
      }
      try {
        return { success: true, release: JSON.parse(data) };
      } catch {
        return { success: false, error: 'Failed to parse update data' };
      }
    },
  };
}

/**
 * Handler for app's 'select-client-certificate'. Since Electron 44 a net.fetch
 * reaches it too (webContents is null), and left alone Electron would send the
 * first matching certificate from the user's store. No main-process request
 * needs one, so go on without. Requests of a window keep Electron's default.
 */
function declineClientCertificate(event, webContents, _url, _certificates, callback) {
  if (webContents) return;
  event.preventDefault();
  callback();
}

module.exports = { createMainHttp, declineClientCertificate };
