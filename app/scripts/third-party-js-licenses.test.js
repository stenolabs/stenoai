// licenses/THIRD_PARTY_JS.txt lists the npm packages electron-builder copies
// into the app. This test fails when package-lock.json and that file disagree,
// so a dependency change cannot ship without its licence text. To refresh the
// file, run `npm run licenses:js` in app/.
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

function listedPackages(text) {
  return new Set([...text.matchAll(/^ - (\S+)$/gm)].map((m) => m[1]));
}

test('THIRD_PARTY_JS.txt lists exactly the shipped npm packages', () => {
  const lock = JSON.parse(fs.readFileSync(path.join(APP_DIR, 'package-lock.json'), 'utf8'));
  const shipped = shippedPackages(lock);
  const listed = listedPackages(fs.readFileSync(LICENSE_FILE, 'utf8'));
  const missing = [...shipped].filter((p) => !listed.has(p)).sort();
  const extra = [...listed].filter((p) => !shipped.has(p)).sort();
  assert.deepEqual(
    { missing, extra },
    { missing: [], extra: [] },
    'licenses/THIRD_PARTY_JS.txt is out of date: run `npm run licenses:js` in app/',
  );
});

test('every listed package has a licence text, not just a licence name', () => {
  const text = fs.readFileSync(LICENSE_FILE, 'utf8');
  const blocks = text.split(/\n(?=The following npm packages? may be included)/).slice(1);
  assert.ok(blocks.length > 0);
  for (const block of blocks) {
    const licence = block.split(/following license:\n/)[1] || '';
    assert.ok(licence.trim().length > 200, `short licence text for ${[...listedPackages(block)].join(', ')}`);
  }
});
