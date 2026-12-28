const fs = require('fs');
const { writeFileAtomicSync } = require('./atomic-write');

// The chat history is one JSON file that every save replaces whole. So a load
// must tell "there is no history" apart from "the history could not be read":
// the first lets the renderer start from empty, the second must not, or its
// next save would replace every earlier chat.
function createChatSessionsStore({ v2Path, legacyPath, fsImpl = fs, now = Date.now, log = console.error }) {
  // True until a load has told what is on disk, and again after one that could
  // not. Saves are refused meanwhile, whatever the renderer does. A load that
  // finds no history at all counts as a success, so a first chat can be saved.
  let unread = true;

  function readText(filePath) {
    try {
      return { text: fsImpl.readFileSync(filePath, 'utf-8') };
    } catch (err) {
      if (err.code === 'ENOENT') return { missing: true };
      return { error: err };
    }
  }

  function load() {
    const v2 = readText(v2Path);
    if (v2.error) {
      // A lock, a permission or a drive that dropped. The file may be intact,
      // so leave it where it is and report the failure.
      unread = true;
      log(`[chat-sessions] v2 file could not be read: ${v2.error.message}`);
      return { success: false, error: `Chat history could not be read: ${v2.error.message}` };
    }
    if (!v2.missing) {
      try {
        const data = JSON.parse(v2.text);
        unread = false;
        return { success: true, data };
      } catch (err) {
        // Not JSON: set it aside so it stops failing every load, then fall
        // through to the legacy migration or an empty history.
        const corruptPath = `${v2Path}.corrupt-${now()}`;
        try {
          fsImpl.renameSync(v2Path, corruptPath);
        } catch (renameErr) {
          // Still in place, and the next save would replace it.
          unread = true;
          log(`[chat-sessions] v2 file is not valid and could not be set aside: ${renameErr.message}`);
          return { success: false, error: `Chat history is damaged and could not be set aside: ${renameErr.message}` };
        }
        log(`[chat-sessions] v2 file is not valid, set aside as ${corruptPath}: ${err.message}`);
      }
    }
    // First run on the new renderer: try to migrate from the legacy file.
    // It is read but never modified, so the legacy renderer remains intact.
    const legacy = readText(legacyPath);
    if (legacy.error) {
      // Not an empty history either: the first save would create the v2 file,
      // and the legacy one would never be looked at again.
      unread = true;
      log(`[chat-sessions] legacy file could not be read: ${legacy.error.message}`);
      return { success: false, error: `Chat history could not be read: ${legacy.error.message}` };
    }
    unread = false;
    if (!legacy.missing) {
      try {
        return { success: true, data: JSON.parse(legacy.text), migratedFromLegacy: true };
      } catch (err) {
        log(`[chat-sessions] legacy file is not valid: ${err.message}`);
      }
    }
    return { success: true, data: null };
  }

  function save(data) {
    if (unread) {
      return { success: false, error: 'Chat history has not been loaded, so it was not replaced.' };
    }
    try {
      writeFileAtomicSync(v2Path, JSON.stringify(data));
      return { success: true };
    } catch (err) {
      return { success: false, error: err.message };
    }
  }

  return { load, save };
}

module.exports = { createChatSessionsStore };
