#!/usr/bin/env node
// Builds the Steno MCP server for packaging:
//
//   steno-mcp/dist/server/index.mjs   one self-contained ESM file (SDK bundled)
//   steno-mcp/dist/manifest.json      MCPB manifest (spec 0.3)
//   steno-mcp/dist/icon.png
//   steno-mcp/dist/THIRD_PARTY_LICENSES.txt  licences of the packages bundled
//                                     into index.mjs (#695)
//   steno-mcp/dist/Steno.mcpb         zip of the four above, for Claude Desktop
//
// electron-builder copies steno-mcp/dist to resources/steno-mcp (extraResources),
// so the packaged app ships both the server Steno's own Electron runs with
// ELECTRON_RUN_AS_NODE=1 (Claude Code, Codex, Cursor) and the .mcpb that
// Claude Desktop installs and runs with its own Node.
//
// Run directly (`npm run build:mcp`) or via the electron-builder beforePack hook.
// `--out <dir>` writes elsewhere (tests).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { writeZip } from './zip-store.mjs';

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(APP_DIR, 'steno-mcp');

export function buildManifest(version) {
  return {
    manifest_version: '0.3',
    name: 'steno',
    display_name: 'Steno',
    version,
    description: 'Read-only access to your Steno meeting notes, on this device.',
    long_description:
      'Search your Steno meetings, read notes and transcripts, and list action items. ' +
      'The server reads the notes Steno stores on this computer. It is read-only and makes no network connections. ' +
      'Choose which folders it can see, and whether transcripts are included, in Steno under Connect.',
    author: { name: 'Steno', url: 'https://stenoai.co' },
    homepage: 'https://github.com/stenolabs/stenoai',
    repository: { type: 'git', url: 'https://github.com/stenolabs/stenoai.git' },
    icon: 'icon.png',
    license: 'MIT',
    keywords: ['meetings', 'notes', 'transcripts', 'local'],
    server: {
      type: 'node',
      entry_point: 'server/index.mjs',
      mcp_config: {
        command: 'node',
        args: ['${__dirname}/server/index.mjs'],
        env: {},
      },
    },
    tools: [
      { name: 'search_meetings', description: 'Search meeting notes and transcripts.' },
      { name: 'get_note', description: 'Get one meeting note as Markdown.' },
      { name: 'get_transcript', description: 'Get one meeting transcript.' },
      { name: 'list_action_items', description: 'List action items across meetings.' },
      { name: 'list_folders', description: 'List the folders shared with assistants.' },
    ],
    compatibility: {
      platforms: ['darwin', 'win32', 'linux'],
      runtimes: { node: '>=20.0.0' },
    },
  };
}

// LICENSE, LICENSE.md, LICENSE-MIT, LICENCE.APACHE2, COPYING.LESSER, UNLICENSE ...
const LICENSE_FILE = /^(un)?licen[cs]e([.-][\w.-]+)?$|^copying([.-][\w.-]+)?$/i;
// license.js, license.json and the like are code, not licence texts.
const CODE_FILE = /\.([cm]?[jt]sx?|json|map|html?|css|ya?ml|pdf|png|svg)$/i;
// Apache-2.0 section 4(d): a NOTICE file travels with the licence.
const NOTICE_FILE = /^notice([.-][\w.-]+)?$/i;
const byCodePoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// The npm packages Rollup took code from, read from the build's own module
// list, so the licence file follows exactly what is in index.mjs. `modules`
// maps module id to { renderedLength }, as in a Rollup output chunk.
export function bundledPackages(modules) {
  const roots = new Map();
  for (const [id, info] of Object.entries(modules)) {
    if (info && info.renderedLength === 0) continue; // tree-shaken away
    // Plugins prefix ids with \0 and sometimes a "name:" namespace.
    // A namespace has two characters at least, so a drive letter (C:) stays.
    const file = id.replace(/\\/g, '/').replace(/^\0(?:[\w-]{2,}:)?/, '').split('?')[0];
    const at = file.lastIndexOf('/node_modules/');
    if (at === -1) continue;
    const rest = file.slice(at + '/node_modules/'.length).split('/');
    if (rest[0].startsWith('.')) continue; // .vite, .cache: no package
    const depth = rest[0].startsWith('@') ? 2 : 1;
    const root = file.slice(0, at + '/node_modules/'.length) + rest.slice(0, depth).join('/');
    roots.set(root, true);
  }
  const packages = new Map();
  for (const root of [...roots.keys()].sort(byCodePoint)) {
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const key = `${pkg.name}@${pkg.version}`;
    const files = fs
      .readdirSync(root)
      .filter((name) => (LICENSE_FILE.test(name) || NOTICE_FILE.test(name)) && !CODE_FILE.test(name))
      .filter((name) => fs.statSync(path.join(root, name), { throwIfNoEntry: false })?.isFile())
      .sort(byCodePoint);
    const read = (name) => fs.readFileSync(path.join(root, name), 'utf8').replace(/\r\n?/g, '\n').trim();
    const licenses = files.filter((name) => LICENSE_FILE.test(name)).map(read).filter(Boolean);
    if (!licenses.length) throw new Error(`steno-mcp: ${key} is bundled but ships no licence file`);
    const notices = files.filter((name) => NOTICE_FILE.test(name)).map(read).filter(Boolean);
    const declared =
      typeof pkg.license === 'string'
        ? pkg.license
        : pkg.license?.type ?? (Array.isArray(pkg.licenses) ? pkg.licenses.map((l) => l.type ?? l).join(' OR ') : 'see below');
    const texts = [...licenses, ...notices];
    const seen = packages.get(key);
    if (seen) {
      // Another copy of the same version: keep whatever text it adds.
      for (const t of texts) if (!seen.texts.includes(t)) seen.texts.push(t);
      if (seen.license === 'see below') seen.license = declared;
      continue;
    }
    packages.set(key, { name: pkg.name, version: pkg.version, license: declared, texts });
  }
  return [...packages.values()]
    .map(({ texts, ...rest }) => ({ ...rest, text: texts.join('\n\n') }))
    .sort((a, b) => byCodePoint(a.name, b.name) || byCodePoint(a.version, b.version));
}

