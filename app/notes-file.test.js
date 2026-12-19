const { test } = require('node:test');
const assert = require('node:assert');
const path = require('path');

const { safeSessionStem, userNotesFilePath } = require('./notes-file');

test('safeSessionStem replaces every disallowed char with underscore', () => {
  // Must mirror Python: re.sub(r'[^a-zA-Z0-9_-]', '_', name)
  assert.strictEqual(safeSessionStem('Weekly Sync'), 'Weekly_Sync');
  assert.strictEqual(safeSessionStem('Q3 review: budget/plan'), 'Q3_review__budget_plan');
  // BMP non-ASCII (é, ☕ = U+2615) are each a single code unit → one underscore.
  assert.strictEqual(safeSessionStem('café ☕ chat'), 'caf____chat');
});

test('safeSessionStem collapses an astral char (emoji) to a SINGLE underscore', () => {
  // 😀 is one code point but two UTF-16 units; the `u` flag matches Python's one '_'.
  assert.strictEqual(safeSessionStem('a😀b'), 'a_b');
  assert.strictEqual(safeSessionStem('Standup 🚀'), 'Standup__');
});

test('safeSessionStem preserves the already-safe alphabet (letters, digits, _ and -)', () => {
  assert.strictEqual(safeSessionStem('Note-1_v2'), 'Note-1_v2');
});

test('safeSessionStem coerces null/undefined to an empty stem', () => {
  assert.strictEqual(safeSessionStem(null), '');
  assert.strictEqual(safeSessionStem(undefined), '');
});

test('userNotesFilePath joins the output dir with the <stem>_notes.txt sidecar', () => {
  assert.strictEqual(
    userNotesFilePath('/data/output', 'Note'),
    path.join('/data/output', 'Note_notes.txt'),
  );
  assert.strictEqual(
    userNotesFilePath('/data/output', 'Weekly Sync'),
    path.join('/data/output', 'Weekly_Sync_notes.txt'),
  );
});

test('regression: writer and reader resolve to the SAME path for the same dir + name', () => {
  // The bug: two sites computed the path independently and drifted. One helper => can't.
  const outputDir = '/Users/x/Library/Application Support/stenoai/output';
  const sessionName = 'Note';
  const writerPath = userNotesFilePath(outputDir, sessionName); // save-meeting-notes
  const readerPath = userNotesFilePath(outputDir, sessionName); // stop-recording
  assert.strictEqual(writerPath, readerPath);
  assert.strictEqual(readerPath, path.join(outputDir, 'Note_notes.txt'));
});

test('userNotesFilePath does NOT resolve into the app bundle', () => {
  // Guards against regressing to the read-only bundle dir (_internal/output).
  const p = userNotesFilePath('/data/output', 'Note');
  assert.ok(!p.includes('_internal'), `notes path leaked into the bundle: ${p}`);
});

const fs = require('fs');
const os = require('os');
const { takeDraftNotesSnapshot } = require('./notes-file');

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'notes-file-test-'));
}

test('takeDraftNotesSnapshot moves the draft into a snapshot and removes the draft', (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const draft = path.join(dir, 'Note_notes.txt');
  fs.writeFileSync(draft, 'typed during the meeting');
  const snapshot = takeDraftNotesSnapshot(draft, path.join(dir, 'tmp-notes'));
  assert.ok(snapshot);
  assert.strictEqual(fs.readFileSync(snapshot, 'utf-8'), 'typed during the meeting');
  assert.strictEqual(fs.existsSync(draft), false);
});

test('takeDraftNotesSnapshot keeps the draft when the snapshot cannot be written', (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const draft = path.join(dir, 'Note_notes.txt');
  fs.writeFileSync(draft, 'do not lose me');
  // A regular file where the snapshot directory should be: mkdir fails.
  const blocked = path.join(dir, 'tmp-notes');
  fs.writeFileSync(blocked, '');
  const logs = [];
  const snapshot = takeDraftNotesSnapshot(draft, blocked, (m) => logs.push(m));
  assert.strictEqual(snapshot, null);
  assert.strictEqual(fs.readFileSync(draft, 'utf-8'), 'do not lose me');
  assert.match(logs.join('\n'), /keeping the draft/);
});

test('takeDraftNotesSnapshot drops an empty draft and returns no snapshot', (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const draft = path.join(dir, 'Note_notes.txt');
  fs.writeFileSync(draft, '  \n');
  assert.strictEqual(takeDraftNotesSnapshot(draft, path.join(dir, 'tmp-notes')), null);
  assert.strictEqual(fs.existsSync(draft), false);
  assert.strictEqual(fs.existsSync(path.join(dir, 'tmp-notes')), false);
});

test('takeDraftNotesSnapshot returns null without a draft and logs nothing', (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const logs = [];
  assert.strictEqual(takeDraftNotesSnapshot(path.join(dir, 'missing.txt'), dir, (m) => logs.push(m)), null);
  assert.deepStrictEqual(logs, []);
});

test('takeDraftNotesSnapshot removes a partial snapshot when the write fails', (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const draft = path.join(dir, 'Note_notes.txt');
  fs.writeFileSync(draft, 'keep me');
  const snapDir = path.join(dir, 'tmp-notes');
  const realWrite = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (file, ...rest) => {
    if (String(file).startsWith(snapDir)) {
      realWrite(file, 'partial');
      const err = new Error('ENOSPC: no space left on device');
      err.code = 'ENOSPC';
      throw err;
    }
    return realWrite(file, ...rest);
  });
  const snapshot = takeDraftNotesSnapshot(draft, snapDir);
  // The partial copy is gone and the draft itself became the job's snapshot,
  // so a later same-named recording's stale-draft cleanup cannot delete it.
  assert.ok(snapshot);
  assert.deepStrictEqual(fs.readdirSync(snapDir), [path.basename(snapshot)]);
  assert.strictEqual(fs.readFileSync(snapshot, 'utf-8'), 'keep me');
  assert.strictEqual(fs.existsSync(draft), false);
});

test('takeDraftNotesSnapshot keeps the draft in place when it can neither be copied nor moved', (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const draft = path.join(dir, 'Note_notes.txt');
  fs.writeFileSync(draft, 'keep me');
  const snapDir = path.join(dir, 'tmp-notes');
  const realWrite = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (file, ...rest) => {
    if (String(file).startsWith(snapDir)) {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    }
    return realWrite(file, ...rest);
  });
  t.mock.method(fs, 'renameSync', () => {
    throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' });
  });
  const logs = [];
  assert.strictEqual(takeDraftNotesSnapshot(draft, snapDir, (m) => logs.push(m)), null);
  assert.deepStrictEqual(fs.readdirSync(snapDir), []);
  assert.strictEqual(fs.readFileSync(draft, 'utf-8'), 'keep me');
  assert.match(logs.join('\n'), /stays in place/);
});

test('takeDraftNotesSnapshot keeps the snapshot when the draft cannot be removed', (t) => {
  const dir = tempDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const draft = path.join(dir, 'Note_notes.txt');
  fs.writeFileSync(draft, 'typed');
  const realUnlink = fs.unlinkSync;
  t.mock.method(fs, 'unlinkSync', (file) => {
    if (file === draft) throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
    return realUnlink(file);
  });
  const logs = [];
  const snapshot = takeDraftNotesSnapshot(draft, path.join(dir, 'tmp-notes'), (m) => logs.push(m));
  assert.ok(snapshot);
  assert.strictEqual(fs.readFileSync(snapshot, 'utf-8'), 'typed');
  assert.match(logs.join('\n'), /failed to remove draft notes after snapshotting/);
});
