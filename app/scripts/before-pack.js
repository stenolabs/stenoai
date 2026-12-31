'use strict';

// electron-builder beforePack hook: build the Steno MCP server bundle and
// Steno.mcpb into steno-mcp/dist, which extraResources copies into the app's
// resources/steno-mcp. Runs for every package.json and CI-config build, so no
// workflow can package the app without it. Idempotent; runs once per arch.
// AppImages also leave out the libraries electron-builder would add.
module.exports = async function beforePack(context) {
  const { targets, packager, arch } = context;
  if (context?.electronPlatformName === 'win32') {
    const fs = require('fs');
    const path = require('path');
    const helper = path.resolve(__dirname, '../../bin/mic-monitor.exe');
    if (!fs.existsSync(helper)) throw new Error('Build the Windows meeting monitor with scripts/build-mic-monitor-windows.ps1 before packaging.');
    const binary = fs.readFileSync(helper);
    const pe = binary.readUInt32LE(0x3c);
    const machine = binary.readUInt16LE(pe + 4);
    const expected = context.arch === 3 ? 0xaa64 : 0x8664;
    if (machine !== expected) throw new Error('Windows meeting monitor architecture does not match the application target.');
  }
  const { buildStenoMcp } = await import('./build-steno-mcp.mjs');
  await buildStenoMcp();
  if (targets.some((target) => target.name.toLowerCase() === 'appimage')) {
    const { useAppImageToolsWithoutLibraries } = require('./appimage-tools');
    await useAppImageToolsWithoutLibraries(packager.config.toolsets?.appimage, arch);
  }
};
