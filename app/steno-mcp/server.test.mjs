// Drives the Steno MCP server over real stdio with the MCP client SDK: once
// from source, once from the packaged bundle, and checks the .mcpb archive.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { buildStenoMcp, bundledPackages } from '../scripts/build-steno-mcp.mjs';
import { readZip } from '../scripts/zip-store.mjs';
import { makeTempDir, seedStore, writeConfig } from './test-fixtures.mjs';
import { createDiagnostics, LOG_MAX_BYTES, redact } from './diagnostics.mjs';
import { callTool } from './server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
let built;

before(async () => {
  built = await buildStenoMcp({ outDir: makeTempDir('steno-mcp-build-'), quiet: true });
});
after(() => fs.rmSync(built.outDir, { recursive: true, force: true }));

async function connect(entry, dataDir) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env: { ...process.env, STENOAI_USER_DATA_DIR: dataDir },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'steno-mcp-test', version: '1.0.0' }, { capabilities: {} });
  await client.connect(transport);
  return client;
}

const text = (result) => result.content.map((c) => c.text).join('');

for (const [label, entry] of [
  ['source', () => path.join(HERE, 'index.mjs')],
  ['bundle', () => built.bundlePath],
]) {
  test(`${label}: lists read-only tools and serves seeded meetings`, async () => {
    const dir = makeTempDir();
    seedStore(dir);
    writeConfig(dir, { mcp_folder_allowlist: ['f-sales'] });
    const client = await connect(entry(), dir);
    try {
      const { tools } = await client.listTools();
      assert.deepEqual(
        tools.map((t) => t.name).sort(),
        ['get_note', 'get_transcript', 'list_action_items', 'list_folders', 'search_meetings'],
      );
      for (const t of tools) {
        assert.equal(t.annotations?.readOnlyHint, true, t.name);
        assert.equal(t.annotations?.destructiveHint, false, t.name);
      }
      const search = JSON.parse(text(await client.callTool({ name: 'search_meetings', arguments: { query: 'pricing' } })));
      assert.deepEqual(search.results.map((r) => r.id), ['acme-kickoff']);
      const note = await client.callTool({ name: 'get_note', arguments: { id: 'acme-kickoff' } });
      assert.match(text(note), /# Acme kickoff/);
      // Outside the allowlist: not found, same as a nonexistent id.
      const hidden = await client.callTool({ name: 'get_note', arguments: { id: 'eng-standup' } });
      assert.equal(hidden.isError, true);
      const escape = await client.callTool({ name: 'get_note', arguments: { id: '../../config' } });
      assert.equal(escape.isError, true);
      if (label === 'bundle') {
        assert.equal(client.getServerVersion()?.version, built.version);
      }
      // Each tool call stamps last-used under the client's own name.
      const stamp = JSON.parse(fs.readFileSync(path.join(dir, 'steno-mcp-last-used.json'), 'utf8'));
      assert.ok(Number.isFinite(Date.parse(stamp.clients['steno-mcp-test'])));
      assert.equal(stamp.last_used_at, stamp.clients['steno-mcp-test']);
      // The hidden/escape lookups were logged as a class only: no ids, no content.
      const log = fs.readFileSync(path.join(dir, 'logs', 'steno-mcp.log'), 'utf8');
      assert.match(log, /ERROR tool=get_note tool: ToolError\n/);
      assert.doesNotMatch(log, /eng-standup|config|Acme|pricing/);
    } finally {
      await client.close();
    }
  });
}

test('the .mcpb holds a valid manifest and the runnable bundle', () => {
  const files = readZip(fs.readFileSync(built.mcpbPath));
  assert.deepEqual(Object.keys(files).sort(), ['THIRD_PARTY_LICENSES.txt', 'icon.png', 'manifest.json', 'server/index.mjs']);
  assert.deepEqual(files['THIRD_PARTY_LICENSES.txt'], fs.readFileSync(path.join(built.outDir, 'THIRD_PARTY_LICENSES.txt')));
  const manifest = JSON.parse(files['manifest.json'].toString('utf8'));
  assert.equal(manifest.manifest_version, '0.3');
  assert.equal(manifest.version, built.version);
  assert.equal(manifest.server.type, 'node');
  assert.equal(manifest.server.entry_point, 'server/index.mjs');
  assert.deepEqual(manifest.server.mcp_config.args, ['${__dirname}/server/index.mjs']);
  assert.deepEqual(files['server/index.mjs'], fs.readFileSync(built.bundlePath));
  assert.ok(!files['server/index.mjs'].toString('utf8').includes('__STENO_VERSION__'));
});

test('the licences of every bundled package ship beside the server (#695)', () => {
  const found = built.packages.map((p) => `${p.name}@${p.version}`);
  const lock = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package-lock.json'), 'utf8')).packages;
  for (const name of ['@modelcontextprotocol/server', '@modelcontextprotocol/core']) {
    assert.ok(found.includes(`${name}@${lock[`node_modules/${name}`].version}`), `${name} missing from ${found.join(', ')}`);
  }
  assert.ok(found.some((key) => key.startsWith('zod@')), `zod missing from ${found.join(', ')}`);
  for (const key of found.filter((k) => k.startsWith('zod@'))) {
    const version = key.slice('zod@'.length);
    assert.ok(Object.entries(lock).some(([p, e]) => p.endsWith('node_modules/zod') && e.version === version), `${key} not in package-lock.json`);
  }
  const text = fs.readFileSync(path.join(built.outDir, 'THIRD_PARTY_LICENSES.txt'), 'utf8');
  for (const { name, version, text: licence } of built.packages) {
    assert.ok(licence.length > 100, `${name}@${version} has no licence text`);
    assert.ok(text.includes(`\n${name}@${version} (`), `no licence block for ${name}@${version}`);
    const block = text.split('\n-----\n').find((b) => b.startsWith(`${name}@${version} (`));
    assert.ok(block, `no licence block for ${name}@${version}`);
    assert.ok(block.includes(licence), `licence text of ${name}@${version} not in its block`);
  }
});

test('bundledPackages: every licence file, NOTICE, dedup, tree-shaken and missing licences', () => {
  const root = makeTempDir('steno-mcp-licences-');
  const pkg = (dir, json, files) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(json));
    for (const [name, body] of Object.entries(files)) {
      if (body === null) fs.mkdirSync(path.join(dir, name));
      else fs.writeFileSync(path.join(dir, name), body);
    }
  };
  const nm = path.join(root, 'node_modules');
  pkg(path.join(nm, 'dual'), { name: 'dual', version: '1.0.0', license: 'MIT OR Apache-2.0' }, {
    'LICENSE-MIT': 'mit text', 'LICENSE-APACHE': 'apache text', NOTICE: 'notice text', license: null, 'index.js': '',
    'license.js': 'module.exports = 1',
  });
  pkg(path.join(nm, '@s', 'a', 'node_modules', 'dual'), { name: 'dual', version: '1.0.0' }, { LICENSE: 'mit text', NOTICE: 'second notice' });
  pkg(path.join(nm, 'codeonly'), { name: 'codeonly', version: '1.0.0' }, { 'license.json': '{}' });
  pkg(path.join(nm, 'legacy'), { name: 'legacy', version: '2.0.0', license: { type: 'BSD-2-Clause' } }, { 'LICENSE.md': 'bsd' });
  pkg(path.join(nm, 'shaken'), { name: 'shaken', version: '1.0.0' }, {});
  pkg(path.join(nm, 'bare'), { name: 'bare', version: '1.0.0' }, { 'README.md': 'no licence' });
  const id = (...p) => path.join(nm, ...p);
  const packages = bundledPackages({
    [id('dual', 'index.js')]: { renderedLength: 10 },
    [id('@s', 'a', 'node_modules', 'dual', 'index.js')]: { renderedLength: 10 },
    [`\0commonjs-proxy:${id('legacy', 'x.js')}?commonjs-es-import`]: { renderedLength: 5 },
    [id('shaken', 'x.js')]: { renderedLength: 0 },
    [id('.vite', 'deps', 'x.js')]: { renderedLength: 5 },
    [path.join(root, 'src', 'own.js')]: { renderedLength: 5 },
  });
  assert.deepEqual(packages.map((p) => `${p.name}@${p.version} ${p.license}`), [
    'dual@1.0.0 MIT OR Apache-2.0',
    'legacy@2.0.0 BSD-2-Clause',
  ]);
  // Copies are visited in path order: the nested one sorts first.
  assert.equal(packages[0].text, 'mit text\n\nsecond notice\n\napache text\n\nnotice text');
  assert.throws(() => bundledPackages({ [id('codeonly', 'x.js')]: { renderedLength: 1 } }), /codeonly@1.0.0 is bundled but ships no licence file/);
  assert.throws(() => bundledPackages({ [id('bare', 'x.js')]: { renderedLength: 1 } }), /bare@1.0.0 is bundled but ships no licence file/);
  fs.rmSync(root, { recursive: true, force: true });
});

