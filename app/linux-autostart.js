'use strict';

// Linux "launch on login".
//
// Electron's app.setLoginItemSettings is macOS and Windows only; on Linux it
// does nothing, so the setting was silently ignored there. An AppImage or .deb
// install registers an XDG autostart entry instead: a .desktop file in
// $XDG_CONFIG_HOME/autostart (default ~/.config/autostart), which every
// freedesktop-compliant session (GNOME, KDE, Xfce, ...) honours.
//
// A Flatpak cannot do that: its ~/.config is private to the sandbox, and the
// supported path, the Background portal, answers asynchronously and needs its
// own D-Bus handling. Until that exists, launch on login is not offered there
// (launchOnLoginState).
//
// The entry starts Steno with `--hidden`, which main.js already treats as a
// login launch on non-darwin platforms. On Linux the window only stays hidden
// when a tray can actually show Steno (a StatusNotifier host is registered and
// the tray icon is on); otherwise a login launch opens the window, so the app
// is never unreachable on a desktop without a tray (stock GNOME).
//
// Unlike macOS/Windows this is applied only on an explicit choice (the Setup
// or Settings toggle), never re-applied on every startup: that would opt in
// existing Linux users silently and overwrite an entry the user disabled in
// their desktop's autostart settings. So on Linux the saved setting alone does
// not say whether an entry exists; launchOnLoginState combines it with the
// entry itself.
//
// The builders are pure; applyLinuxLoginItem takes its side effects (fs, env)
// as arguments so it is unit-tested too.

// POSIX paths on purpose: this only ever runs on Linux, and its unit tests run
// on every OS (Windows CI included) and assert the Linux paths.
const path = require('path').posix;

const AUTOSTART_FILE = 'stenoai.desktop';
const HIDDEN_ARG = '--hidden';

function autostartFile({ env, homedir }) {
  return path.join(autostartDir({ env, homedir }), AUTOSTART_FILE);
}

function autostartDir({ env, homedir }) {
  const base = env.XDG_CONFIG_HOME && path.isAbsolute(env.XDG_CONFIG_HOME)
    ? env.XDG_CONFIG_HOME
    : path.join(homedir, '.config');
  return path.join(base, 'autostart');
}

// Quote one argument for the Exec key (Desktop Entry Specification, "The Exec
// key"). Returns null for an argument that cannot be written safely (control
// characters would break out of the Exec line into new keys).
//
// Two layers apply. Inside the Exec value, `%` starts a field code, so a
// literal one is `%%`; an argument with a reserved character is wrapped in
// double quotes, inside which ", `, $ and \ are backslash-escaped. The whole
// value is then a desktop-file string, whose own escaping turns each \ into
// \\ again; so a literal backslash ends up as four in the file.
function quoteExecArg(arg) {
  if (typeof arg !== 'string' || arg === '' || /[\x00-\x1f\x7f]/.test(arg)) return null;
  const fieldSafe = arg.replace(/%/g, '%%');
  if (/^[A-Za-z0-9_./=+:,@%-]+$/.test(fieldSafe)) return fieldSafe;
  const quoted = `"${fieldSafe.replace(/(["`$\\])/g, '\\$1')}"`;
  return quoted.replace(/\\/g, '\\\\');
}

// The executable an autostart entry must launch. An AppImage mounts itself at a
// fresh /tmp path on every run, so process.execPath is useless there; the
// AppImage runtime exports the stable file path as $APPIMAGE.
function launchExecutable({ env, execPath }) {
  return env.APPIMAGE || execPath;
}

function buildAutostartDesktopEntry({ executable }) {
  const exec = quoteExecArg(executable);
  if (exec === null) return null;
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=Steno',
    'Comment=Start Steno in the background when you log in',
    `Exec=${exec} ${HIDDEN_ARG}`,
    'Icon=stenoai',
    'Terminal=false',
    'NoDisplay=true',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n');
}

