'use strict';

const fs = require('node:fs/promises');
const { constants } = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');
const { sameAudioSource, sameFileIdentity } = require('./meeting-transfer-audio');
const { readPackage, writePackage } = require('./meeting-transfer-codec');
const { importIntoLibrary, transferSummaryPath, makeExportContent, importedAudioSources, privateDirectory } = require('./meeting-transfer-store');
const { STORAGE_CHANGING_ERROR } = require('./storage-gate');

const COPY = {
  invalid_package: 'This Steno package is damaged or invalid.',
  unsupported_format: 'This Steno package uses an unsupported format version.',
  package_too_large: 'This Steno package exceeds the supported transfer limits.',
  insufficient_space: 'There is not enough free disk space for this Steno package.',
  unsafe_file: 'Select a regular Steno package file.',
  source_changed: 'The source changed while it was being read. Try again.',
  destination_exists: 'A file already exists at that location. Choose a new filename.',
  unsupported_audio: 'This package contains an unsupported audio format. Ask the sender to export it without audio.',
  transfer_conflict: 'A different version of this meeting has already been imported. The existing meeting was kept.',
  unsafe_storage: 'Steno could not safely access the meeting storage.',
  empty_package: 'This meeting has no notes, transcript, or selected audio to export.',
  import_unfinished: 'Another import of this meeting is still running or was just interrupted. Wait a minute and import the package again.',
  delete_pending: 'This meeting was just deleted. Undo the deletion, or wait a few seconds and import the package again.',
  storage_changing: STORAGE_CHANGING_ERROR,
  storage_unreachable: 'The storage location is not reachable. Reconnect the drive or share, then import the package again.',
  busy: 'Wait until recording and processing have finished, then try again.',
  transfer_failed: 'The Steno package could not be transferred. Check available disk space and try again.',
};

// On export the audio is the user's own recording, so the import advice to
// ask the sender does not apply.
const EXPORT_COPY = {
  ...COPY,
  unsupported_audio: 'The audio of this meeting could not be converted. Export it without audio.',
};

function safeFailure(error, copy = COPY) {
  const code = Object.hasOwn(copy, error?.code) ? error.code : 'transfer_failed';
  return { success: false, error: copy[code], error_code: code };
}

