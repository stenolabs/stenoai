'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// electron-builder puts a few old system libraries into every AppImage. Electron
// only looks for libnotify. The others are left over from earlier versions, and
// two of them could not ship with Steno: libindicator is GPL-3.0, and
// libappindicator needs it.
const isNeeded = (name) => name.startsWith('libnotify.so.');

// Makes electron-builder pack its AppImages from a copy of its tools that holds
// only the needed libraries, through its own APPIMAGE_TOOLS_PATH setting.
async function useTrimmedAppImageTools(toolsVersion, arch) {
  const { getAppImageTools } = require('app-builder-lib/out/toolsets/linux');
  const { runtimeLibraries } = await getAppImageTools(toolsVersion, arch);
  // <tools>/lib/<arch>
  const original = path.resolve(runtimeLibraries, '..', '..');
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'steno-appimage-tools-'));
  process.once('exit', () => fs.rmSync(copy, { recursive: true, force: true }));
  fs.cpSync(original, copy, { recursive: true, verbatimSymlinks: true });

  const libraries = path.join(copy, path.relative(original, runtimeLibraries));
  for (const name of fs.readdirSync(libraries)) {
    if (!isNeeded(name)) fs.rmSync(path.join(libraries, name));
  }
  if (fs.readdirSync(libraries).length === 0) {
    throw new Error(`No libnotify in electron-builder's AppImage tools (${runtimeLibraries})`);
  }
  process.env.APPIMAGE_TOOLS_PATH = copy;
  return libraries;
}

module.exports = { useTrimmedAppImageTools };
