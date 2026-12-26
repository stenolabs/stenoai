'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { registerFoldersIpc, STORAGE_IN_USE_ERROR } = require('./folders-ipc');

// Minimal fakes: capture handlers by channel, record backend calls, and let
// each test drive one handler and assert its argv/seam usage. No electron.
function harness(overrides = {}) {
  const handlers = {};
  const calls = { py: [], setCache: [], dialog: [], validate: [] };
  const deps = {
    ipcMain: { handle: (ch, fn) => { handlers[ch] = fn; } },
    runPythonScript: async (script, args, silent, _env, _label, timeoutMs) => {
      calls.py.push({ script, args, silent });
      calls.timeoutMs = timeoutMs;
      if (overrides.pyThrows) throw new Error(overrides.pyThrows);
      // Record that the setter had NOT yet fired at backend-return time, so the
      // set-storage-path test can pin "setter runs after the backend call".
      calls.setCacheAtPyReturn = calls.setCache.length;
      return overrides.pyResult ?? '{"success": true}';
    },
    dialog: {
      showOpenDialog: async (win, opts) => {
        calls.dialog.push({ win, opts });
        return overrides.dialogResult ?? { canceled: false, filePaths: ['/picked/dir'] };
      },
    },
    getMainWindow: () => overrides.mainWindow ?? { id: 'win' },
    getUserDataDir: () => overrides.userDataDir ?? '/default/data',
    validateMeetingFilePath: async (p) => {
      calls.validate.push(p);
      return overrides.validate ?? { realPath: `/real/${p}` };
    },
    setCachedCustomStoragePath: (v) => { calls.setCache.push(v); },
    ...(overrides.storageInUse ? { storageInUse: overrides.storageInUse } : {}),
    ...(overrides.changeStorage ? { changeStorage: overrides.changeStorage } : {}),
    ...('stored' in overrides ? {
      readStoredStoragePath: () => (calls.py.length ? overrides.stored : overrides.before),
    } : {}),
  };
  registerFoldersIpc(deps);
  return { handlers, calls };
}

const CHANNELS = [
  'get-storage-path', 'set-storage-path', 'select-storage-folder',
  'list-folders', 'create-folder', 'rename-folder', 'update-folder-icon',
  'delete-folder', 'reorder-folders', 'add-meeting-to-folder',
  'remove-meeting-from-folder',
];

test('registers exactly the 11 folder + storage handlers', () => {
  const { handlers } = harness();
  assert.deepStrictEqual(Object.keys(handlers).sort(), [...CHANNELS].sort());
});

test('list-folders calls the backend silently and spreads the parsed result', async () => {
  const { handlers, calls } = harness({ pyResult: '{"folders": [{"id": "a"}]}' });
  const res = await handlers['list-folders']();
  assert.deepStrictEqual(calls.py[0], { script: 'simple_recorder.py', args: ['list-folders'], silent: true });
  assert.deepStrictEqual(res, { success: true, folders: [{ id: 'a' }] });
});

test('create-folder appends --color only when a color is given', async () => {
  const withColor = harness();
  await withColor.handlers['create-folder']({}, 'Work', '#fff');
  assert.deepStrictEqual(withColor.calls.py[0].args, ['create-folder', 'Work', '--color', '#fff']);

  const noColor = harness();
  await noColor.handlers['create-folder']({}, 'Work', undefined);
  assert.deepStrictEqual(noColor.calls.py[0].args, ['create-folder', 'Work']);
});

test('rename / update-icon / delete pass their ids through verbatim', async () => {
  const h = harness();
  await h.handlers['rename-folder']({}, 'id1', 'New');
  await h.handlers['update-folder-icon']({}, 'id1', '📁');
  await h.handlers['delete-folder']({}, 'id1');
  assert.deepStrictEqual(h.calls.py[0].args, ['rename-folder', 'id1', 'New']);
  assert.deepStrictEqual(h.calls.py[1].args, ['update-folder-icon', 'id1', '📁']);
  assert.deepStrictEqual(h.calls.py[2].args, ['delete-folder', 'id1']);
  // Mutations stream to the debug panel — they must NOT pass silent:true.
  assert.ok(h.calls.py.every((c) => !c.silent));
});

