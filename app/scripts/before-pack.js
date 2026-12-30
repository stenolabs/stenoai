'use strict';

// electron-builder beforePack hook: build the Steno MCP server bundle and
// Steno.mcpb into steno-mcp/dist, which extraResources copies into the app's
// resources/steno-mcp. Runs for every package.json and CI-config build, so no
// workflow can package the app without it. Idempotent; runs once per arch.
// For an AppImage it also trims the libraries electron-builder adds to it.
module.exports = async function beforePack({ targets, packager, arch }) {
  const { buildStenoMcp } = await import('./build-steno-mcp.mjs');
  await buildStenoMcp();
  if (targets.some((target) => target.name.toLowerCase() === 'appimage')) {
    const { useTrimmedAppImageTools } = require('./appimage-tools');
    await useTrimmedAppImageTools(packager.config.toolsets?.appimage, arch);
  }
};
