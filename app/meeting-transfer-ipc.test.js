'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { writePackage, readPackage } = require('./meeting-transfer-codec');
const { registerMeetingTransferIpc } = require('./meeting-transfer-ipc');
const ID = '11111111-2222-4333-8444-555555555555';
async function setup(t, { platform = 'darwin', busy = false, findAudio, onSave, fingerprint, prepareAudio, enterStorage, isDeletePending, extra = {} } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'steno-transfer-ipc-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const handlers = {};
  const app = new EventEmitter();
  app.getVersion = () => 'test';
  const webContents = new EventEmitter();
  const events = [];
  webContents.send = (channel, value) => { events.push({ channel, value }); };
  let visible = true;
  const win = { webContents, isDestroyed: () => false, isVisible: () => visible };
  let response = 0;
  let checkBox = false;
  let source = null;
  let shared = null;
  const boxes = [];
  const meeting = { session_info: { name: 'Synthetic export' }, user_notes: 'Synthetic agenda', transcript: 'Synthetic transcript' };
  const file = path.join(root, 'fixture.stenomeeting');
  await writePackage(file, { meeting: { sourceMeetingID: ID, title: 'Synthetic meeting', createdAt: 500000000, sourceStatus: 'ready' }, notes: 'Synthetic agenda' });
  const destination = path.join(root, 'export.stenomeeting');
  const service = registerMeetingTransferIpc({
    app, platform,
    ipcMain: { handle: (name, callback) => { handlers[name] = callback; } },
    dialog: {
      showOpenDialog: async () => ({ canceled: false, filePaths: [file] }),
      showMessageBox: async (_win, options) => { boxes.push({ ...options, visible }); return { response, checkboxChecked: checkBox }; },
      showSaveDialog: async () => { if (onSave) await onSave(); return { canceled: false, filePath: destination }; },
    },
    getMainWindow: () => win, exposeMainWindow: () => { visible = true; }, isBusy: () => busy,
    ...(enterStorage ? { enterStorage } : {}), ...extra,
    getOutputDir: () => path.join(root, 'output'), getUserDataDir: () => root, isDeletePending,
    readMeeting: async () => ({ realPath: path.join(root, 'output', 'original_summary.json'), fingerprint: fingerprint ? fingerprint() : 'same',
      meeting }),
    findAudioSource: findAudio || (async () => source),
    prepareAudio: prepareAudio || (async () => { throw new Error('Audio must not be read without selection'); }),
    makeShareMenu: (items) => ({ popup: () => { shared = items; } }),
  });
  return { root, app, events, webContents, file, destination, service, meeting,
    invoke: (name, ...args) => handlers[name]({ sender: webContents }, ...args),
    hide: () => { visible = false; }, visible: () => visible,
    response: value => { response = value; }, shared: () => shared, boxes,
    source: value => { source = value; },
    includeAudio: value => { checkBox = value; },
  };
}
async function until(check) {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.fail('Expected queued transfer completion');
}
test('cold open-file waits for subscribed renderer, reload waits for a fresh ready handshake', async t => {
  const ctx = await setup(t);
  let prevented = false;
  ctx.app.emit('open-file', { preventDefault() { prevented = true; } }, ctx.file);
  assert.equal(prevented, true);
  assert.equal(ctx.events.length, 0);
  await ctx.invoke('meeting-transfer-ready');
  await until(() => ctx.events.length === 1);
  assert.equal(ctx.events[0].channel, 'meeting-transfer-imported');
  ctx.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  ctx.service.openFile(ctx.file);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(ctx.events.length, 1);
  await ctx.invoke('meeting-transfer-ready');
  await until(() => ctx.events.length === 2);
  assert.equal(ctx.events[1].value.duplicate, true);
});
test('same-document meeting navigation and subframe loads keep the import listener ready', async t => {
  const ctx = await setup(t);
  await ctx.invoke('meeting-transfer-ready');
  ctx.service.openFile(ctx.file);
  await until(() => ctx.events.length === 1);
  // Electron emits did-start-loading even for the React hash-route change.
  ctx.webContents.emit('did-start-loading');
  ctx.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
  ctx.webContents.emit('did-start-navigation', { isMainFrame: false, isSameDocument: false });
  ctx.service.openFile(ctx.file);
  await until(() => ctx.events.length === 2);
  assert.equal(ctx.events[1].value.duplicate, true);
});
test('a meeting in its undo window is not imported a second time', async t => {
  let pending = true;
  const asked = [];
  const ctx = await setup(t, { isDeletePending: file => { asked.push(file); return pending; } });
  const refused = await ctx.invoke('import-meeting-package', ctx.file);
  assert.equal(refused.error_code, 'delete_pending');
  assert.deepEqual(asked, [path.join(ctx.root, 'output', `transfer_${ID}_summary.json`)]);
  await assert.rejects(fs.stat(asked[0]), { code: 'ENOENT' });
  pending = false;
  const imported = await ctx.invoke('import-meeting-package', ctx.file);
  assert.equal(imported.success, true);
  assert.equal(imported.summaryFile, asked[0]);
});
test('a meeting deleted while its package is being imported is not published again', async t => {
  let asked = 0;
  const ctx = await setup(t, { isDeletePending: () => ++asked > 1 });
  assert.equal((await ctx.invoke('import-meeting-package', ctx.file)).error_code, 'delete_pending');
  assert.equal(asked, 2);
  assert.deepEqual(await fs.readdir(path.join(ctx.root, 'output', '.meeting-transfer')), []);
});
test('a continued note offers no audio, since only its first recording would be found', async t => {
  const ctx = await setup(t, { findAudio: async () => assert.fail('no audio lookup expected') });
  ctx.meeting.continued_recordings = ['later'];
  assert.equal((await ctx.invoke('export-meeting-package', 'synthetic')).success, true);
  assert.equal(ctx.boxes[0].checkboxLabel, undefined);
  const older = await setup(t, { findAudio: async () => assert.fail('no audio lookup expected') });
  older.meeting.transcript = 'First part\n\n--- Resumed 10:15 ---\n\nSecond part';
  older.meeting.steno_transfer = { audio: [{}] };
  assert.equal((await older.invoke('export-meeting-package', 'synthetic')).success, true);
  assert.equal(older.boxes[0].checkboxLabel, undefined);
});
test('import cancellation leaves no library, and busy states reject before dialogs', async t => {
  const ctx = await setup(t);
  ctx.response(1);
  assert.equal((await ctx.invoke('import-meeting-package', ctx.file)).cancelled, true);
  await assert.rejects(fs.stat(path.join(ctx.root, 'output')), { code: 'ENOENT' });
  const blocked = await setup(t, { busy: true });
  assert.equal((await blocked.invoke('import-meeting-package', blocked.file)).error_code, 'busy');
  assert.equal(blocked.events.length, 0);
});
for (const platform of ['win32', 'linux']) {
  test(`${platform} imports from the picker and the command line without macOS open-file`, async t => {
    const ctx = await setup(t, { platform });
    assert.equal(ctx.app.listenerCount('open-file'), 0);
    const picked = await ctx.invoke('import-meeting-package');
    assert.equal(picked.success, true);
    assert.equal(picked.duplicate, false);
    await ctx.invoke('meeting-transfer-ready');
    assert.equal(ctx.service.openFile('--no-sandbox'), false);
    // Real paths follow the host's rules; the Windows parsing rules are
    // covered on every host by the packageFromArgument test.
    if ((platform === 'win32') !== (process.platform === 'win32')) return;
    // A file manager may launch the app with a path relative to its directory.
    assert.equal(ctx.service.openFile(path.basename(ctx.file), path.dirname(ctx.file)), true);
    await until(() => ctx.events.length === 2);
    assert.equal(ctx.events[1].value.duplicate, true);
  });
  test(`${platform} export saves without the macOS share menu`, async t => {
    const ctx = await setup(t, { platform });
    ctx.response(0);
    const result = await ctx.invoke('export-meeting-package', 'synthetic');
    assert.equal(result.success, true);
    assert.equal(ctx.shared(), null);
    const pkg = await readPackage(ctx.destination);
    try { assert.equal(pkg.notes, 'Synthetic agenda'); } finally { await pkg.cleanup(); }
    const exportBox = ctx.boxes.at(-1);
    assert.deepEqual(exportBox.buttons, ['Save…', 'Cancel']);
    assert.equal(exportBox.cancelId, 1);
    assert.doesNotMatch(exportBox.detail, /AirDrop/);
  });
  test(`${platform} export treats its last button as Cancel`, async t => {
    const ctx = await setup(t, { platform });
    ctx.response(1);
    assert.equal((await ctx.invoke('export-meeting-package', 'synthetic')).cancelled, true);
    await assert.rejects(fs.stat(ctx.destination), { code: 'ENOENT' });
  });
}
test('export excludes available audio by default and shares only the completed saved file', async t => {
  const ctx = await setup(t);
  ctx.source('/synthetic/recording.wav');
  const result = await ctx.invoke('export-meeting-package', 'synthetic');
  assert.equal(result.success, true);
  assert.deepEqual(ctx.shared(), { filePaths: [ctx.destination] });
  const pkg = await readPackage(ctx.destination);
  try {
    assert.equal(pkg.audio.length, 0);
    assert.equal(pkg.notes, 'Synthetic agenda');
  } finally { await pkg.cleanup(); }
});
test('text-only export succeeds when imported audio is unavailable; selecting it fails safely', async t => {
  const ctx = await setup(t);
  ctx.meeting.steno_transfer = { sourceMeetingID: ID, audio: [{ name: 'track-1.caf' }] };
  assert.equal((await ctx.invoke('export-meeting-package', 'synthetic')).success, true);
  const pkg = await readPackage(ctx.destination);
  try { assert.equal(pkg.audio.length, 0); } finally { await pkg.cleanup(); }
  await fs.rm(ctx.destination);
  ctx.includeAudio(true);
  assert.equal((await ctx.invoke('export-meeting-package', 'synthetic')).error_code, 'unsafe_storage');
  await assert.rejects(fs.stat(ctx.destination), { code: 'ENOENT' });
});

