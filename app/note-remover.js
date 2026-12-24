'use strict';

const path = require('path');

// Removes the files of a deleted note once its Undo window is over. They go to
// the system trash, so a note deleted by mistake can still be brought back
// after the window. A refusal is tried once more after a moment, as it can be
// a passing one (a virus scanner on Windows, a busy disk). Only when the trash
// refuses the file again is it removed for good: some network shares and Linux
// sessions have no trash.
function createNoteRemover({
  fs, trashItem, attempts = 3, retryMs = 250, setTimer = setTimeout, log = () => {},
}) {
  // True if the file is gone after this call (removed or already absent),
  // false if it survived every attempt (e.g. a permanently locked file).
  function unlinkBestEffort(p) {
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        fs.unlinkSync(p);
        return true;
      } catch (err) {
        if (err && err.code === 'ENOENT') return true;
        // Transient (EBUSY/EPERM on Windows): retry, else give up.
      }
    }
    log(`delete: ${kindOf(p)} could not be removed`);
    return false;
  }

  function isGone(p) {
    try {
      fs.lstatSync(p);
      return false;
    } catch (err) {
      return err?.code === 'ENOENT';
    }
  }

  // Resolves true if the file is no longer at `p`: in the trash, removed, or
  // never there. Never rejects.
  async function remove(p) {
    if (isGone(p)) return true;
    if (!trashItem) return unlinkBestEffort(p);
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (attempt > 1) await new Promise((resolve) => setTimer(resolve, retryMs));
      try {
        await trashItem(p);
        return true;
      } catch (err) {
        if (isGone(p)) return true;
        log(`delete: the trash refused ${kindOf(p)} (attempt ${attempt}): ${reasonOf(err, p)}`);
      }
    }
    log(`delete: removing ${kindOf(p)} for good`);
    return unlinkBestEffort(p);
  }

  return { remove, unlinkBestEffort };
}

// For the log: a note's file name can hold the meeting's title, so say what
// kind of file it is instead.
function kindOf(p) {
  const kind = /_(summary|transcript|reports|original|call|speakers)\./.exec(path.basename(p));
  return kind ? `a ${kind[1]} file` : `a ${path.extname(p) || 'plain'} file`;
}

function reasonOf(err, p) {
  if (err?.code) return err.code;
  const message = String(err?.message || 'unknown error');
  return message.split(p).join('<file>').split(path.basename(p)).join('<file>');
}

module.exports = { createNoteRemover };
