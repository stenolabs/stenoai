"""Where the transcript and My notes start in the body of a stored .md note."""
import re

_RESERVED_HEADING_RE = re.compile(
    r'(^|</(?:think|thought|thinking|reasoning)>\s*)##(?=(?:[^\S\n]|\ufeff)+(?:transcript|user notes)(?:[^\S\n]|\ufeff)*$)',
    re.IGNORECASE | re.MULTILINE)


def my_notes_text(text: str) -> str:
    """My notes as every writer stores them: a '## Transcript' or '## User
    Notes' the user typed goes one level down, because the readers could not
    tell it from the note's own section. Mirrors myNotesText in
    app/note-sections.js."""
    return _RESERVED_HEADING_RE.sub(r'\1###', text)


def _find(lines):
    headings = [line[3:].strip().lower() if line.startswith('## ') else None for line in lines]
    transcripts = [i for i, heading in enumerate(headings) if heading == 'transcript']
    notes = [i for i, heading in enumerate(headings) if heading == 'user notes']
    # The last transcript that has a '## User Notes' below it: one above it was
    # written by a model, one below it by the user, in My notes.
    above = [i for i in transcripts if notes and i < notes[-1]]
    transcript = (above or transcripts or [-1])[-1]
    return transcript, next((i for i in notes if i > transcript), len(lines))


def transcript_line(lines) -> int:
    """Index of the '## Transcript' heading, or -1."""
    return _find(lines)[0]


def user_notes_line(lines) -> int:
    """Index of the '## User Notes' heading that opens My notes, or len(lines).

    My notes is the last section and runs to the end of the note, so a '## '
    line below this one is the user's own text, not a section. One above the
    transcript is not it (a model wrote it into the summary). Mirrors
    userNotesLine in app/note-sections.js, app/steno-mcp/store.mjs and
    user_notes_line in skills/steno/scripts/steno.py.
    """
    return _find(lines)[1]