test('diagnostics redact content, cap the log, and keep stderr prefixed', () => {
  assert.equal(
    redact('Unexpected token, "Pricing agreed" is not valid JSON in /Users/a/Library/Application Support/stenoai/output/x.md'),
    'Unexpected token, "…" is not valid JSON in <path>',
  );
  assert.equal(redact('EACCES: open C:\\Users\\Ada Lovelace\\notes.md'), 'EACCES: open <path>');
  const dir = makeTempDir();
  const lines = [];
  const d = createDiagnostics({ dataDir: dir, stderr: { write: (l) => lines.push(l) } });
  d.logError('tool', new TypeError("Cannot read 'x' of /secret/path"), { tool: 'search_meetings' });
  assert.match(lines[0], /^\[steno-mcp\] error: tool=search_meetings tool: TypeError: Cannot read "…" of <path>\n$/);
  const big = 'x'.repeat(200);
  for (let i = 0; i < (LOG_MAX_BYTES / 200) * 2; i += 1) d.log('error', big);
  assert.ok(fs.statSync(d.logPath).size <= LOG_MAX_BYTES);
  assert.ok(fs.existsSync(`${d.logPath}.1`));
  assert.deepEqual(fs.readdirSync(path.join(dir, 'logs')).sort(), ['steno-mcp.log', 'steno-mcp.log.1']);
});

