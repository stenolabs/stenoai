'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Stem used for a session's sidecar files. The `u` flag mirrors Python's
// re.sub(r'[^a-zA-Z0-9_-]', '_', name), which folds an astral char to one '_'.
function safeSessionStem(sessionName) {
  return String(sessionName == null ? '' : sessionName).replace(/[^a-zA-Z0-9_-]/gu, '_');
}

// Single source of truth for the notes sidecar path — writer and reader MUST
// share it, or they drift (the reader once read the read-only bundle dir and
// silently dropped every note).
function userNotesFilePath(outputDir, sessionName) {
  return path.join(outputDir, `${safeSessionStem(sessionName)}_notes.txt`);
}

// Move a draft no recording owns any more out of the way, beside where it was:
// `<name>_notes-<time>.txt`. An empty one is removed. Returns the new path.
function setDraftAside(draftFile, now = Date.now()) {
  if (!fs.readFileSync(draftFile, 'utf-8').trim()) {
    fs.unlinkSync(draftFile);
    return null;
  }
  // Cut to leave room for the time in a file name of at most 255 characters.
  const stem = path.basename(draftFile, '_notes.txt').slice(0, 200);
  const aside = path.join(path.dirname(draftFile), `${stem}_notes-${now}.txt`);
  fs.renameSync(draftFile, aside);
  return aside;
}

// Hand the draft to the job of a stopped recording and return the file that has
// it. When the copy cannot be written (a full disk), that is the draft itself,
// set aside: the name is free for the next recording and nothing is lost. If it
// cannot be renamed either, the returned file does not exist: part of the text
// would replace the whole one kept with the recording, and the draft itself may
// be the next recording's by the time the job reads it.
// The copy is private to the user and never written over a file already there
// (a name taken in the temp folder is not this job's to replace or remove).
function takeDraft(draftFile, jobFile) {
  let writing = false;
  try {
    const text = fs.readFileSync(draftFile, 'utf-8');
    writing = true;
    fs.writeFileSync(jobFile, text, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
  } catch (e) {
    const taken = jobFile;
    let aside = taken;
    try { aside = setDraftAside(draftFile); } catch (_) { /* stays where it is */ }
    const theirs = !writing || e.code === 'EEXIST';
    let removed = false;
    if (!theirs) {
      try { fs.rmSync(jobFile, { force: true }); removed = true; } catch (_) { /* best effort */ }
    }
    // Never hand the job a file that is there: someone else's, or a part copy
    // that could not be removed.
    if (aside === taken && !removed) return `${jobFile}.${crypto.randomUUID()}.missing`;
    return aside;
  }
  fs.unlinkSync(draftFile);
  return jobFile;
}

module.exports = { safeSessionStem, userNotesFilePath, setDraftAside, takeDraft };