test('a recording mutated during copy reports source_changed', async t => {
  const { copyRegularFile } = require('./meeting-transfer-ipc');
  const ctx = await setup(t);
  const source = path.join(ctx.root, 'copy.wav');
  await fs.writeFile(source, Buffer.alloc(100000));
  const originalOpen = fs.open;
  fs.open = async (...args) => {
    const handle = await originalOpen(...args);
    if (args[0] === source) {
      const read = handle.read.bind(handle);
      let changed = false;
      handle.read = async (...readArgs) => {
        const result = await read(...readArgs);
        if (!changed) { changed = true; await fs.appendFile(source, 'mutation'); }
        return result;
      };
    }
    return handle;
  };
  try { await assert.rejects(copyRegularFile(source, path.join(ctx.root, 'copy.caf')), { code: 'source_changed' }); }
  finally { fs.open = originalOpen; }
});


test('unavailable recording storage does not block a text-only export', async t => {
  const ctx = await setup(t, { findAudio: async () => { throw { code: 'unsafe_storage' }; } });
  assert.equal((await ctx.invoke('export-meeting-package', 'synthetic')).success, true);
  const pkg = await readPackage(ctx.destination);
  try { assert.equal(pkg.audio.length, 0); } finally { await pkg.cleanup(); }
});

