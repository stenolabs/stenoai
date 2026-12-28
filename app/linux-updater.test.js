'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { INSTALLED_EXECUTABLE, setUpLinuxUpdater } = require('./linux-updater');

function setUp(options) {
  const seen = { commands: [], spawned: [], relaunched: [] };
  const updater = {
    app: { relaunch: () => assert.fail('with the old arguments') },
    isUpdaterActive: () => true,
    runCommandWithSudoIfNeeded: (command) => { seen.commands.push(command); },
    doInstall: () => { seen.commands.push(['own']); return true; },
    updateInfoAndProvider: { info: { version: '0.10.0' } },
    spawnLog: async (command, args, env) => { seen.spawned.push([command, args, env.APPIMAGE_SILENT_INSTALL]); },
  };
  setUpLinuxUpdater(updater, { app: { relaunch: (o) => seen.relaunched.push(o) }, getInstalledVersion: () => '0.9.9', hasRepository: () => false, ...options });
  return { updater, seen };
}

test('a .deb is installed with one prompt, and a cancelled one installs nothing', () => {
  const { updater, seen } = setUp({ packageType: 'deb', execPath: INSTALLED_EXECUTABLE });
  updater.installerPath = '/cache/steno.deb';
  assert.equal(updater.doInstall({ isForceRunAfter: true }), true);
  assert.equal(seen.commands.length, 1);
  assert.equal(seen.commands[0].join(' '), 'env DEBIAN_FRONTEND=noninteractive apt-get install -y /cache/steno.deb');
  assert.deepEqual(seen.relaunched, [{ args: [] }]);

  updater.runCommandWithSudoIfNeeded = () => { throw new Error('Command pkexec exited with code 126'); };
  assert.throws(() => updater.doInstall({ isForceRunAfter: true }), /126/);
  assert.equal(seen.relaunched.length, 1);
});

test('an .rpm is installed as before, and restarts without the old arguments', () => {
  const { updater, seen } = setUp({ packageType: 'rpm', execPath: INSTALLED_EXECUTABLE });
  assert.equal(updater.doInstall({}), true);
  assert.deepEqual(seen.commands, [['own']]);
  updater.app.relaunch();
  assert.deepEqual(seen.relaunched, [{ args: [] }]);
});

test('what the system has updated meanwhile is only restarted', () => {
  for (const packageType of ['deb', 'rpm']) {
    for (const [version, installs] of [['0.9.10', true], ['0.10.0', false], ['0.10.1', false]]) {
      const { updater, seen } = setUp({ packageType, execPath: INSTALLED_EXECUTABLE, getInstalledVersion: () => version });
      updater.installerPath = '/cache/steno';
      assert.equal(updater.doInstall({ isForceRunAfter: true }), true);
      assert.equal(seen.commands.length, installs ? 1 : 0, `${packageType} ${version}`);
      if (!installs) assert.deepEqual(seen.relaunched, [{ args: [] }]);
    }
  }
});

test('without knowing what is installed, nothing is', () => {
  for (const getInstalledVersion of [() => '', () => { throw new Error('rpm failed'); }]) {
    const { updater, seen } = setUp({ packageType: 'rpm', execPath: INSTALLED_EXECUTABLE, getInstalledVersion });
    assert.throws(() => updater.doInstall({ isForceRunAfter: true }));
    assert.deepEqual(seen, { commands: [], spawned: [], relaunched: [] });
  }
});

test('only what the package manager installed is updated through it', () => {
  for (const packageType of ['deb', 'rpm']) {
    assert.equal(setUp({ packageType, execPath: INSTALLED_EXECUTABLE }).updater.isUpdaterActive(), true);
    assert.equal(setUp({ packageType, execPath: '/home/me/Steno/stenoai' }).updater.isUpdaterActive(), false);
    const byDnf = setUp({ packageType, execPath: INSTALLED_EXECUTABLE, hasRepository: () => true });
    assert.equal(byDnf.updater.isUpdaterActive(), false);
  }
});

// chmod and rename work differently on Windows, where this never runs.
const onPosix = { skip: process.platform === 'win32' };

function appImage(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steno updater '));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'stenoAI-linux-0.9.8-x86_64.AppImage');
  const update = path.join(dir, 'update.AppImage');
  fs.writeFileSync(file, 'old');
  fs.writeFileSync(update, 'new');
  fs.chmodSync(update, 0o755);
  const { updater, seen } = setUp({ packageType: null, env: { APPIMAGE: file } });
  updater.downloadedUpdateHelper = { file: update };
  return { dir, file, updater, seen };
}

test('an AppImage keeps its name, and is started only to restart', onPosix, (t) => {
  for (const isForceRunAfter of [true, false]) {
    const { file, updater, seen } = appImage(t);
    assert.equal(updater.doInstall({ isForceRunAfter }), true);
    assert.equal(fs.readFileSync(file, 'utf8'), 'new');
    assert.equal(fs.statSync(file).mode & 0o111, 0o111);
    assert.deepEqual(seen.spawned, isForceRunAfter ? [[file, [], 'true']] : []);
  }
});

test('an AppImage update from another file system is complete or not there', onPosix, (t) => {
  const { rename, copy } = { rename: fs.renameSync, copy: fs.copyFileSync };
  t.after(() => { fs.renameSync = rename; fs.copyFileSync = copy; });
  for (const fits of [true, false]) {
    const { dir, file, updater } = appImage(t);
    fs.renameSync = (from, to) => {
      if (from.endsWith('update.AppImage')) throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
      rename(from, to);
    };
    fs.copyFileSync = (from, to, mode) => {
      if (fits) return copy(from, to, mode);
      fs.writeFileSync(to, 'n');
      throw new Error('ENOSPC');
    };
    if (fits) updater.doInstall({});
    else assert.throws(() => updater.doInstall({}), /ENOSPC/);
    assert.equal(fs.readFileSync(file, 'utf8'), fits ? 'new' : 'old');
    assert.deepEqual(fs.readdirSync(dir).sort(), [path.basename(file), ...(fits ? [] : ['update.AppImage'])]);
  }
});

test('an AppImage stays when its update is gone, and is left alone where it cannot be replaced', onPosix, (t) => {
  const { file, updater } = appImage(t);
  updater.downloadedUpdateHelper = { file: `${file}.gone` };
  assert.throws(() => updater.doInstall({}), /ENOENT/);
  assert.equal(fs.readFileSync(file, 'utf8'), 'old');
  assert.equal(updater.isUpdaterActive(), true);
  assert.equal(setUp({ packageType: null, env: { APPIMAGE: '/nowhere/steno.AppImage' } }).updater.isUpdaterActive(), false);
});
