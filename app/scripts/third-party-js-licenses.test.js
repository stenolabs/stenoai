// licenses/THIRD_PARTY_JS.txt lists the npm packages electron-builder copies
// into the app. This test fails when the packages and versions in
// package-lock.json and in that file disagree, so a dependency change cannot
// ship without a fresh file. To refresh it, run `npm run licenses:js` in app/.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const APP_DIR = path.join(__dirname, '..');
const LICENSE_FILE = path.join(APP_DIR, '..', 'licenses', 'THIRD_PARTY_JS.txt');

// The packages electron-builder ships: everything reachable from the app's own
// dependencies through dependencies and optionalDependencies, resolved the way
// Node resolves node_modules. Peer dependencies are not followed, which leaves
// out electron and the type packages that only a peer range pulls into the
// lockfile's production set.
function shippedPackages(lock) {
  const packages = lock.packages;
  const resolve = (from, name) => {
    let dir = from;
    for (;;) {
      const candidate = (dir ? `${dir}/` : '') + `node_modules/${name}`;
      if (packages[candidate]) return candidate;
      if (!dir) return null;
      const cut = dir.lastIndexOf('/node_modules/');
      dir = cut >= 0 ? dir.slice(0, cut) : '';
    }
  };
  const seen = new Set();
  const stack = [''];
  while (stack.length) {
    const key = stack.pop();
    if (seen.has(key)) continue;
    seen.add(key);
    const info = packages[key];
    // A linked package (a workspace or a file: dependency) has no version of
    // its own here; the walk would need to follow it first.
    assert.ok(!info.link, `${key} is a linked package, which this test does not follow`);
    // generate-license-file reads the installed node_modules, which hold only
    // the host's platform packages, so such a package would make the file
    // depend on where it was generated.
    if (key) {
      assert.ok(!info.os && !info.cpu && !info.libc, `${key} is limited to some platforms, which this file cannot list yet`);
    }
    for (const field of ['dependencies', 'optionalDependencies']) {
      for (const name of Object.keys(info[field] || {})) {
        const found = resolve(key, name);
        if (found) stack.push(found);
      }
    }
  }
  seen.delete('');
  return new Set(
    [...seen].map((key) => {
      const info = packages[key];
      const name = info.name || key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
      return `${name}@${info.version}`;
    }),
  );
}

// A Windows checkout may turn the generated LF line endings into CRLF.
function readText(file) {
  return fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
}

const BLOCK_START = /\n(?=The following npm packages? may be included)/;

// Each block lists its packages, then says "...the following license:" and
// gives the text. Only the list counts, so a line in a licence text that
// looks like a list entry is not taken for a package.
function blocks(text) {
  return `\n${text}`.split(BLOCK_START).slice(1).map((block) => {
    const at = block.search(/following license:\n/);
    return at < 0
      ? { header: block, licence: '' }
      : { header: block.slice(0, at), licence: block.slice(at).replace(/^following license:\n/, '') };
  });
}

function listedPackages(header) {
  return [...header.matchAll(/^ - (\S+)$/gm)].map((m) => m[1]);
}

test('THIRD_PARTY_JS.txt lists exactly the shipped npm packages', () => {
  const lock = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package-lock.json'), 'utf8'));
  const shipped = shippedPackages(lock);
  const listed = new Set(blocks(readText(LICENSE_FILE)).flatMap((b) => listedPackages(b.header)));
  const missing = [...shipped].filter((p) => !listed.has(p)).sort();
  const extra = [...listed].filter((p) => !shipped.has(p)).sort();
  assert.deepEqual(
    { missing, extra },
    { missing: [], extra: [] },
    'licenses/THIRD_PARTY_JS.txt is out of date: run `npm run licenses:js` in app/',
  );
});

test('every listed package has a licence text, not just a licence name', () => {
  const all = blocks(readText(LICENSE_FILE));
  assert.ok(all.length > 0);
  for (const { header, licence } of all) {
    assert.ok(licence.trim().length > 200, `short licence text for ${listedPackages(header).join(', ')}`);
  }
});
