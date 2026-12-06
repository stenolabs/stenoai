'use strict';

// Linux "launch on login".
//
// Electron's app.setLoginItemSettings is macOS and Windows only; on Linux it
// does nothing, so the setting was silently ignored there. Linux has two
// mechanisms, and which one applies depends on how Steno was installed:
//
// - AppImage / .deb: an XDG autostart entry, a .desktop file in
//   $XDG_CONFIG_HOME/autostart (default ~/.config/autostart). Every
//   freedesktop-compliant session (GNOME, KDE, Xfce, ...) honours it.
// - Flatpak: the sandbox's ~/.config is private to the app, so a file written
//   there is never seen by the session. The supported path is the Background
//   portal (org.freedesktop.portal.Background.RequestBackground with
//   autostart=true), which writes the host-side entry for the app and lets the
//   desktop ask the user once. We call it through gdbus, which every Flatpak
//   runtime ships, so no D-Bus library is added to the app.
//
// Both register `--hidden`, which main.js already treats as a login launch on
// non-darwin platforms (window stays hidden, tray only).
//
// The builders below are pure and unit-tested; main.js owns the side effects.

const path = require('path');

const AUTOSTART_FILE = 'stenoai.desktop';
const HIDDEN_ARG = '--hidden';

function autostartDir({ env, homedir }) {
  const base = env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME)
    ? env.XDG_CONFIG_HOME
    : path.join(homedir, '.config');
  return path.join(base, 'autostart');
}

// Quote one argument for the Exec key (Desktop Entry Specification, "The Exec
// key"): wrap in double quotes and backslash-escape ", `, $ and \.
function quoteExecArg(arg) {
  if (/^[A-Za-z0-9_./=+:,@%-]+$/.test(arg)) return arg;
  return `"${arg.replace(/(["`$\\])/g, '\\$1')}"`;
}

// The executable an autostart entry must launch. An AppImage mounts itself at a
// fresh /tmp path on every run, so process.execPath is useless there; the
// AppImage runtime exports the stable file path as $APPIMAGE.
function launchExecutable({ env, execPath }) {
  return env.APPIMAGE || execPath;
}

function buildAutostartDesktopEntry({ executable }) {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Steno',
    'Comment=Start Steno in the background when you log in',
    `Exec=${quoteExecArg(executable)} ${HIDDEN_ARG}`,
    'Icon=stenoai',
    'Terminal=false',
    'NoDisplay=true',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n');
}

// gdbus argv for the Background portal request. `commandline` runs inside the
// sandbox, so it must name the Flatpak's own launcher (the manifest's
// `command`, e.g. a zypak wrapper script), not process.execPath: starting the
// Electron binary directly would bypass that wrapper. When the caller does
// not know the command, `commandline` is left out and the portal falls back to
// the app's default command; the login launch then simply opens the window.
function buildBackgroundPortalArgs({ enabled, command, reason }) {
  const str = (s) => `'${String(s).replace(/(['\\])/g, '\\$1')}'`;
  const options = [
    `'autostart': <${enabled ? 'true' : 'false'}>`,
    `'reason': <${str(reason)}>`,
  ];
  if (enabled && command) {
    options.push(`'commandline': <[${[command, HIDDEN_ARG].map(str).join(', ')}]>`);
  }
  return [
    'call',
    '--session',
    '--dest', 'org.freedesktop.portal.Desktop',
    '--object-path', '/org/freedesktop/portal/desktop',
    '--method', 'org.freedesktop.portal.Background.RequestBackground',
    '',
    `{${options.join(', ')}}`,
  ];
}

// The launcher command from the manifest flatpak-builder installs at
// /app/manifest.json, or null. Pure: takes the file's text.
function flatpakCommandFromManifest(text) {
  try {
    const cmd = JSON.parse(text)?.command;
    return typeof cmd === 'string' && /^[A-Za-z0-9_.+-]+$/.test(cmd) ? cmd : null;
  } catch {
    return null;
  }
}

module.exports = {
  AUTOSTART_FILE,
  HIDDEN_ARG,
  autostartDir,
  quoteExecArg,
  launchExecutable,
  buildAutostartDesktopEntry,
  buildBackgroundPortalArgs,
  flatpakCommandFromManifest,
};
