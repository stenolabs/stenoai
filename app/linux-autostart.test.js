'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const {
  AUTOSTART_FILE,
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
} = require('./linux-autostart');

test('autostart dir honours an absolute XDG_CONFIG_HOME', () => {
  assert.strictEqual(
    autostartDir({ env: { XDG_CONFIG_HOME: '/cfg' }, homedir: '/home/u' }),
    '/cfg/autostart'
  );
});

test('autostart dir falls back to ~/.config, ignoring a relative XDG_CONFIG_HOME', () => {
  assert.strictEqual(autostartDir({ env: {}, homedir: '/home/u' }), '/home/u/.config/autostart');
  assert.strictEqual(
    autostartDir({ env: { XDG_CONFIG_HOME: 'rel/cfg' }, homedir: '/home/u' }),
    '/home/u/.config/autostart'
  );
  assert.strictEqual(AUTOSTART_FILE, 'stenoai.desktop');
  assert.strictEqual(autostartFile({ env: {}, homedir: '/home/u' }), '/home/u/.config/autostart/stenoai.desktop');
});

test('an AppImage autostarts its stable file path, not the /tmp mount', () => {
  assert.strictEqual(
    launchExecutable({ env: { APPIMAGE: '/home/u/Apps/Steno.AppImage' }, execPath: '/tmp/.mount_x/stenoai' }),
    '/home/u/Apps/Steno.AppImage'
  );
  assert.strictEqual(launchExecutable({ env: {}, execPath: '/opt/Steno/stenoai' }), '/opt/Steno/stenoai');
});

test('Exec arguments are quoted per the Desktop Entry spec', () => {
  assert.strictEqual(quoteExecArg('/opt/Steno/stenoai'), '/opt/Steno/stenoai');
  assert.strictEqual(quoteExecArg('/home/u/My Apps/Steno.AppImage'), '"/home/u/My Apps/Steno.AppImage"');
  // % starts a field code, so a literal one is doubled.
  assert.strictEqual(quoteExecArg('/home/u/100%/Steno.AppImage'), '/home/u/100%%/Steno.AppImage');
  // Inside quotes " ` $ \ get a backslash; the string-level escape then
  // doubles every backslash, so a literal backslash is four in the file.
  assert.strictEqual(quoteExecArg('/a/$x"`\\b'), '"/a/\\\\$x\\\\"\\\\`\\\\\\\\b"');
});

test('arguments that would break out of the Exec line are refused', () => {
  assert.strictEqual(quoteExecArg('/tmp/x\nExec=evil'), null);
  assert.strictEqual(quoteExecArg('/tmp/x\rY'), null);
  assert.strictEqual(quoteExecArg(''), null);
  assert.strictEqual(buildAutostartDesktopEntry({ executable: '/tmp/x\nY' }), null);
});

test('the autostart entry launches hidden', () => {
  const entry = buildAutostartDesktopEntry({ executable: '/home/u/My Apps/Steno.AppImage' });
  assert.match(entry, /^\[Desktop Entry\]\n/);
  assert.match(entry, /\nExec="\/home\/u\/My Apps\/Steno.AppImage" --hidden\n/);
  assert.match(entry, /\nType=Application\n/);
});

test('the tray probe asks the watcher whether a StatusNotifier host is registered', () => {
  // A watcher can own its bus name with no host (no tray) behind it, so the
  // probe reads IsStatusNotifierHostRegistered rather than the name's owner.
  assert.deepStrictEqual(STATUS_NOTIFIER_PROBE_ARGS.slice(-2), [
    'org.kde.StatusNotifierWatcher',
    'IsStatusNotifierHostRegistered',
  ]);
  assert.ok(STATUS_NOTIFIER_PROBE_ARGS.includes('org.freedesktop.DBus.Properties.Get'));
  assert.strictEqual(parseHostRegistered('(<true>,)\n'), true);
  for (const out of ['(<false>,)\n', '(true,)\n', '', undefined, 'Error: ...']) {
    assert.strictEqual(parseHostRegistered(out), false);
  }
});

// --- applyLinuxLoginItem with injected side effects ---

