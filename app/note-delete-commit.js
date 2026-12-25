'use strict';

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
function createDeleteCommit({
  fs, remover, pathIsOccupied, onNoteGone = () => {}, mayRemove = () => true, onDone = () => {}, log = () => {},
}) {
  // 'done'    the note is gone
  // 'kept'    nothing changed: the note file is still hidden, try again later
  // 'visible' the note could not be removed and is back in place
  async function run(entry) {
    for (const marker of entry.markerPaths) {
      if (!remover.unlinkBestEffort(marker)) return 'kept';
    }
    let source = entry.hiddenSummaryPath;
    if (!pathIsOccupied(entry.originalSummaryPath)) {
      try {
        fs.renameSync(entry.hiddenSummaryPath, entry.originalSummaryPath);
        source = entry.originalSummaryPath;
      } catch (err) {
        log(`delete: note file not moved back before the trash: ${err?.code || 'error'}`);
      }
    }
    if (!(await remover.remove(source))) {
      return source === entry.originalSummaryPath ? 'visible' : 'kept';
    }
    onNoteGone(entry);
    // The rest is hygiene, not the note: one that stays behind is only logged.
    // All at once: a quit waits only so long, and what is not through by then
    // (the transcript, the recording) would stay on disk without its note.
    await Promise.all(entry.ancillaryPaths
      .filter((p) => mayRemove(entry, p))
      .map((p) => remover.remove(p)));
    return 'done';
  }

  // Resolves to one of the outcomes above, never rejects. A second caller gets
  // the run that is under way. After 'kept' the next call tries again.
  return function commit(entry) {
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
        if (pathIsOccupied(entry.hiddenSummaryPath)) return 'kept';
        return pathIsOccupied(entry.originalSummaryPath) ? 'visible' : 'done';
      })
      .then((outcome) => {
        if (outcome === 'kept') entry.commit = null;
        else onDone(entry);
        entry.state = outcome;
        return outcome;
      });
    return entry.commit;
  };
}

module.exports = { createDeleteCommit };
