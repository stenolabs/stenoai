'use strict';

// Pure helpers for the org Google SSO loopback flow in main.js, kept here so
// they can be tested without Electron.

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

// The `error` query parameter of the callback, shortened and HTML-escaped for
// the page the browser shows. It comes from the URL, so anyone who can make
// the browser open the loopback address controls it.
function callbackErrorHtml(error) {
  return String(error)
    .slice(0, 80)
    .replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]);
}

// The adapter's authorize URL, normalised, or null when it is not a plain
// https URL. It is handed to shell.openExternal, which would also open
// file:, custom schemes, or a URL that hides a host behind credentials.
function safeAuthorizeUrl(raw) {
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch (_) {
    return null;
  }
}

module.exports = { callbackErrorHtml, safeAuthorizeUrl };
