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
  STATUS_NOTIFIER_PROBE_ARGS,
  parseHostRegistered,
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

function fakeSpawn({ exitCode = 0, error } = {}) {
  const calls = [];
  const spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const handlers = {};
    const proc = { on: (ev, fn) => { handlers[ev] = fn; return proc; } };
    setImmediate(() => {
      if (error) handlers.error?.(error);
      else handlers.exit?.(exitCode);
    });
    return proc;
  };
  return { spawn, calls };
}

const base = { env: {}, homedir: '/home/u', execPath: '/opt/Steno/stenoai' };

test('AppImage/.deb: enabling writes the autostart entry', () => {
  const fs = fakeFs();
  const { spawn, calls } = fakeSpawn();
  const result = applyLinuxLoginItem({ ...base, enabled: true, isFlatpak: false, fs, spawn });
  assert.strictEqual(result, 'wrote');
  assert.deepStrictEqual(fs.calls[0], ['mkdir', '/home/u/.config/autostart', { recursive: true }]);
  assert.strictEqual(fs.calls[1][1], '/home/u/.config/autostart/stenoai.desktop');
  assert.match(fs.calls[1][2], /\nExec=\/opt\/Steno\/stenoai --hidden\n/);
  assert.strictEqual(calls.length, 0);
});

test('AppImage/.deb: disabling removes the entry, missing or not', () => {
  const fs = fakeFs();
  const result = applyLinuxLoginItem({ ...base, enabled: false, isFlatpak: false, fs, spawn: fakeSpawn().spawn });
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
    isFlatpak: false,
    fs,
    spawn: fakeSpawn().spawn,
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
    ...base, enabled: true, isFlatpak: false, fs, spawn: fakeSpawn().spawn, log: (m) => logs.push(m),
  });
  assert.strictEqual(result, 'failed');
  assert.match(logs[0], /EACCES/);
});

test('Flatpak: asks the portal with the manifest command, writes no file', () => {
  const fs = fakeFs({ manifest: '{"command":"steno"}' });
  const { spawn, calls } = fakeSpawn();
  const result = applyLinuxLoginItem({ ...base, enabled: true, isFlatpak: true, fs, spawn });
  assert.strictEqual(result, 'portal');
  assert.strictEqual(calls[0].cmd, 'gdbus');
  assert.match(calls[0].args.at(-1), /'commandline': <\['steno', '--hidden'\]>/);
  assert.deepStrictEqual(fs.calls, [['read', '/app/manifest.json']]);
});

test('Flatpak without a manifest lets the portal use the default command', () => {
  const { spawn, calls } = fakeSpawn();
  applyLinuxLoginItem({ ...base, enabled: true, isFlatpak: true, fs: fakeFs(), spawn });
  assert.doesNotMatch(calls[0].args.at(-1), /commandline/);
});

test('Flatpak: a missing gdbus or a failed request is logged', async () => {
  const logs = [];
  const missing = fakeSpawn({ error: new Error('spawn gdbus ENOENT') });
  applyLinuxLoginItem({ ...base, enabled: true, isFlatpak: true, fs: fakeFs(), spawn: missing.spawn, log: (m) => logs.push(m) });
  const failed = fakeSpawn({ exitCode: 1 });
  applyLinuxLoginItem({ ...base, enabled: false, isFlatpak: true, fs: fakeFs(), spawn: failed.spawn, log: (m) => logs.push(m) });
  await new Promise((r) => setImmediate(r));
  assert.match(logs[0], /ENOENT/);
  assert.match(logs[1], /code 1/);
});
