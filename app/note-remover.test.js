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

test('a refusal by the trash is tried once more, then the file is removed', async (t) => {
  const { file } = tempFile(t);
  const calls = [];
  const waits = [];
  const log = [];
  const remover = createNoteRemover({
    fs,
    trashItem: async (p) => { calls.push(p); throw new Error(`no trash for ${p}`); },
    setTimer: (fn, ms) => { waits.push(ms); fn(); },
    log: (m) => log.push(m),
  });
  assert.equal(await remover.remove(file), true);
  assert.deepEqual(calls, [file, file]);
  assert.deepEqual(waits, [250]);
  assert.equal(fs.existsSync(file), false);
  assert.deepEqual(log, [
    'delete: the trash refused a summary file (attempt 1): Error',
    'delete: the trash refused a summary file (attempt 2): Error',
    'delete: removing a summary file for good',
  ]);
});

test('a passing refusal does not cost the file: the second attempt trashes it', async (t) => {
  const { dir, file } = tempFile(t);
  let calls = 0;
  const remover = createNoteRemover({
    fs: { ...fs, unlinkSync: () => assert.fail('removed for good') },
    trashItem: async (p) => {
      calls += 1;
      if (calls === 1) throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
      fs.renameSync(p, path.join(dir, 'trashed'));
    },
    setTimer: (fn) => fn(),
  });
  assert.equal(await remover.remove(file), true);
  assert.equal(calls, 2);
  assert.equal(fs.existsSync(path.join(dir, 'trashed')), true);
});

test('without any trash the file is removed', async (t) => {
  const { file } = tempFile(t);
  assert.equal(await createNoteRemover({ fs, trashItem: null }).remove(file), true);
  assert.equal(fs.existsSync(file), false);
});

test('a file that is already gone counts as removed and is not sent to the trash', async (t) => {
  const { dir } = tempFile(t);
  let calls = 0;
  const remover = createNoteRemover({ fs, trashItem: async () => { calls += 1; } });
  assert.equal(await remover.remove(path.join(dir, 'missing.md')), true);
  assert.equal(calls, 0);
});

test('a file that neither the trash nor a removal can take is reported as left', async (t) => {
  const { file } = tempFile(t);
  let unlinks = 0;
  const locked = {
    ...fs,
    unlinkSync() { unlinks += 1; throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); },
  };
  const remover = createNoteRemover({
    fs: locked, trashItem: async () => { throw new Error('locked'); }, setTimer: (fn) => fn(),
  });
  assert.equal(await remover.remove(file), false);
  assert.equal(unlinks, 3);
  assert.equal(fs.existsSync(file), true);
});

test('a file that was replaced between the attempts is neither trashed nor removed', async (t) => {
  // By the wait before the second attempt, or by the time of the final removal.
  for (const replaceAt of [1, 2]) {
    const { file } = tempFile(t);
    let calls = 0;
    const log = [];
    const remover = createNoteRemover({
      fs,
      trashItem: async () => {
        calls += 1;
        if (calls === replaceAt) fs.writeFileSync(file, 'a newer version');
        throw new Error('no trash');
      },
      setTimer: (fn) => fn(),
      log: (m) => log.push(m),
    });
    assert.equal(await remover.remove(file), false);
    assert.equal(calls, replaceAt);
    assert.equal(fs.readFileSync(file, 'utf8'), 'a newer version');
    assert.equal(log.at(-1), 'delete: a summary file was replaced meanwhile and stays');
  }
});

test('a file that was replaced between two tries of the removal stays', async (t) => {
  for (const trashItem of [null, async () => { throw new Error('no trash'); }]) {
    const { file } = tempFile(t);
    let unlinks = 0;
    const remover = createNoteRemover({
      fs: {
        ...fs,
        unlinkSync: (p) => {
          unlinks += 1;
          if (unlinks > 1) return fs.unlinkSync(p);
          fs.writeFileSync(p, 'a newer version');
          throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
        },
      },
      trashItem,
      setTimer: (fn) => fn(),
    });
    assert.equal(await remover.remove(file), false);
    assert.equal(unlinks, 1);
    assert.equal(fs.readFileSync(file, 'utf8'), 'a newer version');
  }
});

test('a drive that does not answer for a moment is not taken for a replaced file', async (t) => {
  // Looks 2 and 5 ask for the version: at the start and before the second attempt.
  for (const failAt of [2, 5]) {
    const { file } = tempFile(t);
    let looks = 0;
    const remover = createNoteRemover({
      fs: {
        ...fs,
        lstatSync: (...args) => {
          looks += 1;
          if (looks === failAt) throw Object.assign(new Error('EIO'), { code: 'EIO' });
          return fs.lstatSync(...args);
        },
      },
      trashItem: async () => { throw new Error('no trash'); },
      setTimer: (fn) => fn(),
    });
    assert.equal(await remover.remove(file), true);
    assert.equal(fs.existsSync(file), false);
  }
});

test('nothing is removed for good while the drive does not say which file it is', async (t) => {
  // The file is replaced during the last refusal and cannot be read after it:
  // for one look, then for good.
  for (const failures of [1, Infinity]) {
    const { file } = tempFile(t);
    let calls = 0;
    let failed = 0;
    const remover = createNoteRemover({
      fs: {
        ...fs,
        lstatSync: (p, options) => {
          if (calls === 2 && options?.bigint && failed < failures) {
            failed += 1;
            throw Object.assign(new Error('EIO'), { code: 'EIO' });
          }
          return fs.lstatSync(p, options);
        },
      },
      trashItem: async () => {
        calls += 1;
        if (calls === 2) fs.writeFileSync(file, 'a newer version');
        throw new Error('no trash');
      },
      setTimer: (fn) => fn(),
    });
    assert.equal(await remover.remove(file), false);
    assert.ok(failed >= 1);
    assert.equal(fs.readFileSync(file, 'utf8'), 'a newer version');
  }
});

test('a file that goes away after the last refusal counts as removed', async (t) => {
  const { file } = tempFile(t);
  const log = [];
  let calls = 0;
  const remover = createNoteRemover({
    fs,
    trashItem: async () => { calls += 1; throw new Error('no trash'); },
    setTimer: (fn) => fn(),
    log: (m) => {
      log.push(m);
      if (calls === 2) fs.rmSync(file, { force: true });
    },
  });
  assert.equal(await remover.remove(file), true);
  assert.ok(!log.some((m) => m.includes('replaced')));
});