function registerMeetingTransferIpc({ app, ipcMain, dialog, getMainWindow, exposeMainWindow,
  isBusy, getOutputDir, getUserDataDir, readMeeting, findAudioSource, prepareAudio,
  makeShareMenu, quitWaitMs = 20000, enterStorage = async () => () => {}, isStorageReachable = () => true, isQuitting = () => false, isDeletePending = () => false, platform = process.platform }) {
  const pendingFiles = [];
  let readyContents = null;
  const observedContents = new WeakSet();
  let serial = Promise.resolve();
  let writing = null; // settles once the running import or export has written
  let waitedInVain = null;
  const run = (operation) => {
    const next = serial.then(operation, operation);
    serial = next.catch(() => {});
    return next;
  };
  // Electron's ShareMenu (and with it AirDrop) exists only on macOS. Every
  // other step is platform-neutral, so other platforms save without sharing.
  const canShare = platform === 'darwin';
  const guard = (summaryFile) => {
    if (isBusy(summaryFile)) throw { code: 'busy' };
  };
  const currentWindow = () => {
    const win = getMainWindow();
    if (!win || win.isDestroyed()) throw { code: 'transfer_failed' };
    return win;
  };
  // With "Keep running", or on macOS, the window can be closed meanwhile. What is
  // asked or reported then would stand alone, and an alert blocks the hidden page.
  const showWindow = () => {
    const win = getMainWindow();
    if (win && !win.isDestroyed() && !win.isVisible() && !isQuitting()) exposeMainWindow();
  };
  const checkSender = (event) => event.sender === currentWindow().webContents;

  async function importFile(filePath) {
    let pkg;
    let written = () => {};
    try {
      guard();
      const win = currentWindow();
      if (filePath === undefined) {
        const selected = await dialog.showOpenDialog(win, {
          title: 'Import Steno package', properties: ['openFile'],
          filters: [{ name: 'Steno meeting', extensions: ['stenomeeting'] }],
        });
        if (selected.canceled || !selected.filePaths.length) return { success: true, cancelled: true };
        [filePath] = selected.filePaths;
      }
      if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || path.extname(filePath).toLowerCase() !== '.stenomeeting') {
        throw { code: 'invalid_package' };
      }
      pkg = await readPackage(filePath, { scratchRoot: await privateDirectory(getUserDataDir(), 'meeting-transfer') });
      showWindow();
      const selection = await dialog.showMessageBox(win, {
        type: 'question', title: 'Import Steno package', message: pkg.meeting.title,
        detail: `Includes ${pkg.manifest.capabilities.join(', ')}. This creates a local meeting. Existing meetings will not be overwritten.`,
        buttons: ['Import', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true,
      });
      if (selection.response !== 0) return { success: true, cancelled: true };
      const leaveStorage = await enterStorage();
      if (!leaveStorage) throw { code: 'storage_changing' };
      let result;
      try {
        guard();
        if (isQuitting()) throw { code: 'busy' };
        // Without its drive the library would be created anew on another disk.
        if (!isStorageReachable()) throw { code: 'storage_unreachable' };
        writing = new Promise(resolve => { written = resolve; });
        // During the undo window the deleted meeting is hidden, not gone. A second
        // copy under its name would block Undo and lose the edited original.
        // Asked again right before publishing, for a deletion during the import.
        const output = getOutputDir();
        const refuseDeleted = () => {
          if (isDeletePending(transferSummaryPath(output, pkg.manifest.sourceMeetingID))) throw { code: 'delete_pending' };
        };
        refuseDeleted();
        result = await importIntoLibrary(pkg, output, { beforePublish: refuseDeleted });
      } finally { leaveStorage(); }
      showWindow();
      currentWindow().webContents.send('meeting-transfer-imported', result);
      return { success: true, ...result };
    } catch (error) { showWindow(); return safeFailure(error); }
    finally {
      try { if (pkg) await pkg.cleanup(); } finally { writing = null; written(); }
    }
  }

  // Quitting or updating in the middle of an import would leave copies of its
  // audio in the library, in the middle of an export half a package. What to wait
  // for, but not forever: null when nothing is being written, or it was waited
  // for in vain before.
  const whenWritten = () => {
    if (!writing || writing === waitedInVain) return null;
    const running = writing;
    let timer;
    return Promise.race([running, new Promise(resolve => {
      timer = setTimeout(() => { waitedInVain = running; resolve(); }, quitWaitMs);
    })]).finally(() => clearTimeout(timer));
  };

  async function exportFile(summaryFile) {
    let prepared;
    let written = () => {};
    try {
      guard(summaryFile);
      const win = currentWindow();
      const snapshot = await readMeeting(summaryFile);
      // Only the first recording of a continued note is found, by its name or as
      // the imported track. Offer no audio rather than a part of it next to the
      // whole transcript. Older notes only carry the divider in the transcript.
      const continued = snapshot.meeting.continued_recordings?.length > 0
        || /^--- Resumed\b.*---$/m.test(snapshot.meeting.transcript ?? '');
      const hasImportedAudio = !continued && Array.isArray(snapshot.meeting.steno_transfer?.audio)
        && snapshot.meeting.steno_transfer.audio.length > 0;
      const sourceAudio = hasImportedAudio || continued ? null : await findAudioSource(snapshot.realPath).catch(() => null);
      const canIncludeAudio = hasImportedAudio || !!sourceAudio;
      const buttons = canShare ? ['Save and share…', 'Save…', 'Cancel'] : ['Save…', 'Cancel'];
      const cancelId = buttons.length - 1;
      const selection = await dialog.showMessageBox(win, {
        type: 'question', title: 'Export Steno package', message: snapshot.meeting.session_info.name || 'Meeting',
        detail: canShare
          ? 'The package includes the saved notes, summary and transcript. It is not encrypted. After saving, choose AirDrop in the sharing menu to send it to another device.'
          : 'The package includes the saved notes, summary and transcript. It is not encrypted. Copy the saved file to the other device to open it there.',
        buttons, defaultId: 0, cancelId, noLink: true,
        ...(canIncludeAudio ? { checkboxLabel: 'Include audio', checkboxChecked: false } : {}),
      });
      if (selection.response === cancelId) return { success: true, cancelled: true };
      const share = canShare && selection.response === 0;
      const selected = await dialog.showSaveDialog(win, {
        title: 'Save Steno package', defaultPath: 'Meeting.stenomeeting',
        filters: [{ name: 'Steno meeting', extensions: ['stenomeeting'] }],
      });
      if (selected.canceled || !selected.filePath) return { success: true, cancelled: true };
      guard(summaryFile);
      if (isQuitting()) throw { code: 'busy' };
      writing = new Promise(resolve => { written = resolve; });
      // Reject a changed source rather than sending a different snapshot from
      // the one whose title and inclusion choices the user confirmed.
      const fresh = await readMeeting(summaryFile);
      if (snapshot.fingerprint !== fresh.fingerprint) throw { code: 'source_changed' };
      let audio = [];
      if (selection.checkboxChecked === true) {
        if (!canIncludeAudio) throw { code: 'unsafe_storage' };
        // Audio can be large or independently unavailable. Read and validate it
        // only after selection; a text-only export never depends on its bytes.
        if (hasImportedAudio) audio = await importedAudioSources(snapshot.meeting, snapshot.realPath);
        else {
          const freshAudio = await findAudioSource(fresh.realPath);
          if (!sameAudioSource(sourceAudio, freshAudio)) throw { code: 'source_changed' };
          prepared = await prepareAudio(freshAudio);
          audio = prepared.audio;
        }
      }
      const content = await makeExportContent(snapshot.meeting, snapshot.realPath, getUserDataDir(), audio, app.getVersion());
      // Linux save dialogs return the typed name without adding the extension,
      // and Windows' may keep a name with a dot in it ("Sprint 1.2") as typed.
      const chosen = path.resolve(selected.filePath);
      const destination = platform !== 'darwin' && path.extname(chosen).toLowerCase() !== '.stenomeeting'
        ? `${chosen}.stenomeeting` : chosen;
      if (path.extname(destination).toLowerCase() !== '.stenomeeting') throw { code: 'invalid_package' };
      // The writer uses exclusive create: even a save-dialog overwrite
      // confirmation never allows us to truncate a pre-existing package.
      await writePackage(destination, content);
      if (share) {
        // ShareMenu supplies no transfer-completed event. Share the deliberately
        // saved file, which remains available after the menu closes.
        makeShareMenu({ filePaths: [destination] }).popup({ window: win });
      }
      return { success: true, cancelled: false };
    } catch (error) { showWindow(); return safeFailure(error, EXPORT_COPY); }
    finally {
      try { if (prepared) await prepared.cleanup(); } finally { writing = null; written(); }
    }
  }

  const drain = () => {
    const win = getMainWindow();
    if (!win || win.isDestroyed() || readyContents !== win.webContents) return;
    while (pendingFiles.length) {
      const file = pendingFiles.shift();
      void run(async () => {
        exposeMainWindow();
        const result = await importFile(file);
        if (!result.success) await dialog.showMessageBox(currentWindow(), {
          type: 'error', title: 'Import Steno package', message: result.error,
        });
      }).catch(() => {});
    }
  };
  const openFile = (arg, workingDirectory) => {
    const file = packageFromArgument(arg, workingDirectory, platform);
    if (!file) return false;
    if (pendingFiles.length < 32 && !pendingFiles.includes(file)) pendingFiles.push(file);
    drain();
    return true;
  };
  if (platform === 'darwin') app.on('open-file', (event, file) => {
    if (openFile(file)) event.preventDefault();
  });

  ipcMain.handle('import-meeting-package', (event, file) => {
    if (!checkSender(event)) return safeFailure({ code: 'transfer_failed' });
    return run(() => importFile(file));
  });
  ipcMain.handle('export-meeting-package', (event, file) => {
    if (!checkSender(event)) return safeFailure({ code: 'transfer_failed' });
    return run(() => exportFile(file));
  });
  ipcMain.handle('meeting-transfer-ready', (event) => {
    if (!checkSender(event)) return safeFailure({ code: 'transfer_failed' });
    readyContents = event.sender;
    if (!observedContents.has(event.sender)) {
      observedContents.add(event.sender);
      // Hash-route changes also emit did-start-loading, but keep the React
      // subscriber mounted. Only a new main document needs a fresh handshake.
      event.sender.on('did-start-navigation', details => {
        if (details.isMainFrame && !details.isSameDocument && readyContents === event.sender) readyContents = null;
      });
      event.sender.once('destroyed', () => { if (readyContents === event.sender) readyContents = null; });
    }
    drain();
    return { success: true };
  });
  return { openFile, whenWritten, isWriting: () => writing !== null };
}

