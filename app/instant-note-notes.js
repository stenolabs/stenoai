'use strict';

// The notes of a Parakeet recording's instant note.
//
// Stop writes the instant note from the notes draft on disk, before the
// renderer flushed the notes typed last (its autosave waits 500 ms); the
// flushed draft reaches the handoff to the queue a moment later. process-
// streaming takes the instant note's '## User Notes' over that draft, and so
// does the next launch when a quit stopped the job, so the draft has to go
// into the instant note. syncInstantNoteNotes does that, but only while the
// note is still the one Stop wrote: still processing, and its notes still
// `written`, the text Stop put there. A note the user edited since keeps
// their edit.

const fs = require('fs');
const { normalizeNewlines, splitFrontmatter, joinFrontmatter } = require('./frontmatter');
const { writeFileAtomicSync } = require('./atomic-write');
const { userNotesLine, myNotesText } = require('./note-sections');

// The body above the '## User Notes' heading, and the notes below it as
// process-streaming reads them back (_read_existing_user_notes): to the end of
// the note, trimmed; '' without the section.
function splitUserNotes(body) {
  const lines = body.split('\n');
  const at = userNotesLine(lines);
  if (at === -1) return { head: body, notes: '' };
  return { head: lines.slice(0, at).join('\n'), notes: lines.slice(at + 1).join('\n').trim() };
}

/**
 * Put `draft` into the instant note `summaryFile` that Stop wrote with the
 * notes `written` (trimmed, '' for none). Returns 'same', 'updated', or why it
 * left the note alone: 'missing', 'done' (no longer processing), 'edited'.
 * Throws when the note cannot be written.
 */
function syncInstantNoteNotes(summaryFile, writtenNotes, draft) {
  // The note is read with its line ends normalised, so both sides are too, and
  // both are taken as a note stores them (myNotesText).
  const written = myNotesText(normalizeNewlines(String(writtenNotes ?? '')));
  const notes = myNotesText(normalizeNewlines(String(draft ?? '')).trim());
  if (notes === written) return 'same';
  let raw;
  try {
    raw = fs.readFileSync(summaryFile, 'utf-8');
  } catch (_) {
    return 'missing';
  }
  const { frontmatter, body } = splitFrontmatter(raw);
  if (frontmatter === null || !/^processing: true$/m.test(frontmatter)) return 'done';
  const current = splitUserNotes(body);
  if (current.notes !== written) return 'edited';
  const head = current.head.replace(/\s+$/, '');
  const next = notes ? `${head}\n\n## User Notes\n\n${notes}\n` : `${head}\n`;
  writeFileAtomicSync(summaryFile, joinFrontmatter(frontmatter, next));
  return 'updated';
}

module.exports = { syncInstantNoteNotes };
