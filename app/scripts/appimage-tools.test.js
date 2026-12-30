'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { getAppImageTools } = require('app-builder-lib/out/toolsets/linux');
const { Arch } = require('builder-util');
const { log } = require('builder-util/out/log');
const { useTrimmedAppImageTools } = require('./appimage-tools');

// Its log on stdout would get into the test runner's own output.
log.stream = process.stderr;

const LIBRARIES = ['libXss', 'libXtst', 'libappindicator3', 'libgconf-2', 'libindicator3', 'libnotify'];

function fakeTools(t, libraries) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'steno-appimage-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'runtimes'));
  fs.mkdirSync(path.join(root, 'lib/x64'), { recursive: true });
  for (const file of ['mksquashfs', 'desktop-file-validate', 'runtimes/runtime-x64']) {
    fs.writeFileSync(path.join(root, file), file, { mode: 0o755 });
  }
  for (const name of libraries) {
    fs.writeFileSync(path.join(root, 'lib/x64', `${name}.so.4.0.0`), name);
    fs.symlinkSync(`${name}.so.4.0.0`, path.join(root, 'lib/x64', `${name}.so.4`));
  }
  const before = process.env.APPIMAGE_TOOLS_PATH;
  t.after(() => {
    if (before === undefined) delete process.env.APPIMAGE_TOOLS_PATH;
    else process.env.APPIMAGE_TOOLS_PATH = before;
  });
  process.env.APPIMAGE_TOOLS_PATH = root;
  return root;
}

test('electron-builder gets its tools with libnotify as the only library', { skip: process.platform === 'win32' }, async (t) => {
  const root = fakeTools(t, LIBRARIES);
  await useTrimmedAppImageTools('1.0.3', Arch.x64);

  const tools = await getAppImageTools('1.0.3', Arch.x64);
  assert.notEqual(path.dirname(tools.mksquashfs), root);
  assert.deepEqual(fs.readdirSync(tools.runtimeLibraries).sort(), ['libnotify.so.4', 'libnotify.so.4.0.0']);
  assert.equal(fs.readlinkSync(path.join(tools.runtimeLibraries, 'libnotify.so.4')), 'libnotify.so.4.0.0');
  assert.equal(fs.statSync(tools.mksquashfs).mode & 0o111, 0o111);
  assert.equal(fs.readdirSync(path.join(root, 'lib/x64')).length, 2 * LIBRARIES.length);
});

test('the build stops when libnotify is gone', { skip: process.platform === 'win32' }, async (t) => {
  fakeTools(t, ['libXss']);
  await assert.rejects(useTrimmedAppImageTools('1.0.3', Arch.x64), /No libnotify/);
});
