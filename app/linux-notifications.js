'use strict';

// Native desktop notifications on Linux, with buttons.
//
// Steno's own toast (a frameless always-on-top BrowserWindow, see the
// Notification class in main.js) cannot work on Wayland: a client may not
// place its windows, keep them on top or hide them from the window switcher,
// so on GNOME the toast lands as an ordinary window somewhere on screen.
// Electron's own Notification goes to the desktop's notification server and,
// from Electron 45, carries buttons on Linux too.
//
// Do not replace this with calls to a short-lived helper such as `gdbus call`:
// GNOME Shell sends button clicks only to the D-Bus connection that created
// the notification, and removes the notification once that connection is gone.

const { execFile } = require('child_process');

// Buttons are for now, not for the notification list hours later: "Take Notes"
// would then record a meeting that is long over. Long enough to come back to.
const BUTTONS_LIFETIME_MS = 2 * 60_000;

// Without the `actions` capability a notification appears without its buttons
// and does not react to a click, and nobody says so; the toast is better there.
// null until the server has answered; until then the toast is used as well.
let serverCapabilities = null;
let askServer = null;

function parseCapabilities(stdout) {
  const list = /^\((?:@as )?\[(.*)\],\)\s*$/s.exec(stdout || '');
  return [...(list?.[1] ?? '').matchAll(/'([^']*)'/g)].map((m) => m[1]);
}

function checkNotificationServer({ run = execFile, env = process.env } = {}) {
  serverCapabilities = null;
  let asking = false;
  askServer = () => {
    if (asking) return;
    asking = true;
    run('gdbus', [
      'call', '--session',
      '--dest', 'org.freedesktop.Notifications',
      '--object-path', '/org/freedesktop/Notifications',
      '--method', 'org.freedesktop.Notifications.GetCapabilities',
    ], { env, timeout: 5000 }, (error, stdout) => {
      asking = false;
      if (!error) serverCapabilities = parseCapabilities(stdout);
    });
  };
  askServer();
}

// Servers that advertise body-markup (GNOME, KDE) read the body as a small
// HTML subset, so meeting titles or attendee names with & or < would be
// mangled or turned into markup. Electron passes the body on as it is. The
// title is always plain text.
function escapeBodyMarkup(text) {
  return String(text ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function isHttpUrl(url) {
  try {
    const { protocol } = new URL(url);
    return protocol === 'http:' || protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * The native notification for a toast payload (the Notification class in
 * main.js): `options` for Electron's Notification, and `keys`, which names
 * each button by index. 'action:<n>' is the toast's n-th button; 'join' and
 * 'open' are the pre-meeting toast's own buttons, which main.js runs itself.
 */
function nativeNotificationFor(payload, { persistent = false, markup = true } = {}) {
  const buttons = [];
  let body = payload.body || '';
  if (payload.premeeting) {
    const ask = payload.autoOpen === 'ask';
    body = [payload.time, ask ? payload.body : payload.attendees].filter(Boolean).join('\n');
    if (!ask) {
      buttons.push({ key: 'join', text: isHttpUrl(payload.meeting_url) ? 'Join & take notes' : 'Take notes' });
    } else if (isHttpUrl(payload.meeting_url)) {
      buttons.push({ key: 'open', text: 'Open' });
    }
  } else {
    (payload.actions || []).forEach((a, index) => buttons.push({ key: `action:${index}`, text: a.text }));
  }
  return {
    keys: buttons.map((b) => b.key),
    options: {
      title: [payload.title, payload.detail].filter(Boolean).join(' · ') || 'Steno',
      body: markup ? escapeBodyMarkup(body) : body,
      actions: buttons.map((b) => ({ type: 'button', text: b.text })),
      timeoutType: persistent ? 'never' : 'default',
      // GNOME folds every other banner away after a few seconds, `never` or not.
      urgency: persistent ? 'critical' : 'normal',
    },
  };
}

/**
 * Shows a toast payload through Electron's Notification. Returns a handle with
 * close(), or null when the desktop shows no notifications, or only ones that
 * cannot be clicked, so the caller can fall back to the toast.
 *
 * onAction(key) gets 'default' for a click on the notification itself, or a
 * key from nativeNotificationFor, once: like the toast, the notification is
 * gone after that. onClosed fires exactly once, whoever closed
 * the notification; onFailed fires instead when the server refused it.
 */
function showNativeNotification(ElectronNotification, payload, { persistent, onShow, onAction, onClosed, onFailed }) {
  if (!serverCapabilities) askServer?.(); // It may answer by the next one.
  if (!serverCapabilities?.includes('actions') || !ElectronNotification.isSupported()) return null;
  const { options, keys } = nativeNotificationFor(payload, { persistent, markup: serverCapabilities.includes('body-markup') });
  const native = new ElectronNotification(options);
  let done = false;
  let acted = false;
  let expiry = null;
  const finish = (callback) => {
    if (done) return;
    done = true;
    clearTimeout(expiry);
    live.delete(handle);
    callback?.();
  };
  const handle = {
    native, // Electron drops the events of one that was garbage-collected.
    close() {
      if (done) return;
      native.close();
      finish(onClosed);
    },
  };
  const act = (key) => {
    if (done || acted) return;
    acted = true;
    try {
      onAction?.(key);
    } finally {
      // Electron reports no close after a click.
      handle.close();
    }
  };
  native.on('show', () => { if (!done) onShow?.(); });
  native.on('click', () => act('default'));
  native.on('action', (details, legacyIndex) => {
    const key = keys[details?.actionIndex ?? legacyIndex];
    if (key) act(key);
  });
  native.on('close', () => finish(onClosed));
  native.on('failed', () => finish(onFailed));
  live.add(handle);
  if (keys.length > 0 && !persistent) expiry = setTimeout(() => handle.close(), BUTTONS_LIFETIME_MS);
  native.show();
  return handle;
}

const live = new Set();

/** On the way out: a notification without its app could only be clicked in vain. */
function closeNativeNotifications() {
  for (const handle of [...live]) handle.close();
}

module.exports = {
  BUTTONS_LIFETIME_MS, checkNotificationServer, closeNativeNotifications, escapeBodyMarkup, nativeNotificationFor,
  parseCapabilities, showNativeNotification,
};
