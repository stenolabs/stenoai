'use strict';

/**
 * Folders + storage-layout IPC handlers — the folder CRUD/ordering surface plus
 * the three storage-path handlers that own where user data lives (RFC #327
 * groups them as one "storage layout" module). The pilot extraction that
 * establishes the handler-group pattern: a single `registerFoldersIpc(deps)`
 * entry point that main.js calls once, in place, so registration timing and
 * behavior are identical to the inline handlers it replaces (ZERO behavior
 * change).
 *
 * Cross-cutting seams are injected — main.js stays the only place that wires
 * them:
 *   - runPythonScript          the bundled-backend invoker (backend-cli seam)
 *   - dialog                   electron dialog (native folder picker)
 *   - getMainWindow            accessor for the modal parent window
 *   - getUserDataDir           per-OS default data dir (storage-path display)
 *   - validateMeetingFilePath  symlink-safe containment check for meeting paths
 *   - setCachedCustomStoragePath  updates main.js's storage-path cache that the
 *                              file-validation readers consult
 *   - storageInUse             whether a recording, an import, a note job or a
 *                              pending delete still works in the current location
 *   - readStoredStoragePath()  the location config.json names, without a backend
 *   - changeStorage            runs the change while no new work can begin in
 *                              either location (storage-gate.js)
 */

const STORAGE_IN_USE_ERROR =
  'The storage location cannot be changed while Steno is recording, importing or working on a note, or while a deleted note can still be restored. Try again afterwards.';

// The backend creates the folders of the new location first, which can hang on a
// network drive that does not answer. Recordings are refused until the change
// ends, so it must.
const STORAGE_CHANGE_TIMEOUT_MS = 30_000;

