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
// non-darwin platforms. On Linux the window only stays hidden when a tray can
// actually show Steno (a StatusNotifier host is running and the tray icon is
// on); otherwise a login launch opens the window, so the app is never
// unreachable on a desktop without a tray (stock GNOME).
//
// Unlike macOS/Windows this is applied only on an explicit choice (the Setup
// or Settings toggle), never re-applied on every startup: that would opt in
// existing Linux users silently, re-trigger the portal on every launch, and
// overwrite an entry the user disabled in their desktop's autostart settings.
//
// The builders are pure; applyLinuxLoginItem takes its side effects (fs,
// spawn, env) as arguments so it is unit-tested too.

// POSIX paths on purpose: this only ever runs on Linux, and its unit tests run
// on every OS (Windows CI included) and assert the Linux paths.
const path = require('path').posix;

const AUTOSTART_FILE = 'stenoai.desktop';
const HIDDEN_ARG = '--hidden';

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
 * Register or remove Steno's login launch on Linux. Never throws; returns what
 * it did ('portal', 'wrote', 'removed', 'skipped' or 'failed') for tests and
 * the debug log.
 *
 * @param {Object} o
 * @param {boolean} o.enabled
 * @param {boolean} o.isFlatpak
 * @param {Object} o.env        process.env
 * @param {string} o.homedir    os.homedir()
 * @param {string} o.execPath   process.execPath
 * @param {Object} o.fs         node:fs (readFileSync, mkdirSync, writeFileSync, rmSync)
 * @param {Function} o.spawn    child_process.spawn
 * @param {Function} [o.log]    (message) => void
 */
function applyLinuxLoginItem({ enabled, isFlatpak, env, homedir, execPath, fs, spawn, log = () => {} }) {
  try {
    if (isFlatpak) {
      let command = null;
      try {
        command = flatpakCommandFromManifest(fs.readFileSync('/app/manifest.json', 'utf8'));
      } catch (_) {
        // No manifest: the portal falls back to the app's default command.
      }
      const args = buildBackgroundPortalArgs({
        enabled,
        command,
        reason: 'Start Steno in the background when you log in',
      });
      const proc = spawn('gdbus', args, { stdio: 'ignore' });
      proc.on('error', (e) => log(`Background portal request failed: ${e?.message}`));
      // The portal's verdict arrives later as a Response signal; a non-zero
      // exit here means the request itself never reached it.
      proc.on('exit', (code) => {
        if (code !== 0) log(`Background portal request exited with code ${code}`);
      });
      return 'portal';
    }
    const dir = autostartDir({ env, homedir });
    const file = path.join(dir, AUTOSTART_FILE);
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
  quoteExecArg,
  launchExecutable,
  buildAutostartDesktopEntry,
  buildBackgroundPortalArgs,
  flatpakCommandFromManifest,
  STATUS_NOTIFIER_PROBE_ARGS,
  parseHostRegistered,
  applyLinuxLoginItem,
};
