"""Where a meeting note's frontmatter starts and ends.

Shared by the reader (simple_recorder._parse_meeting_markdown) and every
Python writer that edits a note's frontmatter in place, so reading and writing
agree on the same boundaries. Mirrors app/frontmatter.js line for line; the
shared cases in tests/fixtures/frontmatter-split.json check both. The rules
are documented there.
"""

import json
import re
from typing import List, NamedTuple, Optional

_FENCE_RE = re.compile(r'---[ \t]*')
_KEY_LINE_RE = re.compile(r'[A-Za-z_][A-Za-z0-9_-]*[ \t]*:')
_BLANK_RE = re.compile(r'[ \t]*')
_FOLDERS_LINE_RE = re.compile(r'folders[ \t]*:(.*)', re.DOTALL)


class Frontmatter(NamedTuple):
    frontmatter: Optional[str]
    body: str
    legacy: bool


def normalize_newlines(text: str) -> str:
    return re.sub(r'\r\n?', '\n', text)


def _key_lines_run_into_fence(lines: List[str], i: int) -> bool:
    """Whether the lines after index `i` run on as frontmatter up to a fence:
    key or blank lines, and once a key line was seen, its YAML continuation
    lines too (indented, or `- ` list items)."""
    seen_key = False
    for line in lines[i + 1:]:
        if _FENCE_RE.fullmatch(line):
            return True
        if _BLANK_RE.fullmatch(line):
            continue
        if _KEY_LINE_RE.match(line):
            seen_key = True
            continue
        if seen_key and (line[:1] in (' ', '\t') or line.startswith('- ')):
            continue
        return False
    return False


def _is_folders_array_line(line: str) -> bool:
    m = _FOLDERS_LINE_RE.fullmatch(line)
    if not m:
        return False
    try:
        value = json.loads(m.group(1).strip(' \t'))
    except (ValueError, RecursionError):
        return False
    return isinstance(value, list) and all(isinstance(v, str) for v in value)


def opens_frontmatter(content: str) -> bool:
    """Whether the note's first line is an opening fence (closed or not)."""
    return bool(_FENCE_RE.fullmatch(normalize_newlines(content).split('\n', 1)[0]))


def split_frontmatter(content: str) -> Frontmatter:
    """Split a note into its raw frontmatter text and its body.

    `frontmatter` is None when the note has none (then `body` is the whole
    normalised text); `body` is everything after the closing fence's line, so
    join_frontmatter(frontmatter, body) rebuilds the note.
    """
    text = normalize_newlines(content)
    lines = text.split('\n')
    if not _FENCE_RE.fullmatch(lines[0]):
        return Frontmatter(None, text, False)
    key_lines_only = True
    has_folders = False
    for i in range(1, len(lines)):
        line = lines[i]
        if _FENCE_RE.fullmatch(line):
            return Frontmatter('\n'.join(lines[1:i]), '\n'.join(lines[i + 1:]), False)
        if line.startswith('---'):
            # A heading glued to the fence is the folder writer's output
            # whatever follows it; any other text only when the lines after
            # it do not run on as frontmatter into a fence.
            if key_lines_only and has_folders and (
                line[3:].startswith('#') or not _key_lines_run_into_fence(lines, i)
            ):
                return Frontmatter(
                    '\n'.join(lines[1:i]), '\n'.join([line[3:]] + lines[i + 1:]), True
                )
            key_lines_only = False
            continue
        if _BLANK_RE.fullmatch(line):
            continue
        if not _KEY_LINE_RE.match(line):
            key_lines_only = False
        elif _is_folders_array_line(line):
            has_folders = True
    return Frontmatter(None, text, False)


def join_frontmatter(frontmatter: Optional[str], body: str) -> str:
    """The note text for a frontmatter block and a body, both fences on lines
    of their own. Round-trips split_frontmatter for a well-formed note."""
    if frontmatter:
        return f'---\n{frontmatter}\n---\n{body}'
    return f'---\n---\n{body}'