test('reorder-folders spreads the id list into the argv', async () => {
  const h = harness();
  await h.handlers['reorder-folders']({}, ['a', 'b', 'c']);
  assert.deepStrictEqual(h.calls.py[0].args, ['reorder-folders', 'a', 'b', 'c']);
});

test('add-meeting-to-folder validates the path and forwards the canonical realPath', async () => {
  const h = harness({ validate: { realPath: '/real/output/m.json' } });
  const res = await h.handlers['add-meeting-to-folder']({}, 'output/m.json', 'fid');
  assert.deepStrictEqual(h.calls.validate, ['output/m.json']);
  assert.deepStrictEqual(h.calls.py[0].args, ['add-meeting-to-folder', '/real/output/m.json', 'fid']);
  assert.strictEqual(res.success, true);
});

test('add-meeting-to-folder rejects a failed path validation without calling the backend', async () => {
  const h = harness({ validate: { error: 'outside allowed dirs' } });
  const res = await h.handlers['add-meeting-to-folder']({}, '../evil', 'fid');
  assert.deepStrictEqual(res, { success: false, error: 'outside allowed dirs' });
  assert.strictEqual(h.calls.py.length, 0);
});

test('remove-meeting-from-folder mirrors the validate-then-forward contract', async () => {
  const ok = harness({ validate: { realPath: '/real/output/m.json' } });
  await ok.handlers['remove-meeting-from-folder']({}, 'output/m.json', 'fid');
  assert.deepStrictEqual(ok.calls.py[0].args, ['remove-meeting-from-folder', '/real/output/m.json', 'fid']);

  const bad = harness({ validate: { error: 'nope' } });
  const res = await bad.handlers['remove-meeting-from-folder']({}, 'x', 'fid');
  assert.deepStrictEqual(res, { success: false, error: 'nope' });
  assert.strictEqual(bad.calls.py.length, 0);
});

test('get-storage-path augments the custom path with the injected default', async () => {
  const custom = harness({ pyResult: '{"storage_path": "/my/vault"}', userDataDir: '/default/data' });
  const res = await custom.handlers['get-storage-path']();
  assert.deepStrictEqual(custom.calls.py[0], { script: 'simple_recorder.py', args: ['get-storage-path'], silent: true });
  assert.deepStrictEqual(res, {
    success: true, storage_path: '/my/vault', custom_path: '/my/vault', default_path: '/default/data',
  });

  const none = harness({ pyResult: '{"storage_path": ""}', userDataDir: '/default/data' });
  const res2 = await none.handlers['get-storage-path']();
  assert.deepStrictEqual(res2, {
    success: true, storage_path: '/default/data', custom_path: null, default_path: '/default/data',
  });
});

test('set-storage-path updates the injected cache setter (set-path -> reader regression)', async () => {
  const h = harness({ pyResult: '{"success": true, "storage_path": "/vault"}' });
  await h.handlers['set-storage-path']({}, '/vault');
  assert.deepStrictEqual(h.calls.py[0].args, ['set-storage-path', '/vault']);
  assert.deepStrictEqual(h.calls.setCache, ['/vault']);
  // The setter fires AFTER the backend call (0 setter calls at backend return).
  assert.strictEqual(h.calls.setCacheAtPyReturn, 0);

  // Clearing to default: empty path -> null cache, and the setter still fires.
  const cleared = harness({ pyResult: '{"success": true}' });
  await cleared.handlers['set-storage-path']({}, '');
  assert.deepStrictEqual(cleared.calls.py[0].args, ['set-storage-path']); // no path arg appended
  assert.deepStrictEqual(cleared.calls.setCache, [null]);
});

