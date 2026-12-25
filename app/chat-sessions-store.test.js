const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createChatSessionsStore } = require('./chat-sessions-store');

function setup(t, fsImpl) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-sessions-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const v2Path = path.join(dir, 'chat_sessions_v2.json');
  const legacyPath = path.join(dir, 'chat_sessions.json');
  const store = createChatSessionsStore({ v2Path, legacyPath, fsImpl, now: () => 42, log: () => {} });
  return { dir, v2Path, legacyPath, store };
}

const HISTORY = { sessions: [{ id: 's1', name: 'Kept', messages: [], createdAt: 1, updatedAt: 1 }] };

function failingRead(target, code) {
  return {
    ...fs,
    readFileSync(p, ...rest) {
      if (p === target.path && target.fail) {
        throw Object.assign(new Error(`${code}: cannot read`), { code });
      }
      return fs.readFileSync(p, ...rest);
    },
  };
}

test('loads and saves a history', (t) => {
  const { store, v2Path } = setup(t);
  assert.deepEqual(store.load(), { success: true, data: null });
  assert.deepEqual(store.save(HISTORY), { success: true });
  assert.deepEqual(JSON.parse(fs.readFileSync(v2Path, 'utf-8')), HISTORY);
  assert.deepEqual(store.load(), { success: true, data: HISTORY });
});

test('a history that cannot be read stays in place and is not replaced', (t) => {
  const target = { fail: true };
  const { store, v2Path, dir } = setup(t, failingRead(target, 'EACCES'));
  target.path = v2Path;
  fs.writeFileSync(v2Path, JSON.stringify(HISTORY));

  const loaded = store.load();
  assert.equal(loaded.success, false);
  assert.match(loaded.error, /could not be read/);
  assert.deepEqual(fs.readdirSync(dir), ['chat_sessions_v2.json']);

  assert.equal(store.save({ sessions: [] }).success, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(v2Path, 'utf-8')), HISTORY);

  // Readable again: the load succeeds and saving works from there.
  target.fail = false;
  assert.deepEqual(store.load(), { success: true, data: HISTORY });
  assert.deepEqual(store.save({ sessions: [] }), { success: true });
});

test('nothing is saved before a load, also over an intact history', (t) => {
  const { store, v2Path } = setup(t);
  fs.writeFileSync(v2Path, JSON.stringify(HISTORY));
  assert.equal(store.save({ sessions: [] }).success, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(v2Path, 'utf-8')), HISTORY);

  assert.deepEqual(store.load(), { success: true, data: HISTORY });
  assert.deepEqual(store.save({ sessions: [] }), { success: true });
});

test('a legacy history that cannot be read is not taken for an empty one', (t) => {
  const target = { fail: true };
  const { store, v2Path, legacyPath } = setup(t, failingRead(target, 'EBUSY'));
  target.path = legacyPath;
  fs.writeFileSync(legacyPath, '[["Meeting", []]]');

  assert.equal(store.load().success, false);
  assert.equal(store.save(HISTORY).success, false);
  assert.equal(fs.existsSync(v2Path), false);

  target.fail = false;
  assert.deepEqual(store.load(), { success: true, data: [['Meeting', []]], migratedFromLegacy: true });
  assert.deepEqual(store.save(HISTORY), { success: true });
});

test('a load that fails after an earlier one refuses saves again', (t) => {
  for (const file of ['v2Path', 'legacyPath']) {
    const target = { fail: false };
    const paths = setup(t, failingRead(target, 'EACCES'));
    target.path = paths[file];
    const text = file === 'v2Path' ? JSON.stringify(HISTORY) : '[["Meeting", []]]';
    fs.writeFileSync(target.path, text);
    assert.equal(paths.store.load().success, true);

    target.fail = true;
    assert.equal(paths.store.load().success, false, file);
    assert.equal(paths.store.save({ sessions: [] }).success, false, file);
    assert.equal(fs.readFileSync(target.path, 'utf-8'), text);
    assert.equal(fs.existsSync(paths.v2Path), file === 'v2Path');
  }
});

test('a legacy history that is not valid JSON does not block new chats', (t) => {
  const { store, legacyPath } = setup(t);
  fs.writeFileSync(legacyPath, 'not json');
  assert.deepEqual(store.load(), { success: true, data: null });
  assert.deepEqual(store.save(HISTORY), { success: true });
  assert.equal(fs.readFileSync(legacyPath, 'utf-8'), 'not json');
});

test('a history that is not valid JSON is set aside, then the legacy file is used', (t) => {
  const { store, v2Path, legacyPath, dir } = setup(t);
  fs.writeFileSync(v2Path, '{"sessions": [');
  fs.writeFileSync(legacyPath, '[["Meeting", []]]');

  assert.deepEqual(store.load(), { success: true, data: [['Meeting', []]], migratedFromLegacy: true });
  assert.deepEqual(fs.readdirSync(dir).sort(), ['chat_sessions.json', 'chat_sessions_v2.json.corrupt-42']);
  assert.equal(fs.readFileSync(`${v2Path}.corrupt-42`, 'utf-8'), '{"sessions": [');
  assert.deepEqual(store.save(HISTORY), { success: true });
});

test('a damaged history that cannot be set aside is not replaced', (t) => {
  const fsImpl = { ...fs, renameSync() { throw new Error('EPERM: locked'); } };
  const { store, v2Path } = setup(t, fsImpl);
  fs.writeFileSync(v2Path, 'not json');

  assert.equal(store.load().success, false);
  assert.equal(store.save(HISTORY).success, false);
  assert.equal(fs.readFileSync(v2Path, 'utf-8'), 'not json');
});
