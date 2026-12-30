'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// electron-builder puts a few old system libraries into every AppImage. Electron
// looks for only one of them, libnotify, and does better with the system's own,
// which this old one would hide. libindicator is GPL-3.0 and could not ship with
// Steno at all.
//
// Makes electron-builder pack its AppImages from a copy of its tools without any
// of them, through its own APPIMAGE_TOOLS_PATH setting.
async function useAppImageToolsWithoutLibraries(toolsVersion, arch) {
  const { getAppImageTools } = require('app-builder-lib/out/toolsets/linux');
  const { runtimeLibraries } = await getAppImageTools(toolsVersion, arch);
  // <tools>/lib/<arch>
  const original = path.dirname(path.dirname(runtimeLibraries));
  const copy = fs.mkdtempSync(path.join(os.tmpdir(), 'steno-appimage-tools-'));
  process.once('exit', () => fs.rmSync(copy, { recursive: true, force: true }));
  fs.cpSync(fs.realpathSync(original), copy, { recursive: true, verbatimSymlinks: true });

  // New folders, not emptied ones: they could be links to the original. One for
  // every architecture, because electron-builder can pack several in one run.
  const libraries = path.join(copy, 'lib');
  const architectures = fs.readdirSync(path.dirname(runtimeLibraries));
  fs.rmSync(libraries, { recursive: true });
  for (const name of architectures) fs.mkdirSync(path.join(libraries, name), { recursive: true });
  process.env.APPIMAGE_TOOLS_PATH = copy;
}

module.exports = { useAppImageToolsWithoutLibraries };