/**
 * Whether an autostart entry's text (null: no file) actually starts Steno. A
 * desktop's startup settings may switch an entry off without deleting it:
 * Hidden=true (XDG Autostart spec) or X-GNOME-Autostart-enabled=false.
 */
function autostartEntryEnabled(text) {
  if (typeof text !== 'string') return false;
  return !/^Hidden\s*=\s*true\s*$/m.test(text) && !/^X-GNOME-Autostart-enabled\s*=\s*false\s*$/m.test(text);
}

// gdbus argv asking the StatusNotifierWatcher whether a host (the tray that
// shows Electron's Tray on Linux) is registered. The watcher owning its bus
// name is not enough: it can run with no host behind it, and then no icon
// shows. No watcher at all makes the call fail, which reads as "no tray".
const STATUS_NOTIFIER_PROBE_ARGS = [
  'call',
  '--session',
  '--dest', 'org.kde.StatusNotifierWatcher',
  '--object-path', '/StatusNotifierWatcher',
  '--method', 'org.freedesktop.DBus.Properties.Get',
  'org.kde.StatusNotifierWatcher',
  'IsStatusNotifierHostRegistered',
];

// gdbus prints the property as `(<true>,)` / `(<false>,)`. Anything else (no
// gdbus, no bus, no watcher, a timeout) is treated as "no tray", so the
// window is shown.
function parseHostRegistered(stdout) {
  return typeof stdout === 'string' && stdout.trim() === '(<true>,)';
}

/**
 * What the launch-on-login switch shows, and whether it is offered at all.
 * The one place that decides both, for main.js's IPC and telemetry.
 *
 * - macOS / Windows: main.js re-applies the saved setting at every startup,
 *   so the saved value is the truth.
 * - Linux (AppImage / .deb): an entry exists only after an explicit choice,
 *   so the saved value (default true) counts only while the entry is there.
 *   An upgrade never shows a switch that is on while nothing is registered,
 *   and an entry the user deleted in their desktop's settings reads as off.
 * - Flatpak: not supported yet (see the header), so off and not offered.
 */
function launchOnLoginState({ platform, isFlatpak, configured, registeredOnLinux }) {
  if (platform !== 'linux') return { supported: true, enabled: configured };
  if (isFlatpak) return { supported: false, enabled: false };
  return { supported: true, enabled: configured && registeredOnLinux };
}

/**
 * Write or remove Steno's XDG autostart entry (AppImage / .deb; a Flatpak
 * never gets here). Never throws; returns what it did ('wrote', 'removed',
 * 'skipped' or 'failed') for tests and the debug log.
 *
 * @param {Object} o
 * @param {boolean} o.enabled
 * @param {Object} o.env        process.env
 * @param {string} o.homedir    os.homedir()
 * @param {string} o.execPath   process.execPath
 * @param {Object} o.fs         node:fs (mkdirSync, writeFileSync, rmSync)
 * @param {Function} [o.log]    (message) => void
 */
function applyLinuxLoginItem({ enabled, env, homedir, execPath, fs, log = () => {} }) {
  try {
    const dir = autostartDir({ env, homedir });
    const file = autostartFile({ env, homedir });
    if (!enabled) {
      fs.rmSync(file, { force: true });
      return 'removed';
    }
    const entry = buildAutostartDesktopEntry({ executable: launchExecutable({ env, execPath }) });
    if (entry === null) {
      log('Autostart not written: the executable path cannot be written to a desktop entry');
      return 'skipped';
    }
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, entry);
    return 'wrote';
  } catch (e) {
    log(`Linux autostart update failed: ${e?.message}`);
    return 'failed';
  }
}

module.exports = {
  AUTOSTART_FILE,
  HIDDEN_ARG,
  autostartDir,
  autostartFile,
  quoteExecArg,
  launchExecutable,
  buildAutostartDesktopEntry,
  STATUS_NOTIFIER_PROBE_ARGS,
  parseHostRegistered,
  launchOnLoginState,
  autostartEntryEnabled,
  applyLinuxLoginItem,
};