function fakeFs({ manifest } = {}) {
  const calls = [];
  return {
    calls,
    readFileSync: (p) => {
      calls.push(['read', p]);
      if (manifest === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return manifest;
    },
    mkdirSync: (p, o) => calls.push(['mkdir', p, o]),
    writeFileSync: (p, data) => calls.push(['write', p, data]),
    rmSync: (p, o) => calls.push(['rm', p, o]),
  };
}

const base = { env: {}, homedir: '/home/u', execPath: '/opt/Steno/stenoai' };

test('AppImage/.deb: enabling writes the autostart entry', () => {
  const fs = fakeFs();
  const result = applyLinuxLoginItem({ ...base, enabled: true, fs });
  assert.strictEqual(result, 'wrote');
  assert.deepStrictEqual(fs.calls[0], ['mkdir', '/home/u/.config/autostart', { recursive: true }]);
  assert.strictEqual(fs.calls[1][1], '/home/u/.config/autostart/stenoai.desktop');
  assert.match(fs.calls[1][2], /\nExec=\/opt\/Steno\/stenoai --hidden\n/);
});

test('AppImage/.deb: disabling removes the entry, missing or not', () => {
  const fs = fakeFs();
  const result = applyLinuxLoginItem({ ...base, enabled: false, fs });
  assert.strictEqual(result, 'removed');
  assert.deepStrictEqual(fs.calls, [['rm', '/home/u/.config/autostart/stenoai.desktop', { force: true }]]);
});

test('an unwritable executable path writes nothing', () => {
  const fs = fakeFs();
  const logs = [];
  const result = applyLinuxLoginItem({
    ...base,
    env: { APPIMAGE: '/tmp/a\nb.AppImage' },
    enabled: true,
    fs,
    log: (m) => logs.push(m),
  });
  assert.strictEqual(result, 'skipped');
  assert.deepStrictEqual(fs.calls, []);
  assert.strictEqual(logs.length, 1);
});

test('a filesystem error is reported, never thrown', () => {
  const fs = { ...fakeFs(), mkdirSync: () => { throw new Error('EACCES'); } };
  const logs = [];
  const result = applyLinuxLoginItem({
    ...base, enabled: true, fs, log: (m) => logs.push(m),
  });
  assert.strictEqual(result, 'failed');
  assert.match(logs[0], /EACCES/);
});

// --- launchOnLoginState ---

test('macOS and Windows show the saved setting, which startup re-applies', () => {
  for (const platform of ['darwin', 'win32']) {
    for (const configured of [true, false]) {
      assert.deepStrictEqual(
        launchOnLoginState({ platform, isFlatpak: false, configured, registeredOnLinux: false }),
        { supported: true, enabled: configured }
      );
    }
  }
});

test('a Flatpak does not offer launch on login and never reports it on', () => {
  assert.deepStrictEqual(
    launchOnLoginState({ platform: 'linux', isFlatpak: true, configured: true, registeredOnLinux: true }),
    { supported: false, enabled: false }
  );
});

test('Linux shows on only while the entry exists, never from the default alone', () => {
  // An upgrade keeps launch_on_login: true from the config default, but no
  // entry was ever written; the switch must say off until the user turns it on.
  // An entry removed outside Steno reads as off too.
  const state = (configured, registeredOnLinux) =>
    launchOnLoginState({ platform: 'linux', isFlatpak: false, configured, registeredOnLinux });
  assert.deepStrictEqual(state(true, false), { supported: true, enabled: false });
  assert.deepStrictEqual(state(true, true), { supported: true, enabled: true });
  assert.deepStrictEqual(state(false, true), { supported: true, enabled: false });
});

test('an entry the desktop disabled does not count as registered', () => {
  const entry = buildAutostartDesktopEntry({ executable: '/opt/Steno/stenoai' });
  assert.strictEqual(autostartEntryEnabled(entry), true);
  assert.strictEqual(autostartEntryEnabled(`${entry}Hidden=true\n`), false);
  assert.strictEqual(
    autostartEntryEnabled(entry.replace('X-GNOME-Autostart-enabled=true', 'X-GNOME-Autostart-enabled=false')),
    false
  );
  assert.strictEqual(autostartEntryEnabled(null), false);
});