test('audio storage is revalidated after the save dialog', async t => {
  let replaced = false;
  const ctx = await setup(t, {
    findAudio: async () => { if (replaced) throw { code: 'unsafe_storage' }; return '/synthetic/recording.wav'; },
    onSave: () => { replaced = true; },
  });
  ctx.includeAudio(true);
  assert.equal((await ctx.invoke('export-meeting-package', 'synthetic')).error_code, 'unsafe_storage');
  await assert.rejects(fs.stat(ctx.destination), { code: 'ENOENT' });
});

test('autosave during the dialog reports a changed source instead of busy', async t => {
  let version = 'before';
  const ctx = await setup(t, { fingerprint: () => version, onSave: () => { version = 'after'; } });
  assert.equal((await ctx.invoke('export-meeting-package', 'synthetic')).error_code, 'source_changed');
});

for (const replacement of ['overwrite', 'rename']) {
  test(`a same-path recording ${replacement} during the dialog is rejected`, async t => {
    const { findAudioSource } = require('./meeting-transfer-audio');
    let summary, base, recording;
    const ctx = await setup(t, {
      findAudio: () => findAudioSource(summary, [base], ['wav']),
      onSave: async () => {
        if (replacement === 'overwrite') {
          const before = await fs.stat(recording);
          await fs.writeFile(recording, 'changed!!');
          // Deterministic even on filesystems with coarse timestamp precision.
          await fs.utimes(recording, before.atime, new Date(before.mtimeMs + 2000));
        }
        else {
          const next = recording + '.new';
          await fs.writeFile(next, 'changed!!');
          await fs.rename(next, recording);
        }
      },
    });
    base = await fs.realpath(ctx.root);
    summary = path.join(base, 'output', 'original_summary.json');
    await fs.mkdir(path.join(base, 'recordings'));
    recording = path.join(base, 'recordings', 'original.wav');
    await fs.writeFile(recording, 'original!');
    ctx.includeAudio(true);
    assert.equal((await ctx.invoke('export-meeting-package', 'synthetic')).error_code, 'source_changed');
    await assert.rejects(fs.stat(ctx.destination), { code: 'ENOENT' });
  });
}

