const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { safeSessionStem, userNotesFilePath, setDraftAside, takeDraft } = require('./notes-file');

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

test('setDraftAside keeps a draft with text under another name and removes an empty one', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const draft = userNotesFilePath(dir, 'Weekly');
  fs.writeFileSync(draft, 'typed');
  assert.strictEqual(setDraftAside(draft, 7), path.join(dir, 'Weekly_notes-7.txt'));
  fs.writeFileSync(draft, ' \n');
  assert.strictEqual(setDraftAside(draft, 8), null);
  assert.deepStrictEqual(fs.readdirSync(dir), ['Weekly_notes-7.txt']);
  assert.strictEqual(fs.readFileSync(path.join(dir, 'Weekly_notes-7.txt'), 'utf-8'), 'typed');
  const long = userNotesFilePath(dir, 'n'.repeat(240));
  fs.writeFileSync(long, 'long');
  assert.strictEqual(fs.readFileSync(setDraftAside(long, 1766000000000), 'utf-8'), 'long');
  assert.strictEqual(fs.existsSync(long), false);
});

test('takeDraft gives the job the whole draft, also when the copy cannot be written', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const draft = userNotesFilePath(dir, 'Weekly');
  const copy = path.join(dir, 'job.txt');
  fs.writeFileSync(draft, 'typed');
  assert.strictEqual(takeDraft(draft, copy), copy);
  assert.strictEqual(fs.readFileSync(copy, 'utf-8'), 'typed');
  assert.strictEqual(fs.existsSync(draft), false);
  fs.unlinkSync(copy); // the job is done with it

  fs.writeFileSync(draft, 'typed again');
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (file, text, ...rest) => {
    write(file, text.slice(0, 3), ...rest);
    throw new Error('ENOSPC');
  });
  const rm = t.mock.method(fs, 'rmSync', () => { throw new Error('EPERM'); });
  const aside = takeDraft(draft, copy);
  rm.mock.restore();
  fs.rmSync(copy, { force: true }); // the part copy the failed rm left
  assert.match(path.basename(aside), /^Weekly_notes-\d+\.txt$/);
  assert.strictEqual(fs.readFileSync(aside, 'utf-8'), 'typed again');

  fs.renameSync(aside, draft);
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('EPERM'); });
  assert.strictEqual(takeDraft(draft, copy), copy);
  rename.mock.restore();
  assert.strictEqual(fs.readFileSync(draft, 'utf-8'), 'typed again');
  assert.deepStrictEqual(fs.readdirSync(dir), [path.basename(draft)]);

  const again = takeDraft(draft, copy);
  assert.strictEqual(fs.readFileSync(again, 'utf-8'), 'typed again');
  assert.deepStrictEqual(fs.readdirSync(dir), [path.basename(again)]);
});

test('takeDraft writes a private copy and never over a file already there', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const draft = userNotesFilePath(dir, 'Weekly');
  const copy = path.join(dir, 'job.txt');
  fs.writeFileSync(draft, 'typed');
  assert.strictEqual(takeDraft(draft, copy), copy);
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(copy).mode & 0o777, 0o600);

  // The name is taken: that file stays as it is, and the draft is set aside.
  fs.writeFileSync(copy, 'someone else');
  fs.writeFileSync(draft, 'typed again');
  const aside = takeDraft(draft, copy);
  assert.strictEqual(fs.readFileSync(copy, 'utf-8'), 'someone else');
  assert.match(path.basename(aside), /^Weekly_notes-\d+\.txt$/);
  assert.strictEqual(fs.readFileSync(aside, 'utf-8'), 'typed again');
});

test('takeDraft hands the job no file of someone else\'s when the draft cannot be set aside', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'draft-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const draft = userNotesFilePath(dir, 'Weekly');
  const copy = path.join(dir, 'job.txt');
  fs.writeFileSync(copy, 'someone else');
  fs.writeFileSync(draft, 'typed');
  const rename = t.mock.method(fs, 'renameSync', () => { throw new Error('EPERM'); });
  const taken = takeDraft(draft, copy);
  rename.mock.restore();
  assert.notStrictEqual(taken, copy);
  assert.strictEqual(fs.existsSync(taken), false);
  assert.strictEqual(fs.readFileSync(copy, 'utf-8'), 'someone else');
  assert.strictEqual(fs.readFileSync(draft, 'utf-8'), 'typed');

  // A draft that cannot be read leaves a file at the job's name alone too.
  const read = t.mock.method(fs, 'readFileSync', () => { throw new Error('EACCES'); });
  takeDraft(draft, copy);
  read.mock.restore();
  assert.strictEqual(fs.readFileSync(copy, 'utf-8'), 'someone else');
});
