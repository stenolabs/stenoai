'use strict';

const path = require('path');

// Finishes the delete of a note once its Undo window is over. `entry` is the
// pending delete main.js keeps: its note file is hidden in .pending-delete/,
// everything else that belongs to the note is still where it was.
//
// The order is what keeps an interrupted delete harmless, whether by a crash or
// by the time limit at quit:
//   1. The recording's "waits for processing" marker goes first. A launch that
//      finds a marker but no note writes an empty note for the recording.
//   2. The note file goes back to its own place and from there to the trash, so
//      that taking it out of the trash puts it where Steno finds it. Up to here
//      nothing is missing: wherever the note file is, hidden or in place, the
//      next launch shows the complete note.
//   3. Only then the rest: transcript, recording, sidecars.
// `entry.movedBack` says that the file at the note's own place is this note, and
// not a newer one that took the place meanwhile.
function createDeleteCommit({
  fs, remover, pathIsOccupied, onNoteGone = () => {}, mayRemove = () => true, onDone = () => {}, log = () => {},
  retryMs = 30_000, maxRetries = 10, setTimer = setTimeout,
}) {
  // 'done'    the note is gone
  // 'kept'    nothing changed: the note file is still hidden, try again later
  // 'visible' the note could not be removed and is back in place
  // The folder in .pending-delete/ that holds this delete's note file. It goes
  // only once the delete is done (onDone), so while it is not there the drive
  // of the note is out of reach (unplugged, unmounted, another drive at the same
  // path), not the note gone: the note is still on that drive, comes back with
  // it, and so must its cards. A link is followed, as a drive behind it counts.
  function pendingFolderThere(entry) {
    try {
      return fs.statSync(path.dirname(entry.hiddenSummaryPath)).isDirectory();
    } catch (_) {
      return false;
    }
  }

  // The note's file at the time its drive went: back in its place, or hidden.
  function outOfReach(entry) {
    log('delete: the note folder is out of reach, trying again later');
    return entry.movedBack ? 'visible' : 'kept';
  }

  async function run(entry) {
    if (!pendingFolderThere(entry)) return outOfReach(entry);
    for (const marker of entry.markerPaths) {
      if (!remover.unlinkBestEffort(marker)) return 'kept';
    }
    entry.versions ??= new Map();
    let source = entry.hiddenSummaryPath;
    if (!pathIsOccupied(entry.originalSummaryPath)) {
      try {
        fs.renameSync(entry.hiddenSummaryPath, entry.originalSummaryPath);
        source = entry.originalSummaryPath;
        entry.movedBack = true;
        // What an earlier try knew of the file moves along with it.
        const known = entry.versions.get(entry.hiddenSummaryPath);
        if (known) entry.versions.set(entry.originalSummaryPath, known);
      } catch (err) {
        log(`delete: note file not moved back before the trash: ${err?.code || 'error'}`);
      }
    }
    if (!(await remover.remove(source, entry.versions))) {
      return source === entry.originalSummaryPath ? 'visible' : 'kept';
    }
    // A drive that went during the removal makes the file look removed.
    if (!pendingFolderThere(entry)) return outOfReach(entry);
    entry.noteGone = true;
    onNoteGone(entry);
    // The rest is hygiene, not the note: one that stays behind is only logged.
    // All at once: a quit waits only so long, and what is not through by then
    // (the transcript, the recording) would stay on disk without its note.
    await Promise.all(entry.ancillaryPaths
      .filter((p) => mayRemove(entry, p))
      .map((p) => remover.remove(p, entry.versions)));
    return 'done';
  }

  // A note that was kept is hidden and out of the person's reach: it is no
  // longer offered for Undo, and it holds its name and the storage location. So
  // try again on our own for a while; after that (`entry.gaveUp`) it lets go of
  // the storage location, and a quit tries once more. What is left then is shown
  // again by the next launch that uses that location.
  function retryLater(entry) {
    entry.retries = (entry.retries || 0) + 1;
    if (entry.retries > maxRetries) {
      entry.gaveUp = true;
      return;
    }
    entry.timer = setTimer(() => { void commit(entry); }, retryMs);
    entry.timer?.unref?.();
  }

  // Ids of deletes that ended with the note back in place. The undo timer in main
  // can end one before the renderer asks for it, and the renderer must still hear
  // that the note is there, or its list goes on without it.
  const failed = new Set();

  // The outcome of a delete that is over; an id nobody knows is done already.
  function finishedAs(id) {
    return failed.has(id) ? 'visible' : 'done';
  }

  // Resolves to one of the outcomes above, never rejects. A second caller gets
  // the run that is under way. After 'kept' the next call tries again.
  return { commit, finishedAs };

  function commit(entry) {
    if (entry.commit) return entry.commit;
    // First of all, so that an Undo arriving now loses (it checks the state).
    entry.state = 'committing';
    if (entry.timer) {
      clearTimeout(entry.timer);
      entry.timer = null;
    }
    entry.commit = run(entry)
      .catch((err) => {
        log(`delete: not finished: ${err?.code || err?.name || 'error'}`);
        // Past the note file only the rest was left, which is hygiene.
        if (entry.noteGone) return 'done';
        if (!pendingFolderThere(entry)) return outOfReach(entry);
        if (pathIsOccupied(entry.hiddenSummaryPath)) return 'kept';
        return pathIsOccupied(entry.originalSummaryPath) ? 'visible' : 'done';
      })
      .then((outcome) => {
        entry.state = outcome;
        if (outcome === 'kept') {
          entry.commit = null;
          retryLater(entry);
        } else {
          if (outcome === 'visible') failed.add(entry.id);
          onDone(entry);
        }
        return outcome;
      });
    return entry.commit;
  }
}

module.exports = { createDeleteCommit };