test('last-used is throttled per client and merges clients', () => {
  const dir = makeTempDir();
  let t = Date.parse('2026-11-22T10:00:00.000Z');
  const d = createDiagnostics({ dataDir: dir, now: () => new Date(t), stderr: { write() {} } });
  const read = () => JSON.parse(fs.readFileSync(d.lastUsedPath, 'utf8'));
  d.markUsed('claude-code');
  t += 1000;
  d.markUsed('claude-code');
  assert.equal(read().clients['claude-code'], '2026-11-22T10:00:00.000Z');
  d.markUsed('codex-mcp-client');
  t += 60_000;
  d.markUsed('claude-code');
  assert.deepEqual(read(), {
    last_used_at: '2026-11-22T10:01:01.000Z',
    clients: { 'claude-code': '2026-11-22T10:01:01.000Z', 'codex-mcp-client': '2026-11-22T10:00:01.000Z' },
  });
  d.markUsed(undefined);
  assert.ok(read().clients.unknown);
});

test('an unexpected tool failure is logged without leaking internals to the assistant', () => {
  const dir = makeTempDir();
  fs.writeFileSync(path.join(dir, 'config.json'), '{ not json');
  const lines = [];
  const diagnostics = createDiagnostics({ dataDir: dir, stderr: { write: (l) => lines.push(l) } });
  const result = callTool('list_folders', {}, { env: { STENOAI_USER_DATA_DIR: dir } }, { diagnostics, clientName: 'x' });
  assert.equal(result.isError, true);
  assert.match(lines.join(''), /\[steno-mcp\] error: tool=list_folders tool: /);
  assert.ok(fs.existsSync(diagnostics.logPath));
});