test('copy rechecks the opened file against the pre-dialog identity', async t => {
  const { copyRegularFile } = require('./meeting-transfer-ipc');
  const ctx = await setup(t);
  const source = path.join(ctx.root, 'recording.wav');
  const target = path.join(ctx.root, 'copy.caf');
  await fs.writeFile(source, 'original!');
  const identity = await fs.stat(source, { bigint: true });
  await fs.writeFile(source + '.new', 'changed!!');
  await fs.rename(source + '.new', source);
  await assert.rejects(copyRegularFile(source, target, identity), { code: 'source_changed' });
  await assert.rejects(fs.stat(target), { code: 'ENOENT' });
});
test('command-line arguments become packages only for local .stenomeeting files', () => {
  const { packageFromArgument } = require('./meeting-transfer-ipc');
  // Fixed POSIX paths: the Linux rules are the same on every test host.
  const cwd = '/tmp/steno-argv';
  const absolute = '/tmp/steno-argv/My Meeting.stenomeeting';
  assert.equal(packageFromArgument(absolute, undefined, 'linux'), absolute);
  assert.equal(packageFromArgument('My Meeting.stenomeeting', cwd, 'linux'), absolute);
  // Desktop entries use %U, so GNOME and KDE hand over file:// URIs.
  assert.equal(packageFromArgument('file:///tmp/steno-argv/My%20Meeting.stenomeeting', undefined, 'linux'), absolute);
  assert.equal(packageFromArgument('FILE.STENOMEETING'.toLowerCase(), cwd, 'linux'), '/tmp/steno-argv/file.stenomeeting');
  for (const ignored of ['.', '--no-sandbox', '--open=x.stenomeeting', '-x.stenomeeting',
    'stenoai://record/start?name=a.stenomeeting', 'https://example.invalid/a.stenomeeting',
    'notes.txt', '', null, 42]) {
    assert.equal(packageFromArgument(ignored, cwd, 'linux'), null, String(ignored));
  }
  // A relative path needs a trustworthy working directory.
  assert.equal(packageFromArgument('a.stenomeeting', undefined, 'linux'), null);
  assert.equal(packageFromArgument('a.stenomeeting', 'relative/dir', 'linux'), null);
  assert.equal(packageFromArgument('a.stenomeeting', {}, 'linux'), null);
  // On Linux a colon is an ordinary filename character, not a URL scheme.
  assert.equal(packageFromArgument('notes:2026.stenomeeting', cwd, 'linux'), path.posix.join(cwd, 'notes:2026.stenomeeting'));
  // Windows rules apply on every host, so these run on Linux and macOS too.
  const win = 'C:\\Data\\Notes\\Desktop';
  assert.equal(packageFromArgument('C:\\Data\\Notes\\Desktop\\a.stenomeeting', undefined, 'win32'), 'C:\\Data\\Notes\\Desktop\\a.stenomeeting');
  assert.equal(packageFromArgument('C:/Data/Notes/a.stenomeeting', undefined, 'win32'), 'C:\\Data\\Notes\\a.stenomeeting');
  assert.equal(packageFromArgument('a.stenomeeting', win, 'win32'), 'C:\\Data\\Notes\\Desktop\\a.stenomeeting');
  assert.equal(packageFromArgument('..\\b.stenomeeting', win, 'win32'), 'C:\\Data\\Notes\\b.stenomeeting');
  assert.equal(packageFromArgument('file:///C:/Data/Notes/My%20Meeting.stenomeeting', undefined, 'win32'), 'C:\\Data\\Notes\\My Meeting.stenomeeting');
  for (const ignored of [
    // Network and device paths would make Steno contact another host or device.
    '//server/share/a.stenomeeting', '\\\\server\\share\\a.stenomeeting', 'file://server/share/a.stenomeeting',
    '\\\\?\\C:\\a.stenomeeting', '\\\\.\\pipe\\a.stenomeeting',
    // Root- and drive-relative paths depend on per-drive state.
    '\\Data\\a.stenomeeting', '/Data/a.stenomeeting', 'C:a.stenomeeting',
    // Device names with trailing spaces, and alternate data streams.
    'C:\\x\\NUL .stenomeeting', 'C:\\x\\notes.txt:a.stenomeeting', '1:audio.stenomeeting',
    'stenoai:record.stenomeeting', 'notes:2026.stenomeeting',
    // Reserved device names.
    'NUL.stenomeeting', 'con.stenomeeting', 'C:\\x\\com1.stenomeeting',
  ]) assert.equal(packageFromArgument(ignored, win, 'win32'), null, ignored);
  assert.equal(packageFromArgument('COM0.stenomeeting', win, 'win32'), path.win32.resolve(win, 'COM0.stenomeeting'));
  assert.equal(packageFromArgument('stenoai:x.stenomeeting', cwd, 'linux'), null);
  // The launching directory itself must be fully qualified and local.
  for (const directory of ['\\\\server\\share', '\\Data', 'C:', 'relative']) {
    assert.equal(packageFromArgument('a.stenomeeting', directory, 'win32'), null, directory);
  }
});
test('an export whose own audio cannot be converted does not tell the user to ask a sender', async t => {
  const ctx = await setup(t, { platform: 'linux', prepareAudio: async () => { throw { code: 'unsupported_audio' }; } });
  ctx.source({ sourcePath: '/recordings/original.webm', identity: { dev: 1n, ino: 2n, size: 3n, mtimeNs: 4n, ctimeNs: 5n } });
  ctx.includeAudio(true);
  ctx.response(0);
  const result = await ctx.invoke('export-meeting-package', 'synthetic');
  assert.equal(result.error_code, 'unsupported_audio');
  assert.match(result.error, /without audio/);
  assert.doesNotMatch(result.error, /sender/);
});