export function licensesText(packages) {
  const intro =
    'The Steno MCP server (server/index.mjs) bundles the following npm packages. ' +
    'Their licence texts follow, one block per package.';
  const blocks = packages.map(({ name, version, license, text }) => `${name}@${version} (${license})\n\n${text}`);
  return `${intro}\n\n-----\n${blocks.join('\n\n-----\n')}\n`;
}

export async function buildStenoMcp({ outDir = path.join(SRC, 'dist'), quiet = false } = {}) {
  const version = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package.json'), 'utf8')).version;
  fs.rmSync(outDir, { recursive: true, force: true });
  const result = await build({
    configFile: false,
    root: SRC,
    logLevel: quiet ? 'silent' : 'warn',
    resolve: { conditions: ['node', 'import'] },
    ssr: { noExternal: true, target: 'node' },
    build: {
      ssr: path.join(SRC, 'index.mjs'),
      outDir: path.join(outDir, 'server'),
      emptyOutDir: true,
      target: 'node20',
      minify: false,
      sourcemap: false,
      rollupOptions: {
        // zod's own build notes trip Rollup's comment-position check; harmless.
        onwarn(warning, warn) {
          if (warning.code !== 'INVALID_ANNOTATION') warn(warning);
        },
        output: { format: 'es', entryFileNames: 'index.mjs', inlineDynamicImports: true },
      },
    },
  });
  // The version placeholder is a string literal, not an identifier, so swap it
  // after bundling rather than through `define`.
  const bundlePath = path.join(outDir, 'server', 'index.mjs');
  const bundled = fs.readFileSync(bundlePath, 'utf8');
  if (!bundled.includes('__STENO_VERSION__')) throw new Error('version placeholder missing from bundle');
  fs.writeFileSync(bundlePath, bundled.split('__STENO_VERSION__').join(version));

  const manifest = `${JSON.stringify(buildManifest(version), null, 2)}\n`;
  fs.writeFileSync(path.join(outDir, 'manifest.json'), manifest);
  const icon = fs.readFileSync(path.join(APP_DIR, 'build', 'icon.png'));
  fs.writeFileSync(path.join(outDir, 'icon.png'), icon);

  const outputs = (Array.isArray(result) ? result : [result]).flatMap((r) => r.output);
  // A module counts when any chunk renders it.
  const modules = {};
  for (const chunk of outputs) {
    for (const [id, info] of Object.entries(chunk.modules ?? {})) {
      const length = Math.max(modules[id]?.renderedLength ?? 0, info?.renderedLength ?? 0);
      modules[id] = { renderedLength: length };
    }
  }
  const packages = bundledPackages(modules);
  if (!packages.length) throw new Error('steno-mcp: no bundled packages found; the licence list would be empty');
  const licenses = Buffer.from(licensesText(packages));
  fs.writeFileSync(path.join(outDir, 'THIRD_PARTY_LICENSES.txt'), licenses);

  const mcpbPath = path.join(outDir, 'Steno.mcpb');
  writeZip(mcpbPath, [
    { name: 'manifest.json', data: Buffer.from(manifest) },
    { name: 'icon.png', data: icon },
    { name: 'server/index.mjs', data: fs.readFileSync(bundlePath) },
    { name: 'THIRD_PARTY_LICENSES.txt', data: licenses },
  ]);
  if (!quiet) console.log(`steno-mcp: built ${path.relative(APP_DIR, outDir)} (v${version})`);
  return { outDir, bundlePath, mcpbPath, version, packages };
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const i = process.argv.indexOf('--out');
  buildStenoMcp(i !== -1 ? { outDir: path.resolve(process.argv[i + 1]) } : {}).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
