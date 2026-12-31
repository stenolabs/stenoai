const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createDeleteCommit } = require('./note-delete-commit');
const { createNoteRemover } = require('./note-remover');

const pathIsOccupied = (p) => {
  try { fs.lstatSync(p); return true; } catch (err) { return err.code !== 'ENOENT'; }
};

// A pending delete on disk: the note file hidden, everything else in place.
function setup(t, { trashItem, fsOverrides = {}, occupied = false } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'delete-commit-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const at = (...parts) => path.join(root, ...parts);
  for (const dir of ['output/.pending-delete/1', 'recordings', 'trash']) fs.mkdirSync(at(dir), { recursive: true });
  const entry = {
    id: '1',
    state: 'pending',
    timer: setTimeout(() => assert.fail('the undo timer must be cleared'), 60_000),
    originalSummaryPath: at('output', 'call_summary.md'),
    hiddenSummaryPath: at('output', '.pending-delete', '1', 'call_summary.md'),
    ancillaryPaths: [at('recordings', 'call.webm'), at('output', 'call_reports.json')],
    markerPaths: [at('recordings', '.call.webm.pending')],
  };
  // A test that fails before the commit would otherwise wait for this timer.
  const undoTimer = entry.timer;
  t.after(() => clearTimeout(undoTimer));
  for (const p of [entry.hiddenSummaryPath, ...entry.ancillaryPaths, ...entry.markerPaths]) {
    fs.writeFileSync(p, path.basename(p));
  }
  if (occupied) fs.writeFileSync(entry.originalSummaryPath, 'a newer note');
  // `tried` is every file the delete tried to trash or remove, at any path.
  const seen = { trashed: [], tried: [], gone: 0, done: 0, retries: [] };
  const testFs = { ...fs, ...fsOverrides };
  const unlinkSync = testFs.unlinkSync;
  testFs.unlinkSync = (p) => { seen.tried.push(p); return unlinkSync(p); };
  const remover = createNoteRemover({
    fs: testFs,
    setTimer: (fn) => fn(),
    trashItem: async (p) => {
      seen.tried.push(p);
      if (trashItem) await trashItem(p, entry);
      seen.trashed.push(p);
      fs.renameSync(p, at('trash', path.basename(p)));
    },
  });
  const { commit, finishedAs } = createDeleteCommit({
    fs: testFs, remover, pathIsOccupied,
    onNoteGone: () => { seen.gone += 1; },
    onDone: (e) => { seen.done += 1; seen.doneAs = e.state; },
    maxRetries: 2,
    setTimer: (fn, ms) => { seen.retries.push({ fn, ms }); return null; },
  });
  return { entry, commit, finishedAs, seen, at };
}

const locked = () => { throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); };
// The other files of the note are still on the unplugged drive, and the delete
// never even tried them: with the drive gone, a try at their old path would
// fail anyway and say nothing about what the code meant to do.
function otherFilesKept(entry, at, unplugged, seen) {
  for (const p of entry.ancillaryPaths) {
    assert.equal(fs.existsSync(path.join(unplugged, path.relative(at(), p))), true, `${path.basename(p)} stays`);
    assert.equal(seen.tried.includes(p), false, `${path.basename(p)} is not removed`);
  }
}

test('the note goes to the trash from its own place, then the rest; the marker goes first', async (t) => {
  const { entry, commit, seen } = setup(t, {
    trashItem: (_p, e) => assert.equal(fs.existsSync(e.markerPaths[0]), false),
  });
  assert.equal(await commit(entry), 'done');
  assert.deepEqual(seen.trashed, [entry.originalSummaryPath, ...entry.ancillaryPaths]);
  assert.deepEqual([seen.gone, seen.done, entry.state], [1, 1, 'done']);
});

test('while the note file is on its way, the note is complete on disk', async (t) => {
  const waiting = [];
  const { entry, commit } = setup(t, { trashItem: () => new Promise((resolve) => { waiting.push(resolve); }) });
  const run = commit(entry);
  await new Promise((resolve) => setImmediate(resolve));
  // This is what an exit at the time limit leaves behind.
  assert.equal(fs.existsSync(entry.originalSummaryPath), true);
  for (const p of entry.ancillaryPaths) assert.equal(fs.existsSync(p), true);
  assert.equal(entry.state, 'committing');
  assert.equal(commit(entry), run, 'a second caller gets the same run');
  assert.equal(waiting.length, 1);
  waiting.pop()();
  await new Promise((resolve) => setImmediate(resolve));
  // The rest goes at the same time, not one slow file after the other.
  assert.equal(waiting.length, entry.ancillaryPaths.length);
  for (const release of waiting) release();
  assert.equal(await run, 'done');
});

