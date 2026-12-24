'use strict';

// Removes the files of a deleted note once its Undo window is over. They go to
// the system trash, so a note deleted by mistake can still be brought back
// after the window. Where there is no trash (some network shares, a Linux
// session without a trash service) the file is removed for good, as before.
function createNoteRemover({ fs, trashItem, attempts = 3 }) {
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
    return false;
  }

  // Resolves true if the file is no longer at `p`: in the trash, removed, or
  // never there. Never rejects.
  async function remove(p) {
    try {
      fs.lstatSync(p);
    } catch (err) {
      if (err && err.code === 'ENOENT') return true;
    }
    if (trashItem) {
      try {
        await trashItem(p);
        return true;
      } catch (_) {
        // No trash for this file: fall through to removing it.
      }
    }
    return unlinkBestEffort(p);
  }

  return { remove, unlinkBestEffort };
}

module.exports = { createNoteRemover };
