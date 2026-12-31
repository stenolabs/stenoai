'use strict';

// electron-builder beforePack hook: build the Steno MCP server bundle and
// Steno.mcpb into steno-mcp/dist, which extraResources copies into the app's
// resources/steno-mcp. Runs for every package.json and CI-config build, so no
// workflow can package the app without it. Idempotent; runs once per arch.
// For an AppImage it also leaves out the libraries electron-builder would add.
module.exports = async function beforePack({ targets, packager, arch }) {
  const { buildStenoMcp } = await import('./build-steno-mcp.mjs');
  await buildStenoMcp();
  if (targets.some((target) => target.name.toLowerCase() === 'appimage')) {
    const { useAppImageToolsWithoutLibraries } = require('./appimage-tools');
    await useAppImageToolsWithoutLibraries(packager.config.toolsets?.appimage, arch);
  }
};
