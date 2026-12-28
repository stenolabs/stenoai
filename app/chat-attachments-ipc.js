'use strict';

const {
  MAX_FILES_PER_ADD,
  SUPPORTED_EXTENSIONS,
  isValidAttachmentId,
  removeAttachment,
  readAttachmentText,
  extractFiles,
  validatePaths,
} = require('./chat-attachments');

/**
 * chat-attachment-pick / -add / -remove / -read.
 *   attachmentsDir()  → <userData>/chat-attachments (a function: the data dir
 *                        is only known once the app is ready)
 *   runExtract(file)  → stdout of `extract-attachment <file>` (chat-attachments.js
 *                        makeRunExtract: its own subprocess with a kill timeout)
 */
function registerChatAttachmentsIpc({ ipcMain, dialog, getMainWindow, runExtract, attachmentsDir }) {
  const fail = (e) => ({ success: false, error: e && e.message ? e.message : 'Failed' });

  // `room` is how many more files the composer takes; the surplus is not read.
  ipcMain.handle('chat-attachment-pick', async (_event, room) => {
    try {
      const limit = Number.isInteger(room) && room > 0 ? Math.min(room, MAX_FILES_PER_ADD) : MAX_FILES_PER_ADD;
      const win = getMainWindow();
      const result = await (win ? dialog.showOpenDialog(win, pickOptions()) : dialog.showOpenDialog(pickOptions()));
      if (!result || result.canceled || !result.filePaths || result.filePaths.length === 0) {
        return { success: true, cancelled: true, attachments: [], errors: [] };
      }
      const paths = result.filePaths.slice(0, limit);
      const outcome = await extractFiles(attachmentsDir(), validatePaths(paths), { runExtract });
      if (result.filePaths.length > limit) {
        outcome.errors.push({ name: '', code: 'too-many', error: `Attach up to ${MAX_FILES_PER_ADD} files at a time.` });
      }
      return { success: true, ...outcome };
    } catch (e) {
      return fail(e);
    }
  });

  ipcMain.handle('chat-attachment-add', async (_event, paths) => {
    try {
      const outcome = await extractFiles(attachmentsDir(), validatePaths(paths), { runExtract });
      return { success: true, ...outcome };
    } catch (e) {
      return fail(e);
    }
  });

  ipcMain.handle('chat-attachment-remove', async (_event, id) => {
    try {
      if (!isValidAttachmentId(id)) throw new Error('Invalid attachment id');
      return { success: true, removed: removeAttachment(attachmentsDir(), id) };
    } catch (e) {
      return fail(e);
    }
  });

  ipcMain.handle('chat-attachment-read', async (_event, id) => {
    try {
      if (!isValidAttachmentId(id)) throw new Error('Invalid attachment id');
      const text = readAttachmentText(attachmentsDir(), id);
      if (text === null) return { success: false, error: 'This attachment is no longer available.' };
      return { success: true, text };
    } catch (e) {
      return fail(e);
    }
  });
}

function pickOptions() {
  return {
    properties: ['openFile', 'multiSelections'],
    filters: [{ name: 'Documents', extensions: SUPPORTED_EXTENSIONS }],
  };
}

module.exports = { registerChatAttachmentsIpc };