test('an import holds the storage location while it writes, and says so when a change hangs', async t => {
  const notes = () => require('node:fs').readdirSync(path.join(ctx.root, 'output'), { recursive: true })
    .filter((name) => String(name).endsWith('_summary.json')).length;
  const seen = [];
  const ctx = await setup(t, { enterStorage: async () => () => seen.push(notes()) });
  assert.equal((await ctx.invoke('import-meeting-package', ctx.file)).success, true);
  assert.deepEqual(seen, [1], 'let go once, with the note in place');
  const hanging = await setup(t, { enterStorage: async () => null });
  assert.equal((await hanging.invoke('import-meeting-package', hanging.file)).error_code, 'storage_changing');
  await assert.rejects(fs.readdir(path.join(hanging.root, 'output')));
});

test('nothing is imported while the storage location is not reachable', async t => {
  const ctx = await setup(t, { extra: { isStorageReachable: () => false } });
  assert.equal((await ctx.invoke('import-meeting-package', ctx.file)).error_code, 'storage_unreachable');
  await assert.rejects(fs.readdir(path.join(ctx.root, 'output')), { code: 'ENOENT' });
  assert.equal(ctx.service.isWriting(), false);
});

test('a quit can wait for a running import, but not forever', async t => {
  for (const quitWaitMs of [20000, 1]) {
    let waited;
    const ctx = await setup(t, { extra: { quitWaitMs }, isDeletePending: () => {
      // Asked while the library is being written.
      waited ??= ctx.service.whenWritten();
      assert.equal(ctx.service.isWriting(), true);
      return false;
    } });
    assert.equal(ctx.service.whenWritten(), null);
    const importing = ctx.invoke('import-meeting-package', ctx.file);
    await until(() => waited);
    await waited;
    assert.equal(ctx.service.whenWritten(), null, 'then the quit goes on');
    assert.equal((await importing).success, true);
    assert.equal(ctx.service.isWriting(), false);
  }
});

