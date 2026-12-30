'use strict';
// A chosen storage folder that is not there (a drive or share not connected,
// or the empty mount point it leaves) is reported instead of being created:
// recordings written there would land on another disk and vanish from Steno
// once the drive is back. Runs main.js's own unreachableStorageLocation,
// resolveRecordingsDir and get-storage-status, extracted from the source.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const decl = (name) => file.statements.find((s) =>
  (ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s)) && s.name?.text === name);
function find(node, match) {
  if (match(node)) return node;
  return ts.forEachChild(node, (child) => find(child, match));
}

function load(custom, userData, { fsImpl = fs, timeoutMs = 5000 } = {}) {
  const handlers = {};
  const sandbox = {
    fs: fsImpl, path, setTimeout, clearTimeout, Promise,
    process: { env: {} },
    getUserDataDir: () => userData,
    getOutputDir: () => path.join(custom || userData, 'output'),
    userNotesFilePath: (dir, name) => path.join(dir, `${name}_notes.txt`),
    runPythonScript: async () => JSON.stringify({ storage_path: custom }),
    console: { error() {} },
    ipcMain: { handle: (name, fn) => { handlers[name] = fn; } },
  };
  const status = find(file, (n) => ts.isCallExpression(n) && n.expression.getText(file) === 'ipcMain.handle'
    && n.arguments[0]?.text === 'get-storage-status');
  const handlerOf = (name) => find(file, (n) => ts.isCallExpression(n) && n.expression.getText(file) === 'ipcMain.handle'
    && n.arguments[0]?.text === name);
  const recordingsDir = handlerOf('get-recordings-dir');
  const saveNotes = handlerOf('save-meeting-notes');
  assert.ok(decl('unreachableStorageLocation') && decl('resolveRecordingsDir') && status && recordingsDir && saveNotes);
  vm.runInNewContext([
    `let _cachedCustomStoragePath = ${JSON.stringify(custom)};`,
    `const STORAGE_PROBE_TIMEOUT_MS = ${timeoutMs};`,
    'let storageProbe = null;',
    decl('probeStorageLocation').getText(file),
    decl('unreachableStorageLocation').getText(file),
    decl('StorageUnreachableError').getText(file),
    decl('resolveRecordingsDir').getText(file),
    `${status.getText(file)};`,
    `${recordingsDir.getText(file)};`,
    `${saveNotes.getText(file)};`,
    'this.resolveRecordingsDir = resolveRecordingsDir;',
  ].join('\n'), sandbox);
  return { sandbox, handlers };
}

function tmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'storage-unreachable-'));
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function assertUnreachable(result) {
  assert.equal(result.success, false);
  assert.equal(result.unreachable, true);
}

test('a missing storage folder is not created and the recording has nowhere to go', async () => {
  const t = tmp();
  try {
    const gone = path.join(t.dir, 'drive', 'Steno');
    const { sandbox, handlers } = load(gone, path.join(t.dir, 'userdata'));
    assert.throws(() => sandbox.resolveRecordingsDir(), (e) => e.code === 'STORAGE_UNREACHABLE' && e.path === gone);
    assert.equal(fs.existsSync(gone), false);
    assert.deepEqual({ ...(await handlers['get-storage-status']()) }, { success: true, reachable: false, path: gone });
    assertUnreachable(await handlers['get-recordings-dir']());
    assertUnreachable(await handlers['save-meeting-notes']({}, 'Weekly', 'typed'));
    assert.equal(fs.existsSync(gone), false);
  } finally { t.cleanup(); }
});

test('an empty mount point (none of the folders choosing it created) counts as missing', async () => {
  const t = tmp();
  try {
    const mount = path.join(t.dir, 'nas');
    fs.mkdirSync(mount);
    const { sandbox, handlers } = load(mount, path.join(t.dir, 'userdata'));
    assert.throws(() => sandbox.resolveRecordingsDir(), /Storage location not reachable/);
    assert.deepEqual(fs.readdirSync(mount), []);
    assert.equal((await handlers['get-storage-status']()).reachable, false);
    assertUnreachable(await handlers['get-recordings-dir']());
    assertUnreachable(await handlers['save-meeting-notes']({}, 'Weekly', 'typed'));
    assert.deepEqual(fs.readdirSync(mount), []);
  } finally { t.cleanup(); }
});

test('a chosen folder that is there is used as before', async () => {
  const t = tmp();
  try {
    const chosen = path.join(t.dir, 'Steno');
    fs.mkdirSync(path.join(chosen, 'output'), { recursive: true });
    const { sandbox, handlers } = load(chosen, path.join(t.dir, 'userdata'));
    assert.equal(sandbox.resolveRecordingsDir(), path.join(chosen, 'recordings'));
    assert.equal(fs.existsSync(path.join(chosen, 'recordings')), true);
    assert.deepEqual({ ...(await handlers['get-storage-status']()) }, { success: true, reachable: true, path: chosen });
    assert.equal((await handlers['save-meeting-notes']({}, 'Weekly', 'typed')).success, true);
    assert.equal(fs.readFileSync(path.join(chosen, 'output', 'Weekly_notes.txt'), 'utf8'), 'typed');
  } finally { t.cleanup(); }
});

test('the default location is always reachable', async () => {
  const t = tmp();
  try {
    const userData = path.join(t.dir, 'userdata');
    const { sandbox, handlers } = load(null, userData);
    assert.equal(sandbox.resolveRecordingsDir(), path.join(userData, 'recordings'));
    assert.equal((await handlers['get-storage-status']()).reachable, true);
  } finally { t.cleanup(); }
});

test('a share that does not answer counts as not reachable, and is asked once at a time', async () => {
  const t = tmp();
  try {
    const share = path.join(t.dir, 'share');
    let stats = 0;
    const hung = { ...fs, promises: { ...fs.promises, stat: () => { stats += 1; return new Promise(() => {}); } } };
    const { handlers } = load(share, path.join(t.dir, 'userdata'), { fsImpl: hung, timeoutMs: 20 });
    const [a, b] = await Promise.all([handlers['get-storage-status'](), handlers['get-storage-status']()]);
    assert.equal(a.reachable, false);
    assert.equal(b.reachable, false);
    // Only the folder itself was asked, and a later focus waits on that call.
    await handlers['get-storage-status']();
    assert.equal(stats, 1);
  } finally { t.cleanup(); }
});
