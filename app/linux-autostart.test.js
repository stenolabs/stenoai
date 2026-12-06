'use strict';

const { test } = require('node:test');
const assert = require('node:assert');

const {
  AUTOSTART_FILE,
  autostartDir,
  quoteExecArg,
  launchExecutable,
  buildAutostartDesktopEntry,
  buildBackgroundPortalArgs,
  flatpakCommandFromManifest,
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
  assert.strictEqual(quoteExecArg('/a/$x"`\\'), '"/a/\\$x\\"\\`\\\\"');
});

test('the autostart entry launches hidden', () => {
  const entry = buildAutostartDesktopEntry({ executable: '/home/u/My Apps/Steno.AppImage' });
  assert.match(entry, /^\[Desktop Entry\]\n/);
  assert.match(entry, /\nExec="\/home\/u\/My Apps\/Steno.AppImage" --hidden\n/);
  assert.match(entry, /\nType=Application\n/);
});

test('portal request enables autostart with the Flatpak launcher and --hidden', () => {
  const args = buildBackgroundPortalArgs({ enabled: true, command: 'steno', reason: "Steno's login" });
  assert.deepStrictEqual(args.slice(0, 8), [
    'call',
    '--session',
    '--dest', 'org.freedesktop.portal.Desktop',
    '--object-path', '/org/freedesktop/portal/desktop',
    '--method', 'org.freedesktop.portal.Background.RequestBackground',
  ]);
  assert.strictEqual(args[8], '');
  assert.strictEqual(
    args[9],
    "{'autostart': <true>, 'reason': <'Steno\\'s login'>, 'commandline': <['steno', '--hidden']>}"
  );
});

test('portal request without a known command omits commandline', () => {
  const args = buildBackgroundPortalArgs({ enabled: true, command: null, reason: 'r' });
  assert.strictEqual(args[9], "{'autostart': <true>, 'reason': <'r'>}");
});

test('portal request disables autostart', () => {
  const args = buildBackgroundPortalArgs({ enabled: false, command: 'steno', reason: 'r' });
  assert.strictEqual(args[9], "{'autostart': <false>, 'reason': <'r'>}");
});

test('manifest command is read only when it is a plain command name', () => {
  assert.strictEqual(flatpakCommandFromManifest('{"command":"steno"}'), 'steno');
  assert.strictEqual(flatpakCommandFromManifest('{"command":"rm -rf /"}'), null);
  assert.strictEqual(flatpakCommandFromManifest('{}'), null);
  assert.strictEqual(flatpakCommandFromManifest('not json'), null);
});