test('with a newer note in its place the hidden file goes, and the newer note stays', async (t) => {
  const { entry, commit, seen } = setup(t, { occupied: true });
  assert.equal(await commit(entry), 'done');
  assert.equal(seen.trashed[0], entry.hiddenSummaryPath);
  assert.equal(fs.readFileSync(entry.originalSummaryPath, 'utf8'), 'a newer note');
  assert.equal(entry.movedBack, undefined, 'the note in that place is not the deleted one');
});

test('a note that neither the trash nor a removal can take is back in place, complete', async (t) => {
  const refusing = (p) => (p.endsWith('_summary.md') ? locked() : fs.unlinkSync(p));
  const { entry, commit, finishedAs, seen } = setup(t, { trashItem: locked, fsOverrides: { unlinkSync: refusing } });
  assert.equal(await commit(entry), 'visible');
  assert.equal(fs.existsSync(entry.originalSummaryPath), true);
  for (const p of entry.ancillaryPaths) assert.equal(fs.existsSync(p), true);
  assert.deepEqual([seen.gone, seen.done, seen.doneAs], [0, 1, 'visible']);
  assert.equal(entry.movedBack, true);
  // Whoever asks after the entry is gone still hears that the note is there.
  assert.equal(finishedAs(entry.id), 'visible');
  assert.equal(finishedAs('another'), 'done');
});

test('a delete that had to leave the hidden note file can be tried again', async (t) => {
  let blocked = true;
  const { entry, commit, seen } = setup(t, {
    occupied: true,
    trashItem: () => { if (blocked) locked(); },
    fsOverrides: { unlinkSync: (p) => (blocked && p.endsWith('_summary.md') ? locked() : fs.unlinkSync(p)) },
  });
  assert.equal(await commit(entry), 'kept');
  assert.equal(fs.existsSync(entry.hiddenSummaryPath), true);
  for (const p of entry.ancillaryPaths) assert.equal(fs.existsSync(p), true);
  assert.deepEqual([seen.gone, seen.done], [0, 0]);
  blocked = false;
  assert.equal(await commit(entry), 'done');
  assert.deepEqual([seen.gone, seen.done], [1, 1]);
});

test('a marker that cannot be removed stops the delete before the note file moves', async (t) => {
  const { entry, commit, seen } = setup(t, { fsOverrides: { unlinkSync: locked } });
  assert.equal(await commit(entry), 'kept');
  assert.equal(fs.existsSync(entry.hiddenSummaryPath), true);
  assert.deepEqual(seen.trashed, []);
  // It is tried again by itself, but not forever.
  for (let i = 0; i < 2; i += 1) {
    assert.equal(seen.retries.length, i + 1);
    assert.equal(seen.retries[i].ms, 30_000);
    assert.ok(!entry.gaveUp, 'still being tried');
    seen.retries[i].fn();
    assert.ok(entry.commit, 'the timer started the next try');
    assert.equal(await entry.commit, 'kept');
  }
  assert.equal(seen.retries.length, 2);
  // From here on it does not hold the storage location any more (main.js).
  assert.equal(entry.gaveUp, true);
});

test('a note file that cannot be moved back goes to the trash from where it is', async (t) => {
  const { entry, commit, seen } = setup(t, { fsOverrides: { renameSync: locked } });
  assert.equal(await commit(entry), 'done');
  assert.equal(seen.trashed[0], entry.hiddenSummaryPath);
});

test('a try by the timer finishes the delete once the marker can go', async (t) => {
  let blocked = true;
  const { entry, commit, seen } = setup(t, {
    fsOverrides: { unlinkSync: (p) => (blocked ? locked() : fs.unlinkSync(p)) },
  });
  assert.equal(await commit(entry), 'kept');
  blocked = false;
  seen.retries[0].fn();
  assert.equal(await entry.commit, 'done');
  assert.deepEqual([seen.gone, seen.done, seen.retries.length], [1, 1, 1]);
  assert.equal(fs.existsSync(entry.originalSummaryPath), false);
});

test('a hidden file that was replaced is not removed by a later try either', async (t) => {
  let calls = 0;
  const { entry, commit } = setup(t, {
    occupied: true,
    trashItem: (p) => {
      calls += 1;
      if (calls === 1) fs.writeFileSync(p, 'another file');
      locked();
    },
  });
  assert.equal(await commit(entry), 'kept');
  assert.equal(await commit(entry), 'kept');
  assert.equal(calls, 1);
  assert.equal(fs.readFileSync(entry.hiddenSummaryPath, 'utf8'), 'another file');
});

