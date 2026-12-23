import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import { createRequire } from 'node:module';

import { splitFrontmatter, joinFrontmatter } from './frontmatter.mjs';

const require = createRequire(import.meta.url);
const app = require('../frontmatter.js');
const { cases } = JSON.parse(
  fs.readFileSync(new URL('../../tests/fixtures/frontmatter-split.json', import.meta.url), 'utf8'),
);

for (const c of cases) {
  test(`steno-mcp frontmatter split: ${c.name}`, () => {
    assert.deepStrictEqual(splitFrontmatter(c.content), {
      frontmatter: c.frontmatter,
      body: c.body,
      legacy: c.legacy,
    });
  });
}

test('the MCP copy agrees with app/frontmatter.js beyond the shared cases', () => {
  const pieces = ['---', '--- ', '----', '---x', 'title: "A---B"', 'folders: ["a"]', 'folders: []', 'Prose line', '', '## Summary', 'k: v'];
  // Every 1-4 line note over these pieces (about 16,000 inputs).
  const inputs = [];
  const grow = (prefix, depth) => {
    if (depth === 0) return;
    for (const p of pieces) {
      const next = [...prefix, p];
      inputs.push(next.join('\n'));
      grow(next, depth - 1);
    }
  };
  grow([], 4);
  for (const text of inputs) {
    assert.deepStrictEqual(splitFrontmatter(text), app.splitFrontmatter(text), JSON.stringify(text));
  }
  assert.strictEqual(joinFrontmatter('a: 1', 'b'), app.joinFrontmatter('a: 1', 'b'));
  assert.strictEqual(joinFrontmatter('', 'b'), app.joinFrontmatter('', 'b'));
});