function registerFoldersIpc({
  ipcMain,
  runPythonScript,
  dialog,
  getMainWindow,
  getUserDataDir,
  validateMeetingFilePath,
  setCachedCustomStoragePath,
  storageInUse = () => false,
  changeStorage = (run) => run(),
  readStoredStoragePath = () => undefined,
  // Optional (#413): notified with the canonical summary path after a note's
  // folder membership changes, so a downstream mirror (Obsidian sync) can react.
  onNoteFoldersChanged = () => {},
}) {
  // Storage path handlers
  ipcMain.handle('get-storage-path', async () => {
    try {
      const result = await runPythonScript('simple_recorder.py', ['get-storage-path'], true);
      const jsonData = JSON.parse(result.trim());
      // Python only returns the user's custom path (empty string when not set).
      // Augment with the platform default so the renderer can show "where your
      // data actually lives" without hardcoding the path. custom_path mirrors
      // storage_path but is null when empty for cleaner conditionals.
      const customPath = jsonData.storage_path && jsonData.storage_path.trim()
        ? jsonData.storage_path
        : null;
      // getUserDataDir() so the "where your data lives" path shown in Settings is
      // correct on Windows (%APPDATA%/stenoai), not a macOS literal. It already
      // resolves to the per-OS .../stenoai dir.
      const defaultPath = getUserDataDir();
      return {
        success: true,
        storage_path: customPath || defaultPath,
        custom_path: customPath,
        default_path: defaultPath,
      };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('set-storage-path', (event, storagePath) => changeStorage(async () => {
    const wanted = String(storagePath || '').trim();
    let before;
    try {
      // Work in progress resolves its folders per step: moved now, it would
      // write one part of a note to the old location and the rest to the new.
      if (storageInUse()) {
        return { success: false, error: STORAGE_IN_USE_ERROR, in_use: true };
      }
      before = readStoredStoragePath();
      const args = ['set-storage-path'];
      if (wanted) {
        args.push(wanted);
      }
      const result = await runPythonScript(
        'simple_recorder.py', args, false, {}, null, STORAGE_CHANGE_TIMEOUT_MS,
      );
      const jsonMatch = result.match(/\{.*\}/s);
      const answer = jsonMatch ? JSON.parse(jsonMatch[0]) : { success: true, storage_path: wanted };
      // The cached path that file validation uses. The backend reports a folder
      // it cannot use with success: false and stays with the one it had.
      if (answer.success !== false) setCachedCustomStoragePath(wanted || null);
      return answer;
    } catch (error) {
      // The backend can fail after it saved the new location, and then uses it.
      const stored = readStoredStoragePath();
      if (typeof stored === 'string' && stored !== before && stored === wanted) {
        setCachedCustomStoragePath(stored || null);
        return { success: true, storage_path: stored };
      }
      return { success: false, error: error.message };
    }
  }));

  ipcMain.handle('select-storage-folder', async () => {
    try {
      const result = await dialog.showOpenDialog(getMainWindow(), {
        properties: ['openDirectory', 'createDirectory'],
        title: 'Choose storage location for Steno data',
        buttonLabel: 'Select Folder'
      });

      if (!result.canceled && result.filePaths.length > 0) {
        return { success: true, folderPath: result.filePaths[0] };
      }
      return { success: false, error: 'No folder selected' };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  // Folder management handlers
  ipcMain.handle('list-folders', async () => {
    try {
      const result = await runPythonScript('simple_recorder.py', ['list-folders'], true);
      return { success: true, ...JSON.parse(result.trim()) };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('create-folder', async (event, name, color) => {
    try {
      const args = ['create-folder', name];
      if (color) args.push('--color', color);
      const result = await runPythonScript('simple_recorder.py', args);
      const jsonMatch = result.match(/\{.*\}/s);
      return jsonMatch ? JSON.parse(jsonMatch[0]) : { success: true };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('rename-folder', async (event, folderId, name) => {
    try {
      const result = await runPythonScript('simple_recorder.py', ['rename-folder', folderId, name]);
      const jsonMatch = result.match(/\{.*\}/s);
      return jsonMatch ? JSON.parse(jsonMatch[0]) : { success: true };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('update-folder-icon', async (event, folderId, icon) => {
    try {
      const result = await runPythonScript('simple_recorder.py', ['update-folder-icon', folderId, icon]);
      const jsonMatch = result.match(/\{.*\}/s);
      return jsonMatch ? JSON.parse(jsonMatch[0]) : { success: true };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('delete-folder', async (event, folderId) => {
    try {
      const result = await runPythonScript('simple_recorder.py', ['delete-folder', folderId]);
      const jsonMatch = result.match(/\{.*\}/s);
      return jsonMatch ? JSON.parse(jsonMatch[0]) : { success: true };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('reorder-folders', async (event, folderIds) => {
    try {
      const args = ['reorder-folders', ...folderIds];
      const result = await runPythonScript('simple_recorder.py', args);
      const jsonMatch = result.match(/\{.*\}/s);
      return jsonMatch ? JSON.parse(jsonMatch[0]) : { success: true };
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('add-meeting-to-folder', async (event, summaryFile, folderId) => {
    try {
      // Security: the renderer is untrusted, so containment-check the summary path
      // (symlink-safe, output/ only) and pass the canonical realPath to the backend.
      const validated = await validateMeetingFilePath(summaryFile);
      if (validated.error) {
        return { success: false, error: validated.error };
      }
      const result = await runPythonScript('simple_recorder.py', ['add-meeting-to-folder', validated.realPath, folderId]);
      const jsonMatch = result.match(/\{.*\}/s);
      const parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : { success: true };
      if (parsed.success !== false) onNoteFoldersChanged(validated.realPath);
      return parsed;
    } catch (error) {
      return { success: false, error: error.message };
    }
  });

  ipcMain.handle('remove-meeting-from-folder', async (event, summaryFile, folderId) => {
    try {
      // Security: the renderer is untrusted, so containment-check the summary path
      // (symlink-safe, output/ only) and pass the canonical realPath to the backend.
      const validated = await validateMeetingFilePath(summaryFile);
      if (validated.error) {
        return { success: false, error: validated.error };
      }
      const result = await runPythonScript('simple_recorder.py', ['remove-meeting-from-folder', validated.realPath, folderId]);
      const jsonMatch = result.match(/\{.*\}/s);
      const parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : { success: true };
      if (parsed.success !== false) onNoteFoldersChanged(validated.realPath);
      return parsed;
    } catch (error) {
      return { success: false, error: error.message };
    }
  });
}

module.exports = { registerFoldersIpc, STORAGE_IN_USE_ERROR };
