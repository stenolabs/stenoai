const { test } = require('node:test');
const assert = require('node:assert');

const { splitFrontmatter, joinFrontmatter, normalizeNewlines } = require('./frontmatter');
const { parseMeetingMarkdown } = require('./meeting-markdown');
const fixtures = require('../tests/fixtures/frontmatter-split.json');

// The same cases run against src/frontmatter.py (tests/test_frontmatter.py).
for (const c of fixtures.cases) {
  test(`shared frontmatter split: ${c.name}`, () => {
    assert.deepStrictEqual(splitFrontmatter(c.content), {
      frontmatter: c.frontmatter,
      body: c.body,
      legacy: c.legacy,
    });
  });
}

test('well-formed notes round-trip through split and join', () => {
  const skip = new Set(['fences with trailing whitespace', 'close at end of file']);
  for (const c of fixtures.cases) {
    const split = splitFrontmatter(c.content);
    if (split.frontmatter === null || split.legacy || skip.has(c.name)) continue;
    assert.strictEqual(joinFrontmatter(split.frontmatter, split.body), normalizeNewlines(c.content), c.name);
  }
});

// The main-process writers (update-meeting, clearNoteProcessingFlag) edit the
// frontmatter lines between split and join; '---' in a quoted value and in the
// body must come through a write untouched and read back the same.
test('a frontmatter edit keeps dashed values and body rules', () => {
  const note =
    '---\ntitle: "A---B"\nprocessing: true\nfolders: ["a"]\n---\n\n## Summary\nFirst\n---\nSecond\n\n' +
    '## Transcript\nHello\n\n--- Resumed 10:00 ---\n\nAgain\n';
  const split = splitFrontmatter(note);
  const kept = split.frontmatter.split('\n').filter((l) => !l.startsWith('processing:'));
  const written = joinFrontmatter(kept.join('\n'), split.body);
  assert.strictEqual(written, note.replace('processing: true\n', ''));
  const parsed = parseMeetingMarkdown(written, '/synthetic/Note_summary.md');
  assert.strictEqual(parsed.session_info.name, 'A---B');
  assert.deepStrictEqual(parsed.folders, ['a']);
  assert.strictEqual(parsed.summary, 'First\n---\nSecond');
  assert.match(parsed.transcript, /--- Resumed 10:00 ---\n\nAgain$/);
});

test('a legacy glued note is repaired by its next write', () => {
  const split = splitFrontmatter('---\nfolders: ["a"]\n---# Heading\nBody\n');
  assert.strictEqual(split.legacy, true);
  assert.strictEqual(
    joinFrontmatter(`${split.frontmatter}\ntitle: "T"`, split.body),
    '---\nfolders: ["a"]\ntitle: "T"\n---\n# Heading\nBody\n',
  );
});