test('a hidden file that was replaced is put back, not removed, once its place is free', async (t) => {
  let calls = 0;
  const { entry, commit, seen } = setup(t, {
    occupied: true,
    trashItem: (p) => {
      calls += 1;
      if (calls === 1) fs.writeFileSync(p, 'another file');
      locked();
    },
  });
  assert.equal(await commit(entry), 'kept');
  fs.rmSync(entry.originalSummaryPath);
  assert.equal(await commit(entry), 'visible');
  assert.deepEqual([calls, seen.gone, seen.done], [1, 0, 1]);
  assert.equal(fs.readFileSync(entry.originalSummaryPath, 'utf8'), 'another file');
  for (const p of entry.ancillaryPaths) assert.equal(fs.existsSync(p), true);
});

test('a note on a drive that is gone is kept, and its cards stay, until the drive is back', async (t) => {
  const { entry, commit, seen, at } = setup(t);
  // The external drive is unplugged during the Undo window: the whole note
  // folder is out of reach, the note itself is still on the drive.
  const unplugged = at('..', `${path.basename(at())}-unplugged`);
  fs.renameSync(at(), unplugged);
  t.after(() => fs.rmSync(unplugged, { recursive: true, force: true }));
  assert.equal(await commit(entry), 'kept');
  assert.equal(seen.gone, 0, 'the cards of a note that is still on the drive stay');
  assert.equal(seen.done, 0);
  assert.equal(seen.retries.length, 1, 'it is tried again later');
  otherFilesKept(entry, at, unplugged, seen);
  // Plugged in again, the next try finishes the delete.
  fs.renameSync(unplugged, at());
  assert.equal(await commit(entry), 'done');
  assert.equal(seen.gone, 1);
});

test('a hidden note file removed by hand, with its folder in reach, ends the delete', async (t) => {
  const { entry, commit, seen } = setup(t);
  fs.rmSync(entry.hiddenSummaryPath);
  assert.equal(await commit(entry), 'done');
  assert.equal(seen.gone, 1);
});

test('a drive that goes while the note file is on its way to the trash keeps the cards', async (t) => {
  let unplugged;
  const { entry, commit, seen, at } = setup(t, {
    trashItem: () => {
      unplugged = at('..', `${path.basename(at())}-unplugged`);
      fs.renameSync(at(), unplugged);
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
  });
  t.after(() => unplugged && fs.rmSync(unplugged, { recursive: true, force: true }));
  // The note file was back in its place when the drive went: that is where it
  // shows again once the drive is back.
  assert.equal(await commit(entry), 'visible');
  assert.equal(seen.gone, 0);
  assert.equal(fs.existsSync(path.join(unplugged, 'output', 'call_summary.md')), true);
  otherFilesKept(entry, at, unplugged, seen);
});

test('another drive at the same path is not taken for the note\'s own', async (t) => {
  const { entry, commit, seen, at } = setup(t);
  const unplugged = at('..', `${path.basename(at())}-unplugged`);
  fs.renameSync(at(), unplugged);
  t.after(() => fs.rmSync(unplugged, { recursive: true, force: true }));
  // Another drive with notes of its own, mounted where the first one was.
  for (const dir of ['output', 'recordings']) fs.mkdirSync(at(dir), { recursive: true });
  fs.writeFileSync(at('recordings', 'call.webm'), 'another recording');
  assert.equal(await commit(entry), 'kept');
  assert.equal(seen.gone, 0);
  assert.equal(fs.readFileSync(at('recordings', 'call.webm'), 'utf8'), 'another recording');
});

test('a drive that goes while the rest of a deleted note is removed ends the delete once', async (t) => {
  let unplugged;
  const { entry, commit, seen, at } = setup(t, {
    trashItem: (p) => {
      if (p !== entry.ancillaryPaths[0]) return;
      unplugged = at('..', `${path.basename(at())}-unplugged`);
      fs.renameSync(at(), unplugged);
      throw Object.assign(new Error('EIO'), { code: 'EIO' });
    },
  });
  t.after(() => unplugged && fs.rmSync(unplugged, { recursive: true, force: true }));
  entry.ancillaryPaths.push(null); // a path the remover cannot take throws
  assert.equal(await commit(entry), 'done');
  assert.equal(seen.gone, 1);
});
