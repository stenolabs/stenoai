"use strict";

// Where a meeting note's frontmatter starts and ends. Shared by the reader
// (meeting-markdown.js) and every main-process writer that edits a note's
// frontmatter in place, so reading and writing agree on the same boundaries.
// Mirrored line for line by src/frontmatter.py; the shared cases in
// tests/fixtures/frontmatter-split.json check both.
//
// Rules (only ASCII space and tab count as whitespace here, and lines are split
// on '\n' alone, so JS and Python cannot disagree on Unicode whitespace or
// line separators):
//   * CRLF and bare CR are normalised to LF first.
//   * A fence is a line of exactly `---`, optionally followed by spaces or tabs.
//   * The note must open with a fence. The first later fence closes it.
//     Lines in between that start with `---` but are not fences (`----`,
//     `---suffix`) are content, not boundaries.
//   * Legacy close: the folder writer (src/folders.py) used to add frontmatter
//     to a note that had none by gluing the note's text to the closing fence
//     (`---# Heading`). Such a line closes the block when every line before it
//     is blank or a `key: value` line and one of them is `folders:` with a JSON
//     array of strings, which is what that writer produced, and either the
//     glued text is a heading (`#`) or the lines after it do not run on as
//     frontmatter (key lines, then their indented or `- ` continuation lines)
//     into a fence (then the `---` line sits inside the block and is content).
//     The text after the `---` is the start of the body.

const FENCE_RE = /^---[ \t]*$/;
const KEY_LINE_RE = /^[A-Za-z_][A-Za-z0-9_-]*[ \t]*:/;
const BLANK_RE = /^[ \t]*$/;
// [\s\S] rather than `.`: JS's `.` stops at U+2028/U+2029, Python's does not.
const FOLDERS_LINE_RE = /^folders[ \t]*:([\s\S]*)$/;

function normalizeNewlines(text) {
  return String(text).replace(/\r\n?/g, "\n");
}

// Whether the lines after index `i` run on as frontmatter up to a fence: key
// or blank lines, and once a key line was seen, its YAML continuation lines
// too (indented, or `- ` list items).
function keyLinesRunIntoFence(lines, i) {
  let seenKey = false;
  for (let j = i + 1; j < lines.length; j++) {
    const line = lines[j];
    if (FENCE_RE.test(line)) return true;
    if (BLANK_RE.test(line)) continue;
    if (KEY_LINE_RE.test(line)) {
      seenKey = true;
      continue;
    }
    if (seenKey && (line[0] === " " || line[0] === "\t" || line.startsWith("- "))) continue;
    return false;
  }
  return false;
}

function isFoldersArrayLine(line) {
  const m = FOLDERS_LINE_RE.exec(line);
  if (!m) return false;
  try {
    const value = JSON.parse(m[1].replace(/^[ \t]+|[ \t]+$/g, ""));
    return Array.isArray(value) && value.every((v) => typeof v === "string");
  } catch (_) {
    return false;
  }
}

// Returns { frontmatter, body, legacy }. `frontmatter` is the raw text between
// the fences (null when the note has none, and then `body` is the whole
// normalised text); `body` is everything after the closing fence's line, so
// joinFrontmatter(frontmatter, body) rebuilds the note.
function splitFrontmatter(content) {
  const text = normalizeNewlines(content);
  const lines = text.split("\n");
  if (!FENCE_RE.test(lines[0]))
    return { frontmatter: null, body: text, legacy: false };
  let keyLinesOnly = true;
  let hasFolders = false;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (FENCE_RE.test(line)) {
      return {
        frontmatter: lines.slice(1, i).join("\n"),
        body: lines.slice(i + 1).join("\n"),
        legacy: false,
      };
    }
    if (line.startsWith("---")) {
      // A heading glued to the fence is the folder writer's output whatever
      // follows it; any other text only when the lines after it do not run
      // on as frontmatter into a fence.
      if (
        keyLinesOnly &&
        hasFolders &&
        (line.slice(3).startsWith("#") || !keyLinesRunIntoFence(lines, i))
      ) {
        return {
          frontmatter: lines.slice(1, i).join("\n"),
          body: [line.slice(3), ...lines.slice(i + 1)].join("\n"),
          legacy: true,
        };
      }
      keyLinesOnly = false;
      continue;
    }
    if (BLANK_RE.test(line)) continue;
    if (!KEY_LINE_RE.test(line)) {
      keyLinesOnly = false;
    } else if (isFoldersArrayLine(line)) {
      hasFolders = true;
    }
  }
  return { frontmatter: null, body: text, legacy: false };
}

// The note text for a frontmatter block and a body, with both fences on lines
// of their own. Round-trips splitFrontmatter for a well-formed note.
function joinFrontmatter(frontmatter, body) {
  return frontmatter
    ? `---\n${frontmatter}\n---\n${body}`
    : `---\n---\n${body}`;
}

module.exports = { normalizeNewlines, splitFrontmatter, joinFrontmatter };
