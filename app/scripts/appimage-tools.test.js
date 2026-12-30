'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { getAppImageTools } = require('app-builder-lib/out/toolsets/linux');
const { Arch } = require('builder-util');
const { log } = require('builder-util/out/log');
const { useAppImageToolsWithoutLibraries } = require('./appimage-tools');

// Its log on stdout would get into the test runner's own output.
log.stream = process.stderr;

function fakeTools(t, { linked = false } = {}) {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'steno-appimage-test-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'tools');
  const libraries = path.join(parent, 'libraries');
  fs.mkdirSync(path.join(root, 'runtimes'), { recursive: true });
  fs.mkdirSync(root, { recursive: true });
  if (linked) {
    fs.mkdirSync(path.join(parent, 'lib'));
    fs.symlinkSync('../lib', path.join(root, 'lib'));
  }
  fs.mkdirSync(path.join(root, 'lib/arm64'), { recursive: true });
  fs.writeFileSync(path.join(root, 'lib/arm64/libindicator3.so.7'), 'library');
  fs.mkdirSync(libraries);
  for (const file of ['mksquashfs', 'desktop-file-validate', 'runtimes/runtime-x64', 'runtimes/runtime-arm64']) {
    fs.writeFileSync(path.join(root, file), file, { mode: 0o755 });
  }
  fs.writeFileSync(path.join(libraries, 'libindicator3.so.7.0.0'), 'library');
  fs.symlinkSync('libindicator3.so.7.0.0', path.join(libraries, 'libindicator3.so.7'));
  if (linked) {
    fs.symlinkSync(libraries, path.join(root, 'lib/x64'));
    fs.symlinkSync(root, path.join(parent, 'link'));
  } else {
    fs.cpSync(libraries, path.join(root, 'lib/x64'), { recursive: true, verbatimSymlinks: true });
  }
  const before = process.env.APPIMAGE_TOOLS_PATH;
  t.after(() => {
    if (before === undefined) delete process.env.APPIMAGE_TOOLS_PATH;
    else process.env.APPIMAGE_TOOLS_PATH = before;
  });
  process.env.APPIMAGE_TOOLS_PATH = linked ? path.join(parent, 'link') : root;
  return root;
}

for (const linked of [false, true]) {
  test(`electron-builder gets its tools without libraries${linked ? ', also when they are links' : ''}`, { skip: process.platform === 'win32' }, async (t) => {
    const root = fakeTools(t, { linked });
    await useAppImageToolsWithoutLibraries('1.0.3', Arch.x64);

    const tools = await getAppImageTools('1.0.3', Arch.x64);
    assert.notEqual(path.dirname(tools.mksquashfs), root);
    assert.deepEqual(fs.readdirSync(tools.runtimeLibraries), []);
    assert.equal(fs.statSync(tools.mksquashfs).mode & 0o111, 0o111);
    assert.deepEqual(fs.readdirSync(path.join(root, 'lib/x64')).sort(), ['libindicator3.so.7', 'libindicator3.so.7.0.0']);
  });
}

test('several architectures can be packed in one run', { skip: process.platform === 'win32' }, async (t) => {
  fakeTools(t);
  await useAppImageToolsWithoutLibraries('1.0.3', Arch.x64);
  await useAppImageToolsWithoutLibraries('1.0.3', Arch.arm64);

  for (const arch of [Arch.x64, Arch.arm64]) {
    const tools = await getAppImageTools('1.0.3', arch);
    assert.deepEqual(fs.readdirSync(tools.runtimeLibraries), []);
  }
});
