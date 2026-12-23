"""Where My notes starts in a stored .md note."""


def user_notes_line(lines) -> int:
    """Index of the '## User Notes' heading that opens My notes, or len(lines).

    My notes is the last section and runs to the end of the note, so a '## '
    line below this one is the user's own text, not a section. One above the
    transcript is not it (a model wrote it into the summary). Mirrors
    userNotesLine in app/note-sections.js, app/steno-mcp/store.mjs and
    user_notes_line in skills/steno/scripts/steno.py.
    """
    def heading(line):
        return line[3:].strip().lower() if line.startswith('## ') else None

    transcript = next((i for i, line in enumerate(lines) if heading(line) == 'transcript'), -1)
    return next(
        (i for i in range(transcript + 1, len(lines)) if heading(lines[i]) == 'user notes'),
        len(lines),
    )