// macOS delivers absolute paths through open-file. Windows and Linux pass the
// file on the command line: a path relative to the launching directory, or a
// file:// URI from a desktop entry's %U. Switches, other URL schemes (such as
// stenoai:// shortcuts) and Windows network or device paths are never treated
// as packages. Windows paths are parsed with Windows rules on every host.
function packageFromArgument(arg, workingDirectory, platform = process.platform) {
  if (typeof arg !== 'string' || !arg || arg.startsWith('-')) return null;
  const windows = platform === 'win32';
  const paths = windows ? path.win32 : path.posix;
  let file = arg;
  if (/^file:/i.test(arg)) {
    try { file = fileURLToPath(arg, { windows }); } catch { return null; }
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(arg) || /^stenoai:/i.test(arg)
    || (windows && /^[a-z][a-z0-9+.-]+:/i.test(arg))) {
    // On Linux a colon is an ordinary filename character (notes:2026.stenomeeting).
    return null;
  }
  if (paths.extname(file).toLowerCase() !== '.stenomeeting') return null;
  // Reserved device names open a device on Windows, whatever the extension or
  // trailing spaces, and a colon after the drive names an alternate stream.
  if (windows && (/^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])\s*(\.|$)/i.test(paths.basename(file))
    || file.replace(/^[a-z]:[\\/]/i, '').includes(':'))) return null;
  // A Windows path is either fully qualified (C:\...) or relative to the
  // launching directory. Root-relative (\dir\x) and drive-relative (C:x)
  // forms depend on per-drive state that a second instance does not share.
  const qualified = value => (windows ? /^[a-z]:[\\/]/i.test(value) : paths.isAbsolute(value));
  if (windows && (/^[\\/]/.test(file) || /^[a-z]:(?![\\/])/i.test(file))) return null;
  if (!qualified(file)) {
    if (typeof workingDirectory !== 'string' || !qualified(workingDirectory)) return null;
    file = paths.resolve(workingDirectory, file);
  }
  return paths.normalize(file);
}

// Capture a fixed local source before decoding/converting it. Never pass a
// renderer-supplied arbitrary file into ffmpeg through the export handler.
async function copyRegularFile(source, target, expectedIdentity) {
  const handle = await fs.open(source, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    if (expectedIdentity && !sameFileIdentity(expectedIdentity, before)) throw { code: 'source_changed' };
    if (!before.isFile() || before.size > 16n * 1024n ** 3n) throw { code: 'unsupported_audio' };
    const output = await fs.open(target, 'wx', 0o600);
    try {
      const buf = Buffer.alloc(1024 * 1024);
      let position = 0;
      while (position < Number(before.size)) {
        const { bytesRead } = await handle.read(buf, 0, Math.min(buf.length, Number(before.size) - position), position);
        if (!bytesRead) throw { code: 'unsupported_audio' };
        let written = 0;
        while (written < bytesRead) written += (await output.write(buf, written, bytesRead - written)).bytesWritten;
        position += bytesRead;
      }
      const after = await handle.stat({ bigint: true });
      if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw { code: 'source_changed' };
    } finally { await output.close(); }
  } finally { await handle.close(); }
}

module.exports = { registerMeetingTransferIpc, copyRegularFile, safeFailure, packageFromArgument };
