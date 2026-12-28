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

function load(custom, userData) {
  const handlers = {};
  const sandbox = {
    fs, path,
    process: { env: {} },
    getUserDataDir: () => userData,
    ipcMain: { handle: (name, fn) => { handlers[name] = fn; } },
  };
  const status = find(file, (n) => ts.isCallExpression(n) && n.expression.getText(file) === 'ipcMain.handle'
    && n.arguments[0]?.text === 'get-storage-status');
  assert.ok(decl('unreachableStorageLocation') && decl('resolveRecordingsDir') && status);
  vm.runInNewContext([
    `let _cachedCustomStoragePath = ${JSON.stringify(custom)};`,
    decl('unreachableStorageLocation').getText(file),
    decl('StorageUnreachableError').getText(file),
    decl('resolveRecordingsDir').getText(file),
    `${status.getText(file)};`,
    'this.resolveRecordingsDir = resolveRecordingsDir;',
  ].join('\n'), sandbox);
  return { sandbox, handlers };
}

function tmp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'storage-unreachable-'));
  return { dir, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('a missing storage folder is not created and the recording has nowhere to go', async () => {
  const t = tmp();
  try {
    const gone = path.join(t.dir, 'drive', 'Steno');
    const { sandbox, handlers } = load(gone, path.join(t.dir, 'userdata'));
    assert.throws(() => sandbox.resolveRecordingsDir(), (e) => e.code === 'STORAGE_UNREACHABLE' && e.path === gone);
    assert.equal(fs.existsSync(gone), false);
    assert.deepEqual({ ...(await handlers['get-storage-status']()) }, { success: true, reachable: false, path: gone });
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
