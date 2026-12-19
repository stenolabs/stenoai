'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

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

// Move a recording's shared draft notes into a per-job snapshot in
// `snapshotDir` and return its path (null when there is nothing to keep).
// The draft is deleted only after the snapshot is on disk. If writing the
// snapshot fails (disk full), the draft itself is renamed into `snapshotDir`,
// which needs no free space, so the job still owns the notes and the next
// same-named recording's stale-draft cleanup cannot delete them. Only when
// that fails too (another volume) does the draft stay where it is. Errors are
// reported through `log`. An empty draft is still deleted, so it cannot leak
// into the next same-named recording.
function takeDraftNotesSnapshot(notesFile, snapshotDir, log = () => {}) {
  let draft;
  try {
    draft = fs.readFileSync(notesFile, 'utf-8');
  } catch (e) {
    if (e && e.code !== 'ENOENT') log(`[notes] failed to read draft notes: ${e.message}`);
    return null;
  }
  if (!draft.trim()) {
    try {
      fs.unlinkSync(notesFile);
    } catch (e) {
      log(`[notes] failed to remove empty draft notes: ${e.message}`);
    }
    return null;
  }
  let snapshotPath;
  try {
    fs.mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });
    snapshotPath = path.join(
      snapshotDir,
      `stenoai-notes-${Date.now()}-${crypto.randomBytes(8).toString('hex')}.txt`,
    );
    fs.writeFileSync(snapshotPath, draft, { encoding: 'utf-8', mode: 0o600, flag: 'wx' });
  } catch (e) {
    log(`[notes] failed to snapshot draft notes, keeping the draft: ${e.message}`);
    // A write that failed part way (disk full) leaves a partial copy that no
    // job will ever clean up. 'wx' means an EEXIST file is not ours to remove.
    if (snapshotPath && !(e && e.code === 'EEXIST')) {
      try {
        fs.unlinkSync(snapshotPath);
      } catch (_) {
        // Never created, or already gone.
      }
    }
    return moveDraftIntoSnapshotDir(notesFile, snapshotDir, log);
  }
  try {
    fs.unlinkSync(notesFile);
  } catch (e) {
    // The job already owns its snapshot; a draft left behind is the old
    // leak-forward case, which is reported but does not lose anything.
    log(`[notes] failed to remove draft notes after snapshotting: ${e.message}`);
  }
  return snapshotPath;
}

function moveDraftIntoSnapshotDir(notesFile, snapshotDir, log) {
  try {
    if (!fs.statSync(snapshotDir).isDirectory()) return null;
    const movedPath = path.join(
      snapshotDir,
      `stenoai-notes-${Date.now()}-${crypto.randomBytes(8).toString('hex')}.txt`,
    );
    if (fs.existsSync(movedPath)) return null;
    fs.renameSync(notesFile, movedPath);
    log('[notes] moved the draft into the job snapshot instead');
    return movedPath;
  } catch (e) {
    log(`[notes] could not move the draft either, it stays in place: ${e.message}`);
    return null;
  }
}

module.exports = { safeSessionStem, userNotesFilePath, takeDraftNotesSnapshot };