test('a quit waits for a running export too', async t => {
  let waited;
  const ctx = await setup(t, { prepareAudio: async () => {
    waited = ctx.service.whenWritten();
    return { audio: [], cleanup: async () => {} };
  } });
  ctx.source({ sourcePath: '/recordings/original.webm', identity: { dev: 1n, ino: 2n, size: 3n, mtimeNs: 4n, ctimeNs: 5n } });
  ctx.includeAudio(true);
  const exporting = ctx.invoke('export-meeting-package', 'original_summary.json');
  await until(() => waited);
  await waited;
  assert.equal((await exporting).success, true);
  assert.ok((await fs.stat(ctx.destination)).size > 0);
  assert.equal(ctx.service.isWriting(), false);
});

test('a window closed meanwhile comes back for a question and for a failure, not for a success', async t => {
  const ctx = await setup(t, { isDeletePending: () => { ctx.hide(); return false; } }); // while it writes
  ctx.hide();
  assert.equal((await ctx.invoke('import-meeting-package', ctx.file)).success, true);
  assert.equal(ctx.boxes[0].visible, true);
  assert.equal(ctx.visible(), false);
  ctx.hide();
  assert.equal((await ctx.invoke('import-meeting-package', '/missing.stenomeeting')).success, false);
  assert.equal(ctx.visible(), true);
  const failing = await setup(t, { onSave: async () => { failing.hide(); await fs.writeFile(failing.destination, ''); } });
  assert.equal((await failing.invoke('export-meeting-package', 'original_summary.json')).success, false);
  assert.equal(failing.visible(), true);
});

test('nothing is imported any more once the app is on its way out', async t => {
  const ctx = await setup(t, { extra: { isQuitting: () => true } });
  assert.equal((await ctx.invoke('import-meeting-package', ctx.file)).error_code, 'busy');
  await assert.rejects(fs.readdir(path.join(ctx.root, 'output')), { code: 'ENOENT' });
});
