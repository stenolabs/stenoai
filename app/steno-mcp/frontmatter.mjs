// ES-module copy of app/frontmatter.js for the Steno MCP server: its bundle
// (scripts/build-steno-mcp.mjs, Vite in SSR mode) does not convert CommonJS
// outside node_modules, so it cannot import that file. The rules are the
// same; steno-mcp/frontmatter.test.mjs runs tests/fixtures/frontmatter-split.json
// against this copy and compares it with app/frontmatter.js, so the two
// cannot drift apart unnoticed. See app/frontmatter.js for the rules.

const FENCE_RE = /^---[ \t]*$/;
const KEY_LINE_RE = /^[A-Za-z_][A-Za-z0-9_-]*[ \t]*:/;
const BLANK_RE = /^[ \t]*$/;
// [\s\S] rather than `.`: JS's `.` stops at U+2028/U+2029, Python's does not.
const FOLDERS_LINE_RE = /^folders[ \t]*:([\s\S]*)$/;

export function normalizeNewlines(text) {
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
  } catch {
    return false;
  }
}

// Returns { frontmatter, body, legacy }. `frontmatter` is the raw text between
// the fences (null when the note has none, and then `body` is the whole
// normalised text); `body` is everything after the closing fence's line, so
// joinFrontmatter(frontmatter, body) rebuilds the note.
export function splitFrontmatter(content) {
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
export function joinFrontmatter(frontmatter, body) {
  return frontmatter
    ? `---\n${frontmatter}\n---\n${body}`
    : `---\n---\n${body}`;
}