test('set-storage-path does NOT touch the cache when the backend fails', async () => {
  const h = harness({ pyThrows: 'disk full' });
  const res = await h.handlers['set-storage-path']({}, '/vault');
  assert.deepStrictEqual(res, { success: false, error: 'disk full' });
  assert.deepStrictEqual(h.calls.setCache, []); // cache untouched on failure

  // A folder the backend cannot use: it says so and exits normally.
  const refused = harness({ pyResult: '{"success": false, "error": "Failed to set storage path"}' });
  assert.deepStrictEqual(await refused.handlers['set-storage-path']({}, '/read-only'), {
    success: false, error: 'Failed to set storage path',
  });
  assert.deepStrictEqual(refused.calls.setCache, []);
});

test('set-storage-path is refused before any backend call while the storage is in use', async () => {
  let inUse = true;
  const h = harness({ storageInUse: () => inUse });
  for (const target of ['/vault', '']) { // a new folder, and the reset
    const res = await h.handlers['set-storage-path']({}, target);
    assert.deepStrictEqual(res, { success: false, error: STORAGE_IN_USE_ERROR, in_use: true });
  }
  assert.deepStrictEqual(h.calls.py, []);
  assert.deepStrictEqual(h.calls.setCache, []);

  // Asked anew each time.
  inUse = false;
  assert.strictEqual((await h.handlers['set-storage-path']({}, '/vault')).success, true);
  assert.deepStrictEqual(h.calls.setCache, ['/vault']);
});

test('set-storage-path follows a backend that failed after it saved the new location', async () => {
  const saved = harness({ pyThrows: 'did not answer', before: '', stored: '/vault' });
  assert.deepStrictEqual(await saved.handlers['set-storage-path']({}, '/vault'), {
    success: true, storage_path: '/vault',
  });
  assert.deepStrictEqual(saved.calls.setCache, ['/vault']);
  // A hanging backend must not hold the gate for ever.
  assert.strictEqual(saved.calls.timeoutMs, 30_000);

  const reset = harness({ pyThrows: 'did not answer', before: '/old', stored: '' });
  assert.strictEqual((await reset.handlers['set-storage-path']({}, '')).success, true);
  assert.deepStrictEqual(reset.calls.setCache, [null]);

  // Not saved, not known, or chosen again although it cannot be reached.
  for (const [before, stored] of [['/old', '/old'], ['/old', undefined], ['/vault', '/vault']]) {
    const h = harness({ pyThrows: 'did not answer', before, stored });
    assert.deepStrictEqual(await h.handlers['set-storage-path']({}, '/vault'), {
      success: false, error: 'did not answer',
    });
    assert.deepStrictEqual(h.calls.setCache, []);
  }
});

test('set-storage-path asks for work in progress inside the change, not before it', async () => {
  let inside = false;
  const h = harness({
    changeStorage: async (run) => { inside = true; try { return await run(); } finally { inside = false; } },
    storageInUse: () => { assert.strictEqual(inside, true); return false; },
  });
  assert.strictEqual((await h.handlers['set-storage-path']({}, '/vault')).success, true);
  assert.strictEqual(inside, false);
});

test('select-storage-folder opens the dialog parented to the injected window', async () => {
  const picked = harness({ mainWindow: { id: 'main' }, dialogResult: { canceled: false, filePaths: ['/chosen'] } });
  const res = await picked.handlers['select-storage-folder']();
  assert.deepStrictEqual(picked.calls.dialog[0].win, { id: 'main' });
  // Pin the dialog options — a directory picker with create-folder affordance.
  assert.deepStrictEqual(picked.calls.dialog[0].opts.properties, ['openDirectory', 'createDirectory']);
  assert.strictEqual(picked.calls.dialog[0].opts.buttonLabel, 'Select Folder');
  assert.deepStrictEqual(res, { success: true, folderPath: '/chosen' });

  const canceled = harness({ dialogResult: { canceled: true, filePaths: [] } });
  const res2 = await canceled.handlers['select-storage-folder']();
  assert.deepStrictEqual(res2, { success: false, error: 'No folder selected' });
});

test('backend failures surface as { success:false, error } (not a throw)', async () => {
  const { handlers } = harness({ pyThrows: 'backend exploded' });
  const res = await handlers['list-folders']();
  assert.deepStrictEqual(res, { success: false, error: 'backend exploded' });
});
