const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createNoteRemover } = require('./note-remover');

function tempFile(t, name = 'note_summary.md') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'note-remover-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, name);
  fs.writeFileSync(file, 'note');
  return { dir, file };
}

test('a file goes to the trash and is not removed for good', async (t) => {
  const { dir, file } = tempFile(t);
  const trash = path.join(dir, 'trash');
  fs.mkdirSync(trash);
  const remover = createNoteRemover({
    fs,
    trashItem: async (p) => fs.renameSync(p, path.join(trash, path.basename(p))),
  });
  assert.equal(await remover.remove(file), true);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.readFileSync(path.join(trash, 'note_summary.md'), 'utf8'), 'note');
});

test('without a trash the file is removed', async (t) => {
  const { file } = tempFile(t);
  const calls = [];
  const remover = createNoteRemover({
    fs,
    trashItem: async (p) => { calls.push(p); throw new Error('no trash on this volume'); },
  });
  assert.equal(await remover.remove(file), true);
  assert.deepEqual(calls, [file]);
  assert.equal(fs.existsSync(file), false);

  const { file: other } = tempFile(t);
  assert.equal(await createNoteRemover({ fs, trashItem: null }).remove(other), true);
  assert.equal(fs.existsSync(other), false);
});

test('a file that is already gone counts as removed and is not sent to the trash', async (t) => {
  const { dir } = tempFile(t);
  const remover = createNoteRemover({ fs, trashItem: async () => assert.fail('trash') });
  assert.equal(await remover.remove(path.join(dir, 'missing.md')), true);
});

test('a file that neither the trash nor a removal can take is reported as left', async (t) => {
  const { file } = tempFile(t);
  let unlinks = 0;
  const locked = {
    ...fs,
    unlinkSync() { unlinks += 1; throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); },
  };
  const remover = createNoteRemover({ fs: locked, trashItem: async () => { throw new Error('locked'); } });
  assert.equal(await remover.remove(file), false);
  assert.equal(unlinks, 3);
  assert.equal(fs.existsSync(file), true);
});
