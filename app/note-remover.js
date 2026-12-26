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
  // `look` is asked before each of them: a file that was replaced stays, and
  // while the drive does not say which file it is, nothing is removed.
  function unlinkBestEffort(p, look = () => 'same') {
    for (let attempt = 0; attempt < attempts; attempt++) {
      const now = look();
      if (now === 'replaced') return replaced(p);
      if (now === 'unknown') {
        if (isGone(p)) return true;
        continue;
      }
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

  // Tells a file from a newer one saved under the same name. Null if the drive
  // does not say just now: no sign of another file, but none of ours either.
  function versionOf(p) {
    try {
      const { ino, size, mtimeNs } = fs.lstatSync(p, { bigint: true });
      return `${ino}:${size}:${mtimeNs}`;
    } catch (_) {
      return null;
    }
  }

  // Resolves true if the file is no longer at `p`: in the trash, removed, or
  // never there. False if it is still there, or if another file took its place
  // between the attempts (a sync client, say): that one is not ours to remove.
  // `versions` remembers the files of one delete, so that trying again later does
  // not take the other file for ours. Never rejects.
  async function remove(p, versions = new Map()) {
    if (isGone(p)) return true;
    const look = () => {
      const now = versionOf(p);
      if (now === null) return 'unknown';
      if (!versions.has(p)) versions.set(p, now);
      return versions.get(p) === now ? 'same' : 'replaced';
    };
    if (!trashItem) return unlinkBestEffort(p, look);
    if (look() === 'replaced') return replaced(p);
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (attempt > 1) {
        await new Promise((resolve) => setTimer(resolve, retryMs));
        if (isGone(p)) return true;
        if (look() === 'replaced') return replaced(p);
      }
      try {
        await trashItem(p);
        return true;
      } catch (err) {
        if (isGone(p)) return true;
        log(`delete: the trash refused ${kindOf(p)} (attempt ${attempt}): ${reasonOf(err)}`);
      }
    }
    if (isGone(p)) return true;
    if (look() === 'replaced') return replaced(p);
    log(`delete: removing ${kindOf(p)} for good`);
    return unlinkBestEffort(p, look);
  }

  function replaced(p) {
    log(`delete: ${kindOf(p)} was replaced meanwhile and stays`);
    return false;
  }

  return { remove, unlinkBestEffort };
}

// For the log: a note's file name can hold the meeting's title, so say what
// kind of file it is instead.
function kindOf(p) {
  const kind = /_(summary|transcript|reports|original|call|speakers)\./.exec(path.basename(p));
  return kind ? `a ${kind[1]} file` : `a ${path.extname(p) || 'plain'} file`;
}

// The system's own message can hold the name too, in more than one spelling.
function reasonOf(err) {
  return err?.code || err?.name || 'unknown error';
}

module.exports = { createNoteRemover };
