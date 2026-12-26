// Unit tests for the Obsidian sync engine (app/obsidian-sync.js). No Electron,
// no model — a temp dir stands in for the vault and the data dir.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  registerObsidianSync, transformNote, deriveFilename, sanitizeFilename, parseFrontmatter,
} = require('./obsidian-sync');

const NOTE = `---
title: "Acme Q3 Planning"
date: 2026-07-15T14:00:00
is_diarised: true
folders: ["fold1234"]
---

## Summary

Ship the pricing page Friday. Bob owns the release notes.

## Participants

Alice, Bob

## Action Items

- Bob: draft release notes

## Transcript

[You] we ship Friday.
[Others] I'll prep the notes.

## User Notes

Follow up Monday.
`;

// --- pure helpers ----------------------------------------------------------

test('parseFrontmatter reads line-based frontmatter + JSON folders array', () => {
  const { fm, body } = parseFrontmatter(NOTE);
  assert.equal(fm.title, 'Acme Q3 Planning');
  assert.equal(fm.folders, '["fold1234"]');
  assert.ok(body.startsWith('## Summary'));
});

test('transformNote strips transcript, lifts participants, adds Obsidian props', () => {
  const { vaultBody, title, dateStr, folderName } = transformNote(NOTE, {
    stem: '20260715-1400_acme',
    resolveFolderName: (id) => (id === 'fold1234' ? 'Sales' : null),
  });
  assert.equal(title, 'Acme Q3 Planning');
  assert.equal(dateStr, '2026-07-15');
  assert.equal(folderName, 'Sales');
  assert.match(vaultBody, /source: Steno/);
  assert.match(vaultBody, /steno_stem: "20260715-1400_acme"/);
  assert.match(vaultBody, /folder: "Sales"/);
  assert.match(vaultBody, /participants:\n {2}- "Alice"\n {2}- "Bob"/);
  assert.match(vaultBody, /## User Notes/);
  assert.ok(!/## Transcript/.test(vaultBody), 'transcript section removed');
  assert.ok(!/we ship Friday/.test(vaultBody), 'transcript content removed');
});

test('transformNote keeps the headings inside My notes', () => {
  const mine = 'Follow up Monday.\n\n## Participants\n\nMe\n\n## Plan\n\nmine too';
  const { vaultBody } = transformNote(NOTE.replace('Follow up Monday.', mine), { stem: 's' });
  assert.ok(vaultBody.trimEnd().endsWith(mine), vaultBody);
  assert.match(vaultBody, /participants:\n {2}- "Alice"\n {2}- "Bob"\nsource/);
  assert.ok(!/we ship Friday/.test(vaultBody));
});

test('transformNote takes the participants from their own section only', () => {
  const note = NOTE.replace(/## Participants[\s\S]*?(?=## )/, '')
    .replace('Follow up Monday.', 'Follow up Monday.\n\n## Participants\n\nMe');
  assert.ok(!/- "Me"/.test(transformNote(note, { stem: 's' }).vaultBody));
});

test('transformNote strips the transcript however its heading is written', () => {
  for (const heading of ['## transcript', '##\tTranscript']) {
    for (const madeUp of ['', '## User Notes\n\nmade up\n\n']) {
      const { vaultBody } = transformNote(NOTE.replace('## Transcript', madeUp + heading), { stem: 's' });
      assert.ok(!/we ship Friday/.test(vaultBody), madeUp + heading);
      assert.match(vaultBody, /Follow up Monday/);
    }
  }
});

test('transformNote strips the real transcript below one the model wrote', () => {
  for (const heading of ['## Transcript', '##\tTranscript']) {
    const madeUp = `${heading}\n\nmodel excerpt\n\n## User Notes\n\nmade up\n\n## Transcript`;
    const { vaultBody } = transformNote(NOTE.replace('## Transcript', madeUp), { stem: 's' });
    assert.ok(!/model excerpt|we ship Friday/.test(vaultBody), heading);
    assert.match(vaultBody, /Follow up Monday/);
  }
});

test('sanitizeFilename strips fs-hostile chars and falls back to stem', () => {
  assert.equal(sanitizeFilename('A/B: C?', 'stemx'), 'A B C');
  assert.equal(sanitizeFilename('///', 'stemx'), 'stemx');
});

test('deriveFilename disambiguates a collision with the stem', () => {
  const taken = (name) => name === '2026-07-15 Sync.md';
  assert.equal(deriveFilename('2026-07-15', 'Sync', 'abc', () => false), '2026-07-15 Sync.md');
  assert.equal(deriveFilename('2026-07-15', 'Sync', 'abc', taken), '2026-07-15 Sync (abc).md');
});

// --- engine (temp vault) ---------------------------------------------------

function harness() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'obs-'));
  const dataDir = path.join(root, 'data');
  const vault = path.join(root, 'vault');
  const output = path.join(dataDir, 'output');
  fs.mkdirSync(output, { recursive: true });
  fs.mkdirSync(vault, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'folders.json'),
    JSON.stringify({ folders: [{ id: 'fold1234', name: 'Sales' }] }));
  const createEngine = (vaultPath = vault, overrides = {}) => {
    const engine = registerObsidianSync({
      getUserDataDir: () => dataDir,
      getAllowedBaseDirs: () => [dataDir],
      validateSafeFilePath: () => true,
      resolveFoldersJsonPath: () => path.join(dataDir, 'folders.json'),
      ...overrides,
    });
    engine.setCachedConfig({ enabled: true, vaultPath });
    return engine;
  };
  const eng = createEngine();
  const writeNote = (stem, content) =>
    fs.writeFileSync(path.join(output, `${stem}_summary.md`), content);
  return { root, dataDir, vault, output, eng, writeNote, createEngine };
}

test('off by default: no write, no state file when disabled', () => {
  const h = harness();
  h.eng.setCachedConfig({ enabled: false, vaultPath: h.vault });
  h.writeNote('n1', NOTE);
  assert.equal(h.eng.syncNoteBySummaryPath(path.join(h.output, 'n1_summary.md')).status, 'disabled');
  assert.deepEqual(fs.readdirSync(h.vault), []);
  fs.rmSync(h.root, { recursive: true, force: true });
});

test('sync writes a readable file under the folder subdir', () => {
  const h = harness();
  h.writeNote('n1', NOTE);
  const r = h.eng.syncNoteBySummaryPath(path.join(h.output, 'n1_summary.md'));
  assert.equal(r.status, 'synced');
  const target = path.join(h.vault, 'Sales', '2026-07-15 Acme Q3 Planning.md');
  assert.ok(fs.existsSync(target), 'file under Sales/ with readable name');
  assert.match(fs.readFileSync(target, 'utf8'), /source: Steno/);
  fs.rmSync(h.root, { recursive: true, force: true });
});

test("a call recording's numbers stay out of the vault copy", () => {
  // Caller recognition keeps numbers in <stem>_call.json only (src/call_info.py):
  // the vault may sync elsewhere or be read by other tools. Invented data.
  const h = harness();
  h.writeNote('n1', NOTE);
  fs.writeFileSync(path.join(h.output, 'n1_call.json'), JSON.stringify({ calls: [
    { name: 'Erika Mustermann', number: '+12025550100', direction: 'incoming', service: 'phone' },
  ] }));
  h.eng.syncNoteBySummaryPath(path.join(h.output, 'n1_summary.md'));
  const written = fs.readFileSync(path.join(h.vault, 'Sales', '2026-07-15 Acme Q3 Planning.md'), 'utf8');
  assert.ok(!written.includes('+12025550100'));
  assert.ok(!/call_numbers/.test(written));
  fs.rmSync(h.root, { recursive: true, force: true });
});

test('backfillAll mirrors every existing note (one-time export on enable)', async () => {
  const h = harness();
  h.writeNote('n1', NOTE);
  h.writeNote('n2', NOTE.replace('Acme Q3 Planning', 'Second Note'));
  const r = await h.eng.backfillAll();
  assert.equal(r.status, 'done');
  assert.equal(r.count, 2);
  assert.ok(fs.existsSync(path.join(h.vault, 'Sales', '2026-07-15 Acme Q3 Planning.md')));
  assert.ok(fs.existsSync(path.join(h.vault, 'Sales', '2026-07-15 Second Note.md')));
  fs.rmSync(h.root, { recursive: true, force: true });
});

test('a Steno folder named ".." cannot write outside the vault', () => {
  const h = harness();
  // Point the note at a folder whose name is "..".
  fs.writeFileSync(path.join(h.dataDir, 'folders.json'),
    JSON.stringify({ folders: [{ id: 'evil', name: '..' }] }));
  h.writeNote('n1', NOTE.replace('"fold1234"', '"evil"'));
  const r = h.eng.syncNoteBySummaryPath(path.join(h.output, 'n1_summary.md'));
  assert.equal(r.status, 'synced');
  // Nothing was written to the vault's PARENT dir.
  const parentMd = fs.readdirSync(path.dirname(h.vault)).filter((f) => f.endsWith('.md'));
  assert.deepEqual(parentMd, [], 'no note escaped to the vault parent');
  fs.rmSync(h.root, { recursive: true, force: true });
});

test('title change renames the vault file (no orphan)', () => {
  const h = harness();
  h.writeNote('n1', NOTE);
  h.eng.syncNoteBySummaryPath(path.join(h.output, 'n1_summary.md'));
  const oldPath = path.join(h.vault, 'Sales', '2026-07-15 Acme Q3 Planning.md');
  assert.ok(fs.existsSync(oldPath));
  h.writeNote('n1', NOTE.replace('Acme Q3 Planning', 'Acme Renamed'));
  h.eng.syncNoteBySummaryPath(path.join(h.output, 'n1_summary.md'));
  assert.ok(!fs.existsSync(oldPath), 'old filename gone');
  assert.ok(fs.existsSync(path.join(h.vault, 'Sales', '2026-07-15 Acme Renamed.md')), 'renamed');
  fs.rmSync(h.root, { recursive: true, force: true });
});

test('external edit is not clobbered; conflict recorded', () => {
  const h = harness();
  h.writeNote('n1', NOTE);
  h.eng.syncNoteBySummaryPath(path.join(h.output, 'n1_summary.md'));
  const target = path.join(h.vault, 'Sales', '2026-07-15 Acme Q3 Planning.md');
  fs.writeFileSync(target, 'MY OWN OBSIDIAN EDIT');
  h.writeNote('n1', NOTE.replace('Friday', 'Thursday'));
  const r = h.eng.syncNoteBySummaryPath(path.join(h.output, 'n1_summary.md'));
  assert.equal(r.status, 'conflict');
  assert.equal(fs.readFileSync(target, 'utf8'), 'MY OWN OBSIDIAN EDIT', 'edit preserved');
  assert.ok(h.eng.loadIndex().conflicts.n1, 'conflict flagged');
  fs.rmSync(h.root, { recursive: true, force: true });
});

test('remove deletes the vault copy; preserves an externally-edited one', () => {
  const h = harness();
  h.writeNote('n1', NOTE);
  h.eng.syncNoteBySummaryPath(path.join(h.output, 'n1_summary.md'));
  const target = path.join(h.vault, 'Sales', '2026-07-15 Acme Q3 Planning.md');
  // clean delete removes it
  assert.equal(h.eng.removeNoteBySummaryPath('n1').status, 'removed');
  assert.ok(!fs.existsSync(target));
  // re-sync, then externally edit, then delete → preserved + flagged
  h.eng.syncNoteBySummaryPath(path.join(h.output, 'n1_summary.md'));
  fs.writeFileSync(target, 'EDITED');
  assert.equal(h.eng.removeNoteBySummaryPath('n1').status, 'conflict');
  assert.ok(fs.existsSync(target), 'externally-edited copy kept');
  fs.rmSync(h.root, { recursive: true, force: true });
});

test('reconcile removes vault copies whose source note is gone', async () => {
  const h = harness();
  // Two notes so the scan is non-empty after one is deleted (the empty-scan
  // guard deliberately protects the wipe-everything case — see the H2 test).
  h.writeNote('n1', NOTE);
  h.writeNote('n2', NOTE.replace('Acme Q3 Planning', 'Second Note'));
  h.eng.syncNoteBySummaryPath(path.join(h.output, 'n1_summary.md'));
  h.eng.syncNoteBySummaryPath(path.join(h.output, 'n2_summary.md'));
  const target = path.join(h.vault, 'Sales', '2026-07-15 Acme Q3 Planning.md');
  const survivor = path.join(h.vault, 'Sales', '2026-07-15 Second Note.md');
  fs.unlinkSync(path.join(h.output, 'n1_summary.md')); // deleted while app closed
  await h.eng.reconcileOnLaunch();
  assert.ok(!fs.existsSync(target), 'orphan vault copy cleaned');
  assert.ok(!h.eng.loadIndex().notes.n1, 'index entry dropped');
  assert.ok(fs.existsSync(survivor), 'the still-present note is untouched');
  fs.rmSync(h.root, { recursive: true, force: true });
});

test('reconcile does NOT mass-delete when the source scan comes back empty (H2)', async () => {
  const h = harness();
  h.writeNote('n1', NOTE);
  h.eng.syncNoteBySummaryPath(path.join(h.output, 'n1_summary.md'));
  const target = path.join(h.vault, 'Sales', '2026-07-15 Acme Q3 Planning.md');
  // Simulate a failed scan (e.g. a custom storage path that didn't load): the
  // output dir is empty/absent — the vault copy must survive, not be wiped.
  fs.rmSync(h.output, { recursive: true, force: true });
  await h.eng.reconcileOnLaunch();
  assert.ok(fs.existsSync(target), 'vault copy preserved on an untrustworthy scan');
  assert.ok(h.eng.loadIndex().notes.n1, 'index entry preserved');
  fs.rmSync(h.root, { recursive: true, force: true });
});

// Rename n1 while its old vault copy cannot be unlinked (a Windows lock, here a
// failing unlink), so the engine has to queue that copy for a later delete.
function renameWithBlockedUnlink(t, h) {
  const summaryPath = path.join(h.output, 'n1_summary.md');
  h.writeNote('n1', NOTE);
  assert.equal(h.eng.syncNoteBySummaryPath(summaryPath).status, 'synced');
  const rel = path.join('Sales', '2026-07-15 Acme Q3 Planning.md');
  const blocked = path.join(h.vault, rel);
  const unlink = t.mock.method(fs, 'unlinkSync', () => {
    // Not one of the retried codes, so the test does not sit out the backoff.
    throw Object.assign(new Error('locked'), { code: 'ETXTBSY' });
  });
  h.writeNote('n1', NOTE.replace('Acme Q3 Planning', 'Acme Renamed'));
  assert.equal(h.eng.syncNoteBySummaryPath(summaryPath).status, 'synced');
  unlink.mock.restore();
  assert.ok(fs.existsSync(blocked), 'the blocked copy is still there');
  return { summaryPath, rel, blocked };
}

// `target` cannot be written until the mock is restored.
function blockWrite(t, target) {
  const renameSync = fs.renameSync;
  return t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === target) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return renameSync(from, to);
  });
}

// `target` cannot be read until the mock is restored.
function blockRead(t, target) {
  const readFileSync = fs.readFileSync;
  return t.mock.method(fs, 'readFileSync', (p, ...rest) => {
    // Not one of the retried codes, see above.
    if (p === target) throw Object.assign(new Error('unreadable'), { code: 'EIO' });
    return readFileSync(p, ...rest);
  });
}

// The vault's drive is not connected until the returned function is called.
function unplugVault(t, h) {
  const drive = path.join(h.root, 'unplugged');
  fs.renameSync(h.vault, drive);
  const mkdirSync = fs.mkdirSync;
  const mkdir = t.mock.method(fs, 'mkdirSync', (p, ...rest) => {
    if (p.startsWith(h.vault)) throw Object.assign(new Error('no such drive'), { code: 'ENOENT' });
    return mkdirSync(p, ...rest);
  });
  return () => {
    mkdir.mock.restore();
    fs.renameSync(drive, h.vault);
  };
}

test('a blocked unlink is retried on the next sync', (t) => {
  const h = harness();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  const { summaryPath, blocked } = renameWithBlockedUnlink(t, h);
  h.eng.syncNoteBySummaryPath(summaryPath);
  assert.ok(!fs.existsSync(blocked), 'leftover copy removed on the next sync');
  assert.deepEqual(h.eng.loadIndex().pendingDeletes, [], 'nothing left to delete');
});

test('a pending delete never reaches into another vault', async (t) => {
  const h = harness();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  const { rel, blocked } = renameWithBlockedUnlink(t, h);

  // The user moves on to a vault that has a file of their own at that path.
  const otherVault = path.join(h.root, 'other-vault');
  const own = path.join(otherVault, rel);
  fs.mkdirSync(path.dirname(own), { recursive: true });
  // Same bytes as the queued copy: only the vault tells the two apart.
  fs.copyFileSync(blocked, own);
  h.eng.setCachedConfig({ enabled: true, vaultPath: otherVault });
  await h.eng.backfillAll();
  await h.eng.reconcileOnLaunch();
  assert.ok(fs.existsSync(own), "the other vault's file is untouched");
  assert.ok(fs.existsSync(blocked), 'the old vault is not touched while another one is selected');

  h.eng.setCachedConfig({ enabled: true, vaultPath: h.vault });
  await h.eng.backfillAll();
  assert.ok(!fs.existsSync(blocked), 'the leftover goes once its vault is selected again');
  assert.ok(fs.existsSync(own));
});

test('a pending delete spares a file that was edited in the meantime', (t) => {
  const h = harness();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  const { summaryPath, blocked } = renameWithBlockedUnlink(t, h);
  fs.writeFileSync(blocked, 'MY OWN OBSIDIAN EDIT');
  h.eng.syncNoteBySummaryPath(summaryPath);
  assert.equal(fs.readFileSync(blocked, 'utf8'), 'MY OWN OBSIDIAN EDIT');
  assert.deepEqual(h.eng.loadIndex().pendingDeletes, [], 'the file is the user\'s now');
});

test('a note that owns the path again is not removed by its older pending delete', (t) => {
  const h = harness();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  const { summaryPath, blocked } = renameWithBlockedUnlink(t, h);
  // In another vault the note gets its old title back, so the index names the
  // blocked path again by the time the first vault is selected.
  h.eng.setCachedConfig({ enabled: true, vaultPath: path.join(h.root, 'other-vault') });
  h.writeNote('n1', NOTE);
  h.eng.syncNoteBySummaryPath(summaryPath);
  h.eng.setCachedConfig({ enabled: true, vaultPath: h.vault });
  const unlink = t.mock.method(fs, 'unlinkSync', () => {
    throw Object.assign(new Error('locked'), { code: 'ETXTBSY' });
  });
  assert.equal(h.eng.syncNoteBySummaryPath(summaryPath).status, 'synced');
  unlink.mock.restore();

  h.writeNote('n2', NOTE.replace('Acme Q3 Planning', 'Second Note'));
  h.eng.syncNoteBySummaryPath(path.join(h.output, 'n2_summary.md'));
  assert.ok(fs.existsSync(blocked), 'the live copy of the note survives');
});

test('a note that owns the path again has its own copy there, not the leftover', (t) => {
  const h = harness();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  const { summaryPath, blocked } = renameWithBlockedUnlink(t, h);
  // In another vault the note gets its old title back and new content, so the
  // index names the blocked path again by the time the first vault is back.
  h.eng.setCachedConfig({ enabled: true, vaultPath: path.join(h.root, 'other-vault') });
  h.writeNote('n1', NOTE.replace('Friday', 'Thursday'));
  h.eng.syncNoteBySummaryPath(summaryPath);
  h.eng.setCachedConfig({ enabled: true, vaultPath: h.vault });

  assert.equal(h.eng.syncNoteBySummaryPath(summaryPath).status, 'synced');
  assert.match(fs.readFileSync(blocked, 'utf8'), /Thursday/);
  assert.deepEqual(h.eng.loadIndex().pendingDeletes, []);
});

test('a leftover that cannot be read yet is replaced once it can', (t) => {
  const h = harness();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  const { summaryPath, blocked } = renameWithBlockedUnlink(t, h);
  h.eng.setCachedConfig({ enabled: true, vaultPath: path.join(h.root, 'other-vault') });
  h.writeNote('n1', NOTE.replace('Friday', 'Thursday'));
  h.eng.syncNoteBySummaryPath(summaryPath);
  h.eng.setCachedConfig({ enabled: true, vaultPath: h.vault });

  const read = blockRead(t, blocked);
  assert.equal(h.eng.syncNoteBySummaryPath(summaryPath).status, 'error');
  read.mock.restore();
  assert.equal(h.eng.syncNoteBySummaryPath(summaryPath).status, 'synced', 'Steno\'s own copy is no conflict');
  assert.match(fs.readFileSync(blocked, 'utf8'), /Thursday/);
});

for (const [name, act, status] of [
  ['renamed', (h, p) => {
    h.writeNote('n1', NOTE.replace('Acme Q3 Planning', 'Acme Again'));
    return h.eng.syncNoteBySummaryPath(p).status;
  }, 'synced'],
  ['deleted', (h) => h.eng.removeNoteBySummaryPath('n1').status, 'removed'],
]) {
  test(`a leftover still locked when its path is ${name} again goes once the lock does`, (t) => {
    const h = harness();
    t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
    const { summaryPath, blocked } = renameWithBlockedUnlink(t, h);
    h.eng.setCachedConfig({ enabled: true, vaultPath: path.join(h.root, 'other-vault') });
    h.writeNote('n1', NOTE.replace('Friday', 'Thursday'));
    h.eng.syncNoteBySummaryPath(summaryPath);
    h.eng.setCachedConfig({ enabled: true, vaultPath: h.vault });

    const unlink = t.mock.method(fs, 'unlinkSync', () => {
      throw Object.assign(new Error('locked'), { code: 'ETXTBSY' });
    });
    act(h, summaryPath);
    unlink.mock.restore();
    assert.ok(fs.existsSync(blocked));
    assert.equal(act(h, summaryPath), status);
    assert.ok(!fs.existsSync(blocked));
    assert.deepEqual(h.eng.loadIndex().conflicts, {});
  });
}

for (const [name, act] of Object.entries({
  sync: (h, p) => h.eng.syncNoteBySummaryPath(p),
  delete: (h) => h.eng.removeNoteBySummaryPath('n2'),
  launch: (h) => h.eng.reconcileOnLaunch(),
})) {
  test(`a leftover on a drive that is not connected stays queued (${name})`, async (t) => {
    const h = harness();
    t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
    syncOtherNote(h);
    const { summaryPath, blocked } = renameWithBlockedUnlink(t, h);
    const plugIn = unplugVault(t, h);
    await act(h, summaryPath);
    plugIn();
    h.eng.syncNoteBySummaryPath(summaryPath);
    assert.ok(!fs.existsSync(blocked), 'removed once the drive is back');
  });
}

test('a leftover in one vault says nothing about a file in another', (t) => {
  const h = harness();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  const { summaryPath, rel, blocked } = renameWithBlockedUnlink(t, h);
  const otherVault = path.join(h.root, 'other-vault');
  h.eng.setCachedConfig({ enabled: true, vaultPath: otherVault });
  h.writeNote('n1', NOTE.replace('Friday', 'Thursday'));
  h.eng.syncNoteBySummaryPath(summaryPath);
  // The user restores the earlier version there, byte for byte the leftover.
  const restored = path.join(otherVault, rel);
  fs.copyFileSync(blocked, restored);

  h.eng.setCachedConfig({ enabled: true, vaultPath: h.vault });
  const rename = blockWrite(t, blocked);
  assert.equal(h.eng.syncNoteBySummaryPath(summaryPath).status, 'error');
  rename.mock.restore();

  h.eng.setCachedConfig({ enabled: true, vaultPath: otherVault });
  h.writeNote('n1', NOTE.replace('Acme Q3 Planning', 'Acme Again'));
  assert.equal(h.eng.syncNoteBySummaryPath(summaryPath).status, 'conflict');
  assert.ok(fs.existsSync(restored), 'the restored version stays');
});

// The old copy is locked and the new one cannot be written, so the index still
// names the old path while its delete is queued.
function failRename(t, h) {
  const summaryPath = path.join(h.output, 'n1_summary.md');
  h.writeNote('n1', NOTE);
  h.eng.syncNoteBySummaryPath(summaryPath);
  const oldCopy = path.join(h.vault, 'Sales', '2026-07-15 Acme Q3 Planning.md');
  const newCopy = path.join(h.vault, 'Sales', '2026-07-15 Acme Renamed.md');
  const original = fs.readFileSync(oldCopy, 'utf8');
  const unlink = t.mock.method(fs, 'unlinkSync', () => {
    throw Object.assign(new Error('locked'), { code: 'ETXTBSY' });
  });
  const rename = blockWrite(t, newCopy);
  h.writeNote('n1', NOTE.replace('Acme Q3 Planning', 'Acme Renamed'));
  assert.equal(h.eng.syncNoteBySummaryPath(summaryPath).status, 'error');
  assert.equal(h.eng.syncNoteBySummaryPath(summaryPath).status, 'error');
  unlink.mock.restore();
  rename.mock.restore();
  assert.equal(h.eng.loadIndex().pendingDeletes.length, 1, 'queued, and only once');
  return { summaryPath, oldCopy, newCopy, original };
}
function syncOtherNote(h) {
  h.writeNote('n2', NOTE.replace('Acme Q3 Planning', 'Second Note'));
  h.eng.syncNoteBySummaryPath(path.join(h.output, 'n2_summary.md'));
}

test('a rename that failed altogether leaves no orphan after a vault switch', (t) => {
  const h = harness();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  const { summaryPath, oldCopy, newCopy } = failRename(t, h);
  // Elsewhere the rename goes through, so only the queue knows the old copy.
  h.eng.setCachedConfig({ enabled: true, vaultPath: path.join(h.root, 'other-vault') });
  h.eng.syncNoteBySummaryPath(summaryPath);
  h.eng.setCachedConfig({ enabled: true, vaultPath: h.vault });
  assert.equal(h.eng.syncNoteBySummaryPath(summaryPath).status, 'synced');
  assert.ok(!fs.existsSync(oldCopy));
  assert.ok(fs.existsSync(newCopy));
});

test('a rename that failed altogether leaves no orphan when no note is left', async (t) => {
  const h = harness();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  const { summaryPath, oldCopy } = failRename(t, h);
  fs.unlinkSync(summaryPath);
  await h.eng.reconcileOnLaunch();
  assert.ok(!fs.existsSync(oldCopy));
});

test('a leftover stays queued when the drive goes away while it is looked at', (t) => {
  const h = harness();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  const { summaryPath, blocked } = renameWithBlockedUnlink(t, h);
  const readFileSync = fs.readFileSync;
  let plugIn;
  const read = t.mock.method(fs, 'readFileSync', (p, ...rest) => {
    if (p === blocked && !plugIn) plugIn = unplugVault(t, h);
    return readFileSync(p, ...rest);
  });
  h.eng.syncNoteBySummaryPath(summaryPath);
  read.mock.restore();
  plugIn();
  h.eng.syncNoteBySummaryPath(summaryPath);
  assert.ok(!fs.existsSync(blocked), 'removed once the drive is back');
});

test('a leftover that was deleted is not queued any more when the drive goes away right after', (t) => {
  const h = harness();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  const { summaryPath, blocked } = renameWithBlockedUnlink(t, h);
  const original = fs.readFileSync(blocked, 'utf8');
  const unlinkSync = fs.unlinkSync;
  let plugIn;
  const unlink = t.mock.method(fs, 'unlinkSync', (p) => {
    unlinkSync(p);
    if (p === blocked) plugIn = unplugVault(t, h);
  });
  h.eng.syncNoteBySummaryPath(summaryPath);
  unlink.mock.restore();
  plugIn();
  fs.writeFileSync(blocked, original); // from a backup
  h.eng.syncNoteBySummaryPath(summaryPath);
  assert.ok(fs.existsSync(blocked));
});

for (const [name, drop] of Object.entries({
  deleted: (h) => h.eng.removeNoteBySummaryPath('n1'),
  'found gone at launch': (h) => {
    fs.unlinkSync(path.join(h.output, 'n1_summary.md'));
    return h.eng.reconcileOnLaunch();
  },
})) {
  test(`a note ${name} while the drive is not connected cancels no pending delete`, async (t) => {
    const h = harness();
    t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
    const { oldCopy } = failRename(t, h);
    h.writeNote('n2', NOTE.replace('Acme Q3 Planning', 'Second Note'));
    const plugIn = unplugVault(t, h);
    await drop(h);
    plugIn();
    syncOtherNote(h);
    assert.ok(!fs.existsSync(oldCopy));
  });

  // The note may never have been exported to that vault, or it is only out of
  // reach because it lives on the same drive.
  test(`a note ${name} while the drive is not connected queues nothing there`, async (t) => {
    const h = harness();
    t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
    h.writeNote('n1', NOTE);
    h.writeNote('n2', NOTE.replace('Acme Q3 Planning', 'Second Note'));
    h.eng.syncNoteBySummaryPath(path.join(h.output, 'n1_summary.md'));
    const other = path.join(h.root, 'other-vault');
    fs.cpSync(h.vault, other, { recursive: true });
    h.eng.setCachedConfig({ enabled: true, vaultPath: other });
    const plugIn = unplugVault(t, { ...h, vault: other });
    await drop(h);
    plugIn();
    syncOtherNote(h);
    assert.ok(fs.existsSync(path.join(other, 'Sales', '2026-07-15 Acme Q3 Planning.md')));
  });
}

test('a rename while the drive is not connected keeps the old copy until it can go through', (t) => {
  const h = harness();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  const { summaryPath, oldCopy, newCopy } = failRename(t, h);
  h.eng.syncNoteBySummaryPath(summaryPath);
  h.writeNote('n1', NOTE);
  const plugIn = unplugVault(t, h);
  assert.equal(h.eng.syncNoteBySummaryPath(summaryPath).status, 'error');
  plugIn();
  syncOtherNote(h);
  assert.ok(fs.existsSync(newCopy), 'the note is not missing from the vault meanwhile');
  assert.equal(h.eng.syncNoteBySummaryPath(summaryPath).status, 'synced');
  assert.ok(!fs.existsSync(newCopy));
  assert.ok(fs.existsSync(oldCopy));
});

test('a damaged index entry does not cancel the pending delete for its path', (t) => {
  const h = harness();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  const { oldCopy } = failRename(t, h);
  const idx = h.eng.loadIndex();
  delete idx.notes.n1.lastWrittenHash;
  h.eng.saveIndex(idx);
  const read = blockRead(t, oldCopy);
  h.eng.removeNoteBySummaryPath('n1');
  read.mock.restore();
  syncOtherNote(h);
  assert.ok(!fs.existsSync(oldCopy));
});

for (const [name, finish] of Object.entries({
  'the rename went through': (h, p) => h.eng.syncNoteBySummaryPath(p),
  'the note was deleted': (h) => h.eng.removeNoteBySummaryPath('n1'),
  'a sync that had nothing to do': (h) => h.eng.syncNoteBySummaryPath(path.join(h.output, 'gone_summary.md')),
  'a delete that had nothing to do': (h) => h.eng.removeNoteBySummaryPath('gone'),
})) {
  test(`a copy restored after ${name} is not deleted again`, (t) => {
    const h = harness();
    t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
    const { summaryPath, oldCopy, original } = failRename(t, h);
    finish(h, summaryPath);
    assert.ok(!fs.existsSync(oldCopy));
    fs.mkdirSync(path.dirname(oldCopy), { recursive: true });
    fs.writeFileSync(oldCopy, original); // from a backup
    syncOtherNote(h);
    assert.ok(fs.existsSync(oldCopy));
  });
}

for (const [name, act] of Object.entries({
  'its note was synced': (h, p) => h.eng.syncNoteBySummaryPath(p),
  'its note was deleted': (h) => h.eng.removeNoteBySummaryPath('n1'),
})) {
  test(`an earlier version restored after an edit is not deleted once ${name}`, (t) => {
    const h = harness();
    t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
    const { summaryPath, oldCopy, original } = failRename(t, h);
    fs.writeFileSync(oldCopy, 'MY OWN OBSIDIAN EDIT');
    assert.equal(act(h, summaryPath).status, 'conflict');
    fs.writeFileSync(oldCopy, original);
    syncOtherNote(h);
    assert.equal(fs.readFileSync(oldCopy, 'utf8'), original);
  });
}

test('a file saved while its update waits out a lock is kept', (t) => {
  const h = harness();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  const summaryPath = path.join(h.output, 'n1_summary.md');
  h.writeNote('n1', NOTE);
  h.eng.syncNoteBySummaryPath(summaryPath);
  const target = path.join(h.vault, 'Sales', '2026-07-15 Acme Q3 Planning.md');
  h.writeNote('n1', NOTE.replace('Friday', 'Thursday'));
  const renameSync = fs.renameSync;
  let attempts = 0;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to !== target) return renameSync(from, to);
    attempts += 1;
    if (attempts > 1) return renameSync(from, to);
    fs.writeFileSync(target, 'MY OWN OBSIDIAN EDIT');
    throw Object.assign(new Error('locked'), { code: 'EBUSY' });
  });
  assert.equal(h.eng.syncNoteBySummaryPath(summaryPath).status, 'conflict');
  assert.equal(fs.readFileSync(target, 'utf8'), 'MY OWN OBSIDIAN EDIT');
  assert.deepEqual(fs.readdirSync(path.dirname(target)), [path.basename(target)], 'no temp file left');
});

test('a file that turns up at the new path during a rename is kept', (t) => {
  const h = harness();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  const summaryPath = path.join(h.output, 'n1_summary.md');
  h.writeNote('n1', NOTE);
  h.eng.syncNoteBySummaryPath(summaryPath);
  const oldCopy = path.join(h.vault, 'Sales', '2026-07-15 Acme Q3 Planning.md');
  const newCopy = path.join(h.vault, 'Sales', '2026-07-15 Acme Renamed.md');
  const original = fs.readFileSync(oldCopy, 'utf8');
  // Not there yet when the name is picked, there when the copy is written.
  const existsSync = fs.existsSync;
  const exists = t.mock.method(fs, 'existsSync', (p) => p !== newCopy && existsSync(p));
  fs.writeFileSync(newCopy, original);
  h.writeNote('n1', NOTE.replace('Acme Q3 Planning', 'Acme Renamed'));
  assert.equal(h.eng.syncNoteBySummaryPath(summaryPath).status, 'conflict');
  exists.mock.restore();
  assert.equal(h.eng.syncNoteBySummaryPath(summaryPath).status, 'synced', 'under another name');
  assert.equal(fs.readFileSync(newCopy, 'utf8'), original);
});

test('a leftover that stays locked is tried once per sync, without waiting', (t) => {
  const h = harness();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  const { summaryPath, blocked } = renameWithBlockedUnlink(t, h);
  const unlink = t.mock.method(fs, 'unlinkSync', () => {
    throw Object.assign(new Error('locked'), { code: 'EBUSY' });
  });
  h.eng.syncNoteBySummaryPath(summaryPath);
  assert.equal(unlink.mock.callCount(), 1);
  unlink.mock.restore();
  h.eng.syncNoteBySummaryPath(summaryPath);
  assert.ok(!fs.existsSync(blocked), 'gone once the lock is');
});

test('a vault copy that cannot be read is not overwritten on a guess', (t) => {
  const h = harness();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  const summaryPath = path.join(h.output, 'n1_summary.md');
  h.writeNote('n1', NOTE);
  h.eng.syncNoteBySummaryPath(summaryPath);
  const target = path.join(h.vault, 'Sales', '2026-07-15 Acme Q3 Planning.md');
  fs.writeFileSync(target, 'MY OWN OBSIDIAN EDIT');
  h.writeNote('n1', NOTE.replace('Friday', 'Thursday'));

  const read = blockRead(t, target);
  assert.equal(h.eng.syncNoteBySummaryPath(summaryPath).status, 'error');
  read.mock.restore();
  assert.equal(fs.readFileSync(target, 'utf8'), 'MY OWN OBSIDIAN EDIT');
  assert.equal(h.eng.listFailures().length, 1, 'reported, not silent');

  assert.equal(h.eng.syncNoteBySummaryPath(summaryPath).status, 'conflict');
  assert.equal(fs.readFileSync(target, 'utf8'), 'MY OWN OBSIDIAN EDIT');
});

// Every path that deletes a vault copy: a rename, a deleted note, a note found
// gone at launch, and a delete that was still pending.
const DELETES = {
  rename: (h) => {
    h.writeNote('n1', NOTE.replace('Acme Q3 Planning', 'Acme Renamed'));
    h.eng.syncNoteBySummaryPath(path.join(h.output, 'n1_summary.md'));
  },
  remove: (h) => h.eng.removeNoteBySummaryPath('n1'),
  reconcile: (h) => {
    h.writeNote('n2', NOTE.replace('Acme Q3 Planning', 'Second Note'));
    fs.unlinkSync(path.join(h.output, 'n1_summary.md'));
    return h.eng.reconcileOnLaunch();
  },
  pending: (h) => {
    const idx = h.eng.loadIndex();
    const { vaultRelPath, lastWrittenHash } = idx.notes.n1;
    idx.pendingDeletes = [{ vaultPath: h.vault, vaultRelPath, lastWrittenHash }];
    idx.notes = {};
    h.eng.saveIndex(idx);
    h.writeNote('n2', NOTE.replace('Acme Q3 Planning', 'Second Note'));
    h.eng.syncNoteBySummaryPath(path.join(h.output, 'n2_summary.md'));
  },
};

for (const [name, act] of Object.entries(DELETES)) {
  test(`${name}: a file saved while its delete waits out a lock is kept`, async (t) => {
    const h = harness();
    t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
    h.writeNote('n1', NOTE);
    h.eng.syncNoteBySummaryPath(path.join(h.output, 'n1_summary.md'));
    const target = path.join(h.vault, 'Sales', '2026-07-15 Acme Q3 Planning.md');
    const unlinkSync = fs.unlinkSync;
    let attempts = 0;
    t.mock.method(fs, 'unlinkSync', (p) => {
      if (p !== target) return unlinkSync(p);
      attempts += 1;
      if (attempts > 1) return unlinkSync(p);
      fs.writeFileSync(target, 'MY OWN OBSIDIAN EDIT');
      throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    });
    await act(h);
    h.writeNote('n3', NOTE.replace('Acme Q3 Planning', 'Third Note'));
    h.eng.syncNoteBySummaryPath(path.join(h.output, 'n3_summary.md'));
    assert.equal(attempts, 1, 'the retry looked at the file again');
    assert.equal(fs.readFileSync(target, 'utf8'), 'MY OWN OBSIDIAN EDIT');
    assert.deepEqual(h.eng.loadIndex().pendingDeletes, []);
  });

  test(`${name}: a file that cannot be read is not deleted on a guess`, async (t) => {
    const h = harness();
    t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
    h.writeNote('n1', NOTE);
    h.eng.syncNoteBySummaryPath(path.join(h.output, 'n1_summary.md'));
    const target = path.join(h.vault, 'Sales', '2026-07-15 Acme Q3 Planning.md');
    fs.writeFileSync(target, 'MY OWN OBSIDIAN EDIT');
    const read = blockRead(t, target);
    await act(h);
    read.mock.restore();
    assert.equal(fs.readFileSync(target, 'utf8'), 'MY OWN OBSIDIAN EDIT');
    assert.equal(h.eng.loadIndex().pendingDeletes.length, 1, 'looked at again later');

    h.writeNote('n3', NOTE.replace('Acme Q3 Planning', 'Third Note'));
    h.eng.syncNoteBySummaryPath(path.join(h.output, 'n3_summary.md'));
    assert.equal(fs.readFileSync(target, 'utf8'), 'MY OWN OBSIDIAN EDIT');
    assert.deepEqual(h.eng.loadIndex().pendingDeletes, [], 'readable again: it is the user\'s');
  });
}

test('the earlier stale list, which names no vault, deletes nothing', (t) => {
  const h = harness();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  const own = path.join(h.vault, 'own.md');
  fs.writeFileSync(own, 'mine');
  fs.writeFileSync(path.join(h.dataDir, '.obsidian-sync-state.json'), JSON.stringify({
    version: 1, notes: {}, conflicts: {}, failures: {}, failureVaultPath: h.vault, stale: ['own.md'],
  }));
  h.writeNote('n1', NOTE);
  h.createEngine().syncNoteBySummaryPath(path.join(h.output, 'n1_summary.md'));
  assert.equal(fs.readFileSync(own, 'utf8'), 'mine');
});

test('first sync never clobbers a pre-existing untracked vault file (H1)', () => {
  const h = harness();
  const existing = path.join(h.vault, 'Sales', '2026-07-15 Acme Q3 Planning.md');
  fs.mkdirSync(path.dirname(existing), { recursive: true });
  fs.writeFileSync(existing, 'MY HAND-WRITTEN OBSIDIAN NOTE');
  h.writeNote('n1', NOTE);
  const r = h.eng.syncNoteBySummaryPath(path.join(h.output, 'n1_summary.md'));
  assert.equal(r.status, 'synced');
  assert.equal(fs.readFileSync(existing, 'utf8'), 'MY HAND-WRITTEN OBSIDIAN NOTE', 'user file untouched');
  assert.ok(fs.existsSync(path.join(h.vault, 'Sales', '2026-07-15 Acme Q3 Planning (n1).md')),
    'mirror written to a free, stem-suffixed name');
  fs.rmSync(h.root, { recursive: true, force: true });
});

// --- failure persistence (#602) -------------------------------------------

// Make the vault unwritable portably: replace the vault dir with a regular
// file, so mkdir/write inside it fails with ENOTDIR on every platform.
function breakVault(h) {
  fs.rmSync(h.vault, { recursive: true, force: true });
  fs.writeFileSync(h.vault, 'not a directory');
}
function fixVault(h) {
  fs.rmSync(h.vault, { force: true });
  fs.mkdirSync(h.vault, { recursive: true });
}

test('a sync error is recorded with a short reason and timestamp, then cleared by a later success', () => {
  const h = harness();
  h.writeNote('n1', NOTE);
  const p = path.join(h.output, 'n1_summary.md');
  breakVault(h);
  assert.equal(h.eng.syncNoteBySummaryPath(p).status, 'error');
  const f = h.eng.loadIndex().failures.n1;
  assert.ok(f, 'failure recorded');
  assert.match(f.code, /^[A-Z_]+$/, 'short error code, not a path or message');
  assert.ok(!Number.isNaN(Date.parse(f.at)), 'ISO timestamp');
  fixVault(h);
  assert.equal(h.eng.syncNoteBySummaryPath(p).status, 'synced');
  assert.equal(h.eng.loadIndex().failures.n1, undefined, 'cleared on success');
  fs.rmSync(h.root, { recursive: true, force: true });
});

test('a delete in one storage location leaves the copy of a same-named note in another', () => {
  const h = harness();
  h.writeNote('n1', NOTE);
  const p = path.join(h.output, 'n1_summary.md');
  h.eng.syncNoteBySummaryPath(p);
  const elsewhere = path.join(h.root, 'elsewhere', 'output');
  fs.mkdirSync(elsewhere, { recursive: true });
  const other = path.join(elsewhere, 'n1_summary.md');
  fs.writeFileSync(other, NOTE);
  const copy = path.join(h.vault, h.eng.loadIndex().notes.n1.vaultRelPath);
  assert.equal(h.eng.removeNoteBySummaryPath(other).status, 'absent');
  assert.ok(fs.existsSync(copy));
  assert.ok(h.eng.loadIndex().notes.n1);
  assert.equal(h.eng.removeNoteBySummaryPath(p).status, 'removed');
  assert.equal(fs.existsSync(copy), false);
  fs.rmSync(h.root, { recursive: true, force: true });
});

test('a successful remove clears the recorded failure of that note', () => {
  const h = harness();
  h.writeNote('n1', NOTE);
  const p = path.join(h.output, 'n1_summary.md');
  h.eng.syncNoteBySummaryPath(p);
  const idx = h.eng.loadIndex();
  idx.failures.n1 = { code: 'EACCES', at: new Date().toISOString() };
  h.eng.saveIndex(idx);
  assert.equal(h.eng.removeNoteBySummaryPath(p).status, 'removed');
  assert.equal(h.eng.loadIndex().failures.n1, undefined);
  fs.rmSync(h.root, { recursive: true, force: true });
});

test('disabled and skipped results record no failure', () => {
  const h = harness();
  h.writeNote('n1', NOTE);
  const p = path.join(h.output, 'n1_summary.md');
  h.eng.setCachedConfig({ enabled: false, vaultPath: h.vault });
  assert.equal(h.eng.syncNoteBySummaryPath(p).status, 'disabled');
  h.eng.setCachedConfig({ enabled: true, vaultPath: h.vault });
  assert.equal(h.eng.syncNoteBySummaryPath(path.join(h.output, 'x.txt')).status, 'skipped');
  assert.equal(h.eng.syncNoteBySummaryPath(path.join(h.output, 'gone_summary.md')).status, 'skipped');
  assert.deepEqual(h.eng.loadIndex().failures, {});
  fs.rmSync(h.root, { recursive: true, force: true });
});

test('the failure list is bounded to the 50 most recent', () => {
  const h = harness();
  breakVault(h);
  for (let i = 0; i < 55; i += 1) {
    const stem = `n${String(i).padStart(2, '0')}`;
    h.writeNote(stem, NOTE);
    assert.equal(h.eng.syncNoteBySummaryPath(path.join(h.output, `${stem}_summary.md`)).status, 'error');
  }
  const failures = h.eng.loadIndex().failures;
  assert.equal(Object.keys(failures).length, 50);
  assert.ok(failures.n54, 'newest kept');
  fs.rmSync(h.root, { recursive: true, force: true });
});

test('the renderer view of failures carries reason and time only, and is empty while sync is off', () => {
  const h = harness();
  h.writeNote('n1', NOTE);
  breakVault(h);
  h.eng.syncNoteBySummaryPath(path.join(h.output, 'n1_summary.md'));
  const list = h.eng.listFailures();
  assert.equal(list.length, 1);
  assert.deepEqual(Object.keys(list[0]).sort(), ['at', 'code']);
  const cfg = h.eng.getCachedConfig();
  h.eng.setCachedConfig({ enabled: false, vaultPath: cfg.vaultPath });
  assert.deepEqual(h.eng.listFailures(), []);
  assert.equal(Object.keys(h.eng.loadIndex().failures).length, 1, 'disabling preserves retry state');
  assert.equal(h.createEngine().listFailures().length, 1, 'same-vault errors survive disabled state');
  h.eng.setCachedConfig({ enabled: true, vaultPath: '' });
  assert.deepEqual(h.eng.listFailures(), [], 'also hidden without a vault');
  fs.rmSync(h.root, { recursive: true, force: true });
});

test('a failure does not outlive its note, its vault, or a damaged index', () => {
  const h = harness();
  h.writeNote('n1', NOTE);
  const p = path.join(h.output, 'n1_summary.md');
  breakVault(h);
  h.eng.syncNoteBySummaryPath(p); // first export fails: failure, no index entry
  assert.equal(h.eng.removeNoteBySummaryPath(p).status, 'absent');
  assert.equal(h.eng.loadIndex().failures.n1, undefined, 'cleared when the note is deleted');

  const idx = h.eng.loadIndex();
  idx.failures.gone = { code: 'EACCES', at: null }; // damaged record
  h.eng.saveIndex(idx);
  assert.equal(h.eng.syncNoteBySummaryPath(p).status, 'error', 'a damaged record does not make recording throw');

  const cfg = h.eng.getCachedConfig();
  h.eng.setCachedConfig({ enabled: true, vaultPath: `${cfg.vaultPath}-other` });
  assert.deepEqual(h.eng.loadIndex().failures, {}, 'cleared when the vault changes');
  fs.rmSync(h.root, { recursive: true, force: true });
});

test('a conflict replaces the earlier failure of the same note', (t) => {
  const h = harness();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  h.writeNote('n1', NOTE);
  const p = path.join(h.output, 'n1_summary.md');
  assert.equal(h.eng.syncNoteBySummaryPath(p).status, 'synced');
  const idx = h.eng.loadIndex();
  idx.failures.n1 = { code: 'EACCES', at: new Date().toISOString() };
  h.eng.saveIndex(idx);
  assert.equal(h.eng.listFailures().length, 1);

  // The vault works again, but the copy was edited in Obsidian meanwhile.
  fs.writeFileSync(path.join(h.vault, idx.notes.n1.vaultRelPath), 'synthetic external edit');
  h.writeNote('n1', `${NOTE}\nmore`);
  assert.equal(h.eng.syncNoteBySummaryPath(p).status, 'conflict');
  assert.ok(h.eng.loadIndex().conflicts.n1, 'the conflict is what the user is told');
  assert.deepEqual(h.eng.listFailures(), [], 'not a write error that no sync can clear any more');
});

test('failures survive a restart for the same vault and clear after a successful retry', async (t) => {
  const h = harness();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  h.writeNote('n1', NOTE);
  breakVault(h);
  assert.equal(h.eng.syncNoteBySummaryPath(path.join(h.output, 'n1_summary.md')).status, 'error');
  const failures = h.eng.listFailures();

  const restarted = h.createEngine();
  assert.deepEqual(restarted.listFailures(), failures);
  fixVault(h);
  await restarted.reconcileOnLaunch();
  assert.deepEqual(restarted.listFailures(), []);
  assert.ok(restarted.loadIndex().notes.n1);
  assert.deepEqual(h.createEngine().listFailures(), [], 'retry persisted the cleared state');
});

test('a vault change while closed drops failures even when both vaults have the same basename', (t) => {
  const h = harness();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  h.writeNote('n1', NOTE);
  breakVault(h);
  h.eng.syncNoteBySummaryPath(path.join(h.output, 'n1_summary.md'));
  assert.equal(h.eng.listFailures().length, 1);

  const otherVault = path.join(h.root, 'other', path.basename(h.vault));
  fs.mkdirSync(otherVault, { recursive: true });
  const restarted = h.createEngine(otherVault);
  assert.deepEqual(restarted.listFailures(), [], 'old vault failures are not actionable here');
  assert.deepEqual(restarted.loadIndex().failures, {});
  assert.deepEqual(h.createEngine().listFailures(), [], 'switching back cannot resurrect stale failures');
});

test('legacy failures without a vault identity are discarded without resetting note or conflict protection', (t) => {
  const h = harness();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  h.writeNote('n1', NOTE);
  const summaryPath = path.join(h.output, 'n1_summary.md');
  h.eng.syncNoteBySummaryPath(summaryPath);
  const idx = h.eng.loadIndex();
  const vaultFile = path.join(h.vault, idx.notes.n1.vaultRelPath);
  fs.writeFileSync(vaultFile, 'synthetic external edit');
  assert.equal(h.eng.syncNoteBySummaryPath(summaryPath).status, 'conflict');
  const legacy = h.eng.loadIndex();
  delete legacy.failureVaultPath;
  legacy.failures.n1 = { message: 'EACCES', at: '2026-11-15T10:00:00.000Z' };
  fs.writeFileSync(path.join(h.dataDir, '.obsidian-sync-state.json'), JSON.stringify(legacy));

  const restarted = h.createEngine();
  assert.deepEqual(restarted.loadIndex().failures, {});
  assert.deepEqual(restarted.loadIndex().notes, legacy.notes);
  assert.deepEqual(restarted.loadIndex().conflicts, legacy.conflicts);
  assert.equal(restarted.removeNoteBySummaryPath(summaryPath).status, 'conflict');
  assert.equal(fs.readFileSync(vaultFile, 'utf8'), 'synthetic external edit');
});

for (const complete of [true, false]) {
  test(`a ${complete ? 'complete' : 'failed'} empty scan ${complete ? 'clears' : 'preserves'} failures and preserves indexed vault files`, async (t) => {
    const h = harness();
    t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
    h.writeNote('n1', NOTE);
    const summaryPath = path.join(h.output, 'n1_summary.md');
    h.eng.syncNoteBySummaryPath(summaryPath);
    const idx = h.eng.loadIndex();
    idx.failures.n1 = { code: 'EACCES', at: new Date().toISOString() };
    idx.failures.unindexed = { code: 'EACCES', at: new Date().toISOString() };
    h.eng.saveIndex(idx);
    const vaultFile = path.join(h.vault, idx.notes.n1.vaultRelPath);
    const contents = fs.readFileSync(vaultFile, 'utf8');
    fs.unlinkSync(summaryPath);
    if (!complete) {
      const readdir = fs.readdirSync;
      t.mock.method(fs, 'readdirSync', (dir, ...args) => {
        if (dir === h.output) throw Object.assign(new Error('synthetic scan failure'), { code: 'EIO' });
        return readdir(dir, ...args);
      });
    }

    await h.createEngine().reconcileOnLaunch();
    assert.deepEqual(h.eng.loadIndex().failures, complete ? {} : idx.failures);
    assert.deepEqual(h.eng.loadIndex().notes, idx.notes, 'empty scans never authorize vault deletes');
    assert.equal(fs.readFileSync(vaultFile, 'utf8'), contents);
  });
}

test('a partial scan preserves failures and indexed files from an unreadable base', async (t) => {
  const h = harness();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  h.writeNote('n1', NOTE);
  h.eng.syncNoteBySummaryPath(path.join(h.output, 'n1_summary.md'));
  const idx = h.eng.loadIndex();
  idx.failures.n1 = { code: 'EACCES', at: new Date().toISOString() };
  h.eng.saveIndex(idx);
  const vaultFile = path.join(h.vault, idx.notes.n1.vaultRelPath);
  const contents = fs.readFileSync(vaultFile, 'utf8');
  const otherBase = path.join(h.root, 'other-base');
  fs.mkdirSync(path.join(otherBase, 'output'), { recursive: true });
  fs.writeFileSync(path.join(otherBase, 'output', 'n2_summary.md'), NOTE);
  const readdir = fs.readdirSync;
  t.mock.method(fs, 'readdirSync', (dir, ...args) => {
    if (dir === h.output) throw Object.assign(new Error('synthetic scan failure'), { code: 'EIO' });
    return readdir(dir, ...args);
  });

  const restarted = h.createEngine(h.vault, { getAllowedBaseDirs: () => [h.dataDir, otherBase] });
  await restarted.reconcileOnLaunch();
  assert.deepEqual(restarted.loadIndex().failures, idx.failures);
  assert.deepEqual(restarted.loadIndex().notes.n1, idx.notes.n1);
  assert.equal(fs.readFileSync(vaultFile, 'utf8'), contents);
  assert.ok(restarted.loadIndex().notes.n2, 'readable notes still sync');
});

// Notes in the default folder and in a chosen storage folder on a drive, all
// exported. `launch` is a start of the app that scans the given base folders.
async function twoStorageFolders(t) {
  const h = harness();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  const drive = path.join(h.root, 'drive');
  const driveOutput = path.join(drive, 'output');
  fs.mkdirSync(driveOutput, { recursive: true });
  h.writeNote('n1', NOTE);
  for (const stem of ['d1', 'd2']) {
    fs.writeFileSync(path.join(driveOutput, `${stem}_summary.md`),
      NOTE.replace('Acme Q3 Planning', `Drive ${stem}`));
  }
  const launch = async (bases = [h.dataDir, drive]) => {
    const engine = h.createEngine(h.vault, { getAllowedBaseDirs: () => bases });
    await engine.reconcileOnLaunch();
    return engine;
  };
  const copies = () => fs.readdirSync(path.join(h.vault, 'Sales')).sort();
  const all = [
    '2026-07-15 Acme Q3 Planning.md', '2026-07-15 Drive d1.md', '2026-07-15 Drive d2.md',
  ];
  await launch();
  assert.deepEqual(copies(), all);
  return { ...h, drive, driveOutput, launch, copies, all };
}

test('a launch without the drive the notes are on keeps their vault copies', async (t) => {
  const s = await twoStorageFolders(t);
  const away = path.join(s.root, 'away');
  fs.renameSync(s.drive, away);
  await s.launch();
  assert.deepEqual(s.copies(), s.all, 'folder missing');
  // A mount point that stays, or folders the backend created there again.
  fs.mkdirSync(s.driveOutput, { recursive: true });
  await s.launch();
  assert.deepEqual(s.copies(), s.all, 'folder empty');
  await s.launch([s.dataDir]);
  assert.deepEqual(s.copies(), s.all, 'storage folder not known');

  fs.rmSync(s.drive, { recursive: true });
  fs.renameSync(away, s.drive);
  fs.unlinkSync(path.join(s.driveOutput, 'd1_summary.md'));
  await s.launch();
  assert.deepEqual(s.copies(), [s.all[0], s.all[2]], 'a note deleted from the drive still goes');
});

test('a note that moved to another storage folder is looked for there', async (t) => {
  const s = await twoStorageFolders(t);
  fs.renameSync(path.join(s.driveOutput, 'd1_summary.md'), path.join(s.output, 'd1_summary.md'));
  await s.launch();
  assert.deepEqual(s.copies(), s.all);
  fs.renameSync(s.drive, path.join(s.root, 'away'));
  fs.unlinkSync(path.join(s.output, 'd1_summary.md'));
  await s.launch();
  assert.deepEqual(s.copies(), [s.all[0], s.all[2]]);
});

test('a move is noticed at launch even if the note cannot be synced then', async (t) => {
  const s = await twoStorageFolders(t);
  fs.renameSync(path.join(s.output, 'n1_summary.md'), path.join(s.driveOutput, 'n1_summary.md'));
  fs.writeFileSync(path.join(s.output, 'n2_summary.md'), NOTE.replace('Acme Q3 Planning', 'Other'));
  const vaultAway = path.join(s.root, 'vault-away');
  fs.renameSync(s.vault, vaultAway);
  fs.writeFileSync(s.vault, 'not a folder');
  await s.launch();
  fs.unlinkSync(s.vault);
  fs.renameSync(vaultAway, s.vault);
  fs.renameSync(s.drive, path.join(s.root, 'away'));
  await s.launch();
  assert.deepEqual(s.copies(), [...s.all, '2026-07-15 Other.md']);
});

test('a note reached through a link to its folder is cleaned up like any other', async (t) => {
  const s = await twoStorageFolders(t);
  const link = path.join(s.root, 'link');
  fs.symlinkSync(s.drive, link, 'junction');
  await s.launch([s.dataDir, link]);
  fs.unlinkSync(link);
  fs.unlinkSync(path.join(s.driveOutput, 'd1_summary.md'));
  await s.launch();
  assert.deepEqual(s.copies(), [s.all[0], s.all[2]]);
});

test('an index entry that does not name the folder of its note yet deletes nothing', async (t) => {
  const s = await twoStorageFolders(t);
  const idx = s.eng.loadIndex();
  for (const entry of Object.values(idx.notes)) delete entry.sourceDir;
  s.eng.saveIndex(idx);
  fs.unlinkSync(path.join(s.driveOutput, 'd1_summary.md'));
  const { notes } = (await s.launch()).loadIndex();
  assert.deepEqual(s.copies(), s.all);
  assert.equal(notes.d1.sourceDir, undefined);
  assert.equal(notes.d2.sourceDir, fs.realpathSync.native(s.driveOutput), 'added for a note that is still there');
});

// One exported note whose vault copy was then changed in Obsidian, and the
// conflict the next sync reports. `trashed` holds what went to the trash.
function editedCopy(t, trashItem, { title = 'Acme Q3 Planning', ...overrides } = {}) {
  const h = harness();
  t.after(() => fs.rmSync(h.root, { recursive: true, force: true }));
  const trashed = [];
  const eng = h.createEngine(h.vault, {
    trashItem: trashItem || (async (file) => {
      trashed.push(fs.readFileSync(file, 'utf8'));
      fs.unlinkSync(file);
    }),
    ...overrides,
  });
  const note = NOTE.replace('Acme Q3 Planning', title);
  const copy = path.join(h.vault, 'Sales', `2026-07-15 ${title}.md`);
  const syncNote = (stem) =>
    eng.syncNoteBySummaryPath(path.join(h.output, `${stem}_summary.md`)).status;
  const sync = () => syncNote('n1');
  h.writeNote('n1', note);
  assert.equal(sync(), 'synced');
  const written = fs.readFileSync(copy, 'utf8');
  fs.writeFileSync(copy, 'my edit');
  h.writeNote('n1', note.replace('Friday', 'Thursday'));
  assert.equal(sync(), 'conflict');
  // Agrees to what the list shows at this moment.
  const replace = () => eng.replaceEditedCopy('n1', eng.listConflicts().n1?.path);
  return { ...h, eng, trashed, copy, written, syncNote, sync, replace };
}

test("choosing Steno's version writes the note and moves the edited copy to the trash", async (t) => {
  const s = editedCopy(t);
  assert.deepEqual(await s.replace(), { status: 'synced' });
  assert.match(fs.readFileSync(s.copy, 'utf8'), /pricing page Thursday/);
  assert.deepEqual(s.trashed, ['my edit']);
  assert.deepEqual(s.eng.loadIndex().conflicts, {});

  s.writeNote('n1', NOTE);
  assert.equal(s.sync(), 'synced', 'later changes arrive again');
  assert.match(fs.readFileSync(s.copy, 'utf8'), /pricing page Friday/);
});

test("choosing Steno's version of a renamed note leaves only the new file", async (t) => {
  const s = editedCopy(t);
  s.writeNote('n1', NOTE.replace('Acme Q3 Planning', 'Acme Q4'));
  assert.equal(s.sync(), 'conflict');
  assert.deepEqual(await s.replace(), { status: 'synced' });
  assert.deepEqual(fs.readdirSync(path.dirname(s.copy)), ['2026-07-15 Acme Q4.md']);
  assert.deepEqual(s.trashed, ['my edit']);
});

test('an edited copy that cannot go to the trash stays as it is', async (t) => {
  const s = editedCopy(t, async () => { throw new Error('no trash here'); });
  assert.deepEqual(await s.replace(), { status: 'error' });
  assert.equal(fs.readFileSync(s.copy, 'utf8'), 'my edit');
  assert.ok(s.eng.loadIndex().conflicts.n1, 'and stays a conflict');
});

test("choosing Steno's version touches nothing without a conflict, a note, a vault or the sync", async (t) => {
  const s = editedCopy(t);
  assert.deepEqual(await s.eng.replaceEditedCopy('other', s.copy), { status: 'skipped' });
  s.eng.setCachedConfig({ enabled: false, vaultPath: s.vault });
  assert.deepEqual(await s.replace(), { status: 'disabled' });
  s.eng.setCachedConfig({ enabled: true, vaultPath: s.vault });

  const away = `${s.vault}-away`;
  fs.renameSync(s.vault, away);
  assert.deepEqual(await s.replace(), { status: 'error' });
  assert.equal(fs.existsSync(s.vault), false, 'no new folder where the vault was');
  fs.renameSync(away, s.vault);

  fs.unlinkSync(path.join(s.output, 'n1_summary.md'));
  assert.deepEqual(await s.replace(), { status: 'skipped' });
  assert.equal(fs.readFileSync(s.copy, 'utf8'), 'my edit');
  assert.deepEqual(s.trashed, []);
});

test('only the file the user was asked about goes to the trash', async (t) => {
  const s = editedCopy(t);
  s.writeNote('n1', NOTE.replace('Acme Q3 Planning', 'Acme Q4'));

  // Another vault is chosen while the question is open; it has a file of the
  // user's own under the same name.
  const other = path.join(s.root, 'other');
  const own = path.join(other, 'Sales', path.basename(s.copy));
  fs.mkdirSync(path.dirname(own), { recursive: true });
  fs.writeFileSync(own, 'not a note of Steno');
  s.eng.setCachedConfig({ enabled: true, vaultPath: other });
  assert.deepEqual(Object.keys(s.eng.listConflicts()), [], 'it belongs to the first vault');
  for (const file of [s.copy, own]) {
    assert.deepEqual(await s.eng.replaceEditedCopy('n1', file), { status: 'skipped' });
  }
  assert.equal(fs.readFileSync(own, 'utf8'), 'not a note of Steno');
  s.eng.setCachedConfig({ enabled: true, vaultPath: s.vault });

  // A folder where the file was.
  fs.unlinkSync(s.copy);
  fs.mkdirSync(s.copy);
  assert.equal(s.eng.listConflicts().n1.replaceable, false);
  assert.deepEqual(await s.replace(), { status: 'skipped' });
  assert.deepEqual(s.trashed, []);
});

test('a file of the user in another vault is not offered, a copy that Steno made there is', async (t) => {
  const s = editedCopy(t, undefined, { title: 'Weekly' });
  const other = path.join(s.root, 'other');
  const own = path.join(other, 'Sales', path.basename(s.copy));
  fs.mkdirSync(path.dirname(own), { recursive: true });
  fs.writeFileSync(own, '---\nsource: me\n---\n\nnot a note of Steno');
  fs.writeFileSync(s.copy, `${s.written.replaceAll('"', "'")}my edit`);
  const moveTo = (vaultPath) => {
    s.eng.setCachedConfig({ enabled: true, vaultPath });
    return s.sync();
  };
  assert.equal(moveTo(other), 'conflict');
  assert.equal(s.eng.listConflicts().n1.replaceable, false);
  assert.deepEqual(await s.replace(), { status: 'skipped' });
  assert.deepEqual(s.trashed, []);
  if (process.platform !== 'win32') { // needs a permission there
    fs.unlinkSync(own);
    fs.symlinkSync(s.copy, own);
    assert.equal(moveTo(other), 'conflict');
    assert.equal(s.eng.listConflicts().n1.replaceable, false, 'nor a link to a copy');
  }

  // Steno writes to the other vault once the name is free. Back in the first one,
  // only the text of the copy says that it is Steno's.
  fs.unlinkSync(own);
  assert.equal(moveTo(other), 'synced');
  assert.equal(moveTo(s.vault), 'conflict');
  assert.equal(s.eng.listConflicts().n1.replaceable, true);
  assert.deepEqual(await s.replace(), { status: 'synced' });
  assert.deepEqual(s.trashed, [`${s.written.replaceAll('"', "'")}my edit`]);

  // Nor one that turns up in this vault just as the note gets its name.
  const idx = s.eng.loadIndex();
  const vaultRelPath = path.join('Sales', '2026-07-15 Daily.md');
  fs.writeFileSync(path.join(s.vault, vaultRelPath), 'not a note of Steno');
  idx.conflicts.n1 = { vaultPath: s.vault, vaultRelPath, reason: 'external-edit' };
  s.eng.saveIndex(idx);
  assert.equal(s.eng.listConflicts().n1.replaceable, false);
});

test('of two notes with one stem, the one that Steno shows is written', async (t) => {
  const bases = [];
  const s = editedCopy(t, undefined, { getAllowedBaseDirs: () => bases });
  const storage = path.join(s.root, 'storage');
  bases.push(storage, s.dataDir);
  const twin = path.join(storage, 'output', 'n1_summary.md');
  fs.mkdirSync(path.dirname(twin), { recursive: true });
  fs.writeFileSync(twin, NOTE.replace('Friday', 'never'));
  const text = () => fs.readFileSync(s.copy, 'utf8');
  assert.deepEqual(await s.replace(), { status: 'synced' });
  assert.match(text(), /pricing page Thursday/);

  // Steno shows the other one as long as the drive of the first is away.
  fs.renameSync(s.output, `${s.output}-away`);
  await s.eng.reconcileOnLaunch();
  assert.match(text(), /pricing page never/);
  fs.writeFileSync(s.copy, 'my edit');
  await s.eng.reconcileOnLaunch();
  assert.deepEqual(await s.replace(), { status: 'synced' });
  assert.match(text(), /pricing page never/);
  fs.renameSync(`${s.output}-away`, s.output);
  await s.eng.reconcileOnLaunch();
  assert.match(text(), /pricing page Thursday/, 'and the first one again after that');
});

test('the edited copy of a deleted note is not offered', async (t) => {
  const s = editedCopy(t);
  const file = path.join(s.output, 'n1_summary.md');
  fs.unlinkSync(file);
  assert.equal(s.eng.removeNoteBySummaryPath(file).status, 'conflict');
  assert.equal(s.eng.listConflicts().n1.replaceable, false);
  assert.deepEqual(await s.replace(), { status: 'skipped' });
  assert.equal(fs.readFileSync(s.copy, 'utf8'), 'my edit');
});

test('a note Steno may not read does not reach the vault, not even as a trial', async (t) => {
  let allowed = true;
  const s = editedCopy(t, undefined, { validateSafeFilePath: () => allowed });
  allowed = false;
  assert.deepEqual(await s.replace(), { status: 'skipped' });
  assert.deepEqual(s.trashed, []);
});

test('another vault chosen while the copy goes to the trash is left alone', async (t) => {
  const s = editedCopy(t, async (file) => {
    fs.unlinkSync(file);
    s.eng.setCachedConfig({ enabled: true, vaultPath: other });
  });
  const other = path.join(s.root, 'other');
  fs.mkdirSync(other);
  assert.deepEqual(await s.replace(), { status: 'trashed' });
  assert.deepEqual(fs.readdirSync(other), []);
});

test('a conflict from an older version is offered once the sync has named its vault', async (t) => {
  const s = editedCopy(t);
  const idx = s.eng.loadIndex();
  delete idx.conflicts.n1.vaultPath;
  s.eng.saveIndex(idx);
  assert.deepEqual(Object.keys(s.eng.listConflicts()), []);
  await s.eng.reconcileOnLaunch();
  assert.equal(s.eng.listConflicts().n1.path, s.copy);
});

test('a damaged state offers nothing outside the vault, nor the vault itself', async (t) => {
  const s = editedCopy(t);
  const idx = s.eng.loadIndex();
  const bad = ['', '.', '..', '../data/folders.json', 'Sales/../..', 7, undefined];
  bad.forEach((vaultRelPath, i) => { idx.conflicts[`bad${i}`] = { ...idx.conflicts.n1, vaultRelPath }; });
  idx.conflicts.none = null;
  s.eng.saveIndex(idx);
  assert.deepEqual(Object.keys(s.eng.listConflicts()), ['n1']);
  assert.equal(s.eng.listConflicts().n1.path, s.copy);
  assert.deepEqual(await s.eng.replaceEditedCopy('bad0', s.vault), { status: 'skipped' });
  assert.equal(s.eng.listConflicts().toString, undefined, 'nor what no entry names');
  assert.deepEqual(s.trashed, []);
});

test('the edited copy stays if the note cannot be written, and a late failure is told apart', async (t) => {
  const s = editedCopy(t);
  // From an older version, which did not say in which vault the copy is.
  fs.writeFileSync(s.copy, `${s.written}my edit`);
  const idx = s.eng.loadIndex();
  delete idx.notes.n1.vaultPath;
  s.eng.saveIndex(idx);
  s.writeNote('n1', NOTE.replace(/^folders: .*$/m, 'folders: null'));
  assert.deepEqual(await s.replace(), { status: 'error' });
  assert.equal(fs.readFileSync(s.copy, 'utf8'), `${s.written}my edit`);
  s.writeNote('n1', NOTE);

  const failInVault = (name, pathArg) => {
    const real = fs[name];
    t.mock.method(fs, name, (...args) => {
      if (String(args[pathArg]).startsWith(s.vault)) {
        throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
      }
      return real(...args);
    });
  };
  failInVault('writeFileSync', 0);
  assert.deepEqual(await s.replace(), { status: 'error' }, 'full before anything went away');
  t.mock.restoreAll();

  // The same for the folder that the note belongs in by now.
  s.writeNote('n1', NOTE.replace(/^folders: .*$/m, 'folders: []'));
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (p, ...rest) => {
    if (path.dirname(String(p)) === s.vault) throw Object.assign(new Error('no'), { code: 'EACCES' });
    return write(p, ...rest);
  });
  assert.deepEqual(await s.replace(), { status: 'error' });
  t.mock.restoreAll();
  s.writeNote('n1', NOTE);
  assert.equal(fs.readFileSync(s.copy, 'utf8'), `${s.written}my edit`);

  // Something that looks at new files, such as a virus scanner, holds the trial.
  const remove = fs.rmSync;
  let held = 2;
  t.mock.method(fs, 'rmSync', (...args) => {
    if (held-- > 0) throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    remove(...args);
  });

  failInVault('renameSync', 1);
  assert.deepEqual(await s.replace(), { status: 'trashed' });
  t.mock.restoreAll();
  assert.ok(held < 0);
  assert.deepEqual(fs.readdirSync(path.dirname(s.copy)), [], 'nothing left over');
  assert.deepEqual(s.trashed, [`${s.written}my edit`]);
  assert.deepEqual(await s.replace(), { status: 'synced' }, 'the next attempt completes it');
});

test('a conflict goes away with its note and its file, even while the app is closed', async (t) => {
  const s = editedCopy(t);
  s.writeNote('n2', NOTE); // deletes need another note in the folder
  fs.unlinkSync(path.join(s.output, 'n1_summary.md'));
  await s.eng.reconcileOnLaunch();
  assert.equal(s.eng.listConflicts().n1.reason, 'external-edit-on-delete');
  fs.unlinkSync(s.copy);
  await s.eng.reconcileOnLaunch();
  assert.deepEqual(Object.keys(s.eng.listConflicts()), []);
});

// Makes `root` a drive that does not tell `One.md` from `one.md`, nor `ß` from `ss`,
// as on macOS. A name reaches the file that is there under any spelling of it.
function oneFilePerName(t, root) {
  const { readdirSync } = fs;
  const same = (name) => name.normalize('NFD').toLowerCase().toUpperCase();
  const asStored = (file) => {
    if (typeof file !== 'string' || !file.startsWith(root + path.sep)) return file;
    return path.relative(root, file).split(path.sep).reduce((dir, name) => {
      let names = [];
      try { names = readdirSync(dir); } catch (_) { /* not there */ }
      return path.join(dir, names.find((n) => same(n) === same(name)) ?? name);
    }, root);
  };
  for (const name of ['accessSync', 'existsSync', 'mkdirSync', 'readFileSync', 'rmSync',
    'rmdirSync', 'statSync', 'lstatSync', 'unlinkSync', 'writeFileSync', 'renameSync']) {
    const real = fs[name];
    t.mock.method(fs, name, (file, ...rest) => {
      if (name !== 'renameSync') return real(asStored(file), ...rest);
      const [from, to] = [asStored(file), asStored(rest[0])];
      // Onto itself, a file takes the new spelling.
      return real(from, from === to ? path.join(path.dirname(to), path.basename(rest[0])) : to);
    });
  }
}

test('a conflict stays while nobody can tell whether its file is gone, and ends after that', async (t) => {
  for (const [what, hide, show = () => {}] of [
    ['vault not connected', (s) => fs.renameSync(s.vault, `${s.vault}-away`),
      (s) => {
        fs.rmSync(s.vault, { recursive: true }); // made anew for the other note
        fs.renameSync(`${s.vault}-away`, s.vault);
      }],
    ['file cannot be read', (s) => {
      const read = fs.readFileSync;
      t.mock.method(fs, 'readFileSync', (p, ...rest) => {
        if (p === s.copy) throw Object.assign(new Error('locked'), { code: 'EACCES' });
        return read(p, ...rest);
      });
    }],
    ['another vault', (s) => {
      fs.mkdirSync(path.join(s.root, 'other'));
      s.eng.setCachedConfig({ enabled: true, vaultPath: path.join(s.root, 'other') });
    }, (s) => s.eng.setCachedConfig({ enabled: true, vaultPath: s.vault })],
  ]) {
    const s = editedCopy(t);
    s.writeNote('n2', NOTE.replace('Acme Q3 Planning', 'Other'));
    fs.unlinkSync(path.join(s.output, 'n1_summary.md'));
    hide(s);
    await s.eng.reconcileOnLaunch();
    t.mock.restoreAll();
    show(s);
    assert.equal(s.eng.listConflicts().n1?.path, s.copy, what);

    // Its name stays taken, so no other note gets into the conflict, not even with
    // a title that is the same to macOS and Windows.
    fs.unlinkSync(s.copy);
    for (const title of ['Acme Q3 Planning', 'acme q3 planning']) {
      s.writeNote('n2', NOTE.replace('Acme Q3 Planning', title));
      s.eng.syncNoteBySummaryPath(path.join(s.output, 'n2_summary.md'));
      assert.deepEqual(fs.readdirSync(path.dirname(s.copy)), [`2026-07-15 ${title} (n2).md`], what);
    }
    await s.eng.reconcileOnLaunch();
    assert.deepEqual(Object.keys(s.eng.listConflicts()), [], what);
  }
});

// Syncs n2 the way older versions did, which could give it the file that n1 had.
function syncBesideOf(s, title) {
  const statePath = path.join(s.dataDir, '.obsidian-sync-state.json');
  s.writeNote('n2', NOTE.replace('Acme Q3 Planning', title));
  const idx = s.eng.loadIndex();
  const { notes: { n1 }, conflicts } = idx;
  delete idx.notes.n1;
  s.eng.saveIndex(idx);
  s.syncNote('n2');
  const after = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  after.notes.n1 = n1;
  after.conflicts = { ...conflicts, ...after.conflicts };
  fs.writeFileSync(statePath, JSON.stringify(after));
  return path.join(s.vault, after.notes.n2.vaultRelPath);
}

for (const [first, second] of [['Weekly', 'Weekly'], ['Weekly', 'WEEKLY'], ['Straße', 'Strasse'], ['Straße', 'STRAẞE']]) {
  test(`a file that two notes name is neither's: ${first}, ${second}`, async (t) => {
    for (const order of [['n1', 'n2'], ['n2', 'n1'], []]) {
      const s = editedCopy(t, undefined, { title: first });
      oneFilePerName(t, s.root);
      fs.unlinkSync(s.copy);
      const theirs = syncBesideOf(s, second);
      fs.writeFileSync(theirs, 'my edit of n2');
      assert.deepEqual(Object.keys(s.eng.listConflicts()), []);
      for (const stem of ['n1', 'n2']) {
        assert.deepEqual(await s.eng.replaceEditedCopy(stem, theirs), { status: 'skipped' });
      }

      // The file stays as it is, and each note gets one of its own.
      for (const stem of order) assert.equal(s.syncNote(stem), 'synced');
      await s.eng.reconcileOnLaunch();
      assert.equal(fs.readFileSync(theirs, 'utf8'), 'my edit of n2');
      assert.deepEqual(fs.readdirSync(path.dirname(theirs)).sort(), [
        path.basename(theirs), `2026-07-15 ${first} (n1).md`, `2026-07-15 ${second} (n2).md`,
      ].sort());
      assert.deepEqual(Object.keys(s.eng.listConflicts()), []);
      assert.deepEqual(s.trashed, []);
      t.mock.restoreAll();
    }
  });
}

test('deleting a note leaves a file alone that another note names too', async (t) => {
  for (const closed of [false, true]) {
    const s = editedCopy(t);
    oneFilePerName(t, s.root);
    fs.unlinkSync(s.copy);
    const theirs = syncBesideOf(s, 'ACME Q3 PLANNING');
    const text = fs.readFileSync(theirs, 'utf8');
    const file = path.join(s.output, 'n1_summary.md');
    fs.unlinkSync(file);
    if (!closed) assert.equal(s.eng.removeNoteBySummaryPath(file).status, 'absent');
    await s.eng.reconcileOnLaunch();
    assert.deepEqual(Object.keys(s.eng.loadIndex().notes), ['n2']);
    assert.deepEqual(s.eng.loadIndex().conflicts, {});
    assert.equal(fs.readFileSync(theirs, 'utf8'), text);
    t.mock.restoreAll();
  }
});

test('a delete still queued for a file that two notes name does not take it away', async (t) => {
  for (const spelling of ['Acme Q3 Planning', 'ACME Q3 PLANNING', 'acme q3 planning']) {
    const s = editedCopy(t);
    oneFilePerName(t, s.root);
    fs.unlinkSync(s.copy);
    const theirs = syncBesideOf(s, 'ACME Q3 PLANNING');
    const text = fs.readFileSync(theirs, 'utf8');
    const statePath = path.join(s.dataDir, '.obsidian-sync-state.json');
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    const { vaultRelPath, lastWrittenHash } = state.notes.n2;
    const elsewhere = { vaultPath: path.join(s.root, 'other'), vaultRelPath, lastWrittenHash };
    state.pendingDeletes = [elsewhere, {
      vaultPath: s.vault,
      vaultRelPath: path.join(path.dirname(vaultRelPath), `2026-07-15 ${spelling}.md`),
      lastWrittenHash,
    }];
    fs.writeFileSync(statePath, JSON.stringify(state));
    await s.eng.reconcileOnLaunch();
    assert.equal(fs.readFileSync(theirs, 'utf8'), text, spelling);
    assert.deepEqual(s.eng.loadIndex().pendingDeletes, [elsewhere]);
    t.mock.restoreAll();
  }
});

test('notes keep the files they name while the vault is not connected', async (t) => {
  const s = editedCopy(t);
  syncBesideOf(s, 'acme q3 planning');
  fs.renameSync(s.vault, `${s.vault}-away`);
  assert.deepEqual(Object.keys(s.eng.loadIndex().notes).sort(), ['n1', 'n2']);
});

test('two files that differ only in case are two conflicts where the drive keeps both', async (t) => {
  const s = editedCopy(t);
  if (fs.existsSync(path.join(s.vault, 'SALES'))) return t.skip('this drive keeps one');
  const theirs = syncBesideOf(s, 'acme q3 planning');
  fs.writeFileSync(theirs, 'my edit of n2');
  s.writeNote('n2', NOTE.replace('Acme Q3 Planning', 'acme q3 planning').replace('Friday', 'Monday'));
  await s.eng.reconcileOnLaunch();
  assert.deepEqual(Object.keys(s.eng.listConflicts()).sort(), ['n1', 'n2']);
  assert.deepEqual(fs.readdirSync(path.dirname(theirs)).sort(),
    [path.basename(s.copy), path.basename(theirs)].sort());
});

test('two names that differ only in case survive a visit to another vault', async (t) => {
  const s = editedCopy(t);
  if (fs.existsSync(path.join(s.vault, 'SALES'))) return t.skip('this drive keeps one');
  fs.writeFileSync(s.copy, s.written);
  s.writeNote('n1', NOTE);
  assert.equal(s.sync(), 'synced');
  const theirs = syncBesideOf(s, 'acme q3 planning');
  const names = [path.basename(s.copy), path.basename(theirs)].sort();
  const other = path.join(s.root, 'other');
  fs.mkdirSync(other);
  for (const vaultPath of [other, s.vault]) {
    s.eng.setCachedConfig({ enabled: true, vaultPath });
    await s.eng.backfillAll();
    assert.deepEqual(fs.readdirSync(path.join(vaultPath, 'Sales')).sort(), names);
    assert.deepEqual(s.eng.loadIndex().conflicts, {});
  }
});

test('a delete queued for another spelling of the file ends with the next write', (t) => {
  const s = editedCopy(t);
  oneFilePerName(t, s.root);
  fs.writeFileSync(s.copy, s.written);
  const idx = s.eng.loadIndex();
  const { lastWrittenHash } = idx.notes.n1;
  const vaultRelPath = path.join('Sales', '2026-07-15 ACME Q3 PLANNING.md');
  const elsewhere = { vaultPath: path.join(s.root, 'other'), vaultRelPath, lastWrittenHash };
  idx.pendingDeletes = [elsewhere, { vaultPath: s.vault, vaultRelPath, lastWrittenHash }];
  s.eng.saveIndex(idx);
  const { unlinkSync } = fs; // can be replaced, but not deleted right now
  t.mock.method(fs, 'unlinkSync', (file) => {
    if (file.startsWith(s.vault)) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
    unlinkSync(file);
  });
  assert.equal(s.sync(), 'synced');
  assert.deepEqual(s.eng.loadIndex().pendingDeletes, [elsewhere]);
});

test('a new spelling of the title renames the file once', async (t) => {
  for (const what of ['free', 'locked', 'edited']) {
    const s = editedCopy(t);
    oneFilePerName(t, s.root);
    s.writeNote('n2', NOTE);
    assert.equal(s.syncNote('n2'), 'synced');
    const folder = path.dirname(s.copy);
    const old = path.join(folder, '2026-07-15 Acme Q3 Planning (n2).md');
    const files = (name) => ['2026-07-15 Acme Q3 Planning.md', name].sort();
    if (what === 'edited') fs.writeFileSync(old, 'my edit of n2');
    s.writeNote('n2', NOTE.replace('Acme Q3 Planning', 'ACME Q3 planning'));
    if (what === 'locked') {
      // Can be replaced, but not deleted right now.
      const { unlinkSync } = fs;
      t.mock.method(fs, 'unlinkSync', (file) => {
        if (file.startsWith(s.vault)) throw Object.assign(new Error('locked'), { code: 'EBUSY' });
        unlinkSync(file);
      });
    }
    assert.equal(s.syncNote('n2'), what === 'edited' ? 'conflict' : 'synced');
    if (what === 'edited') {
      assert.equal(s.eng.listConflicts().n2.path, old);
      assert.deepEqual(fs.readdirSync(folder).sort(), files(path.basename(old)));
    } else {
      s.syncNote('n1');
      assert.deepEqual(s.eng.loadIndex().pendingDeletes, []);
      assert.deepEqual(fs.readdirSync(folder).sort(), files('2026-07-15 ACME Q3 planning (n2).md'));
      assert.match(fs.readFileSync(path.join(folder, '2026-07-15 ACME Q3 planning (n2).md'), 'utf8'), /ACME Q3 planning/);
    }
    t.mock.restoreAll();
  }
});

test("a file of the user is not taken for the note's where the drive does not tell", (t) => {
  for (const what of ['no file numbers', 'hard link', 'symbolic link']) {
    const s = editedCopy(t);
    if (fs.existsSync(path.join(s.vault, 'SALES'))) return t.skip('this drive keeps one file per name');
    fs.writeFileSync(s.copy, s.written);
    const own = path.join(path.dirname(s.copy), '2026-07-15 acme q3 planning.md');
    if (what === 'hard link') fs.linkSync(s.copy, own);
    else if (what === 'symbolic link') {
      fs.renameSync(s.copy, own);
      fs.symlinkSync(own, s.copy);
    } else {
      fs.writeFileSync(own, 'my own file');
      const { lstatSync } = fs;
      t.mock.method(fs, 'lstatSync', (...args) => {
        const stat = lstatSync(...args);
        if (stat && args[1]?.bigint) stat.ino = 0n;
        return stat;
      });
    }
    const text = fs.readFileSync(own, 'utf8');
    s.writeNote('n1', NOTE.replace('Acme Q3 Planning', 'acme q3 planning'));
    assert.equal(s.sync(), 'synced');
    assert.equal(fs.readFileSync(own, 'utf8'), text);
    assert.deepEqual(Object.keys(s.eng.listConflicts()), []);
    assert.deepEqual(fs.readdirSync(path.dirname(own)).sort(),
      [path.basename(own), '2026-07-15 acme q3 planning (n1).md'].sort());
    t.mock.restoreAll();
  }
});

test('a conflict in one vault does not touch the same name in another', async (t) => {
  const s = editedCopy(t);
  oneFilePerName(t, s.root);
  const vaultPath = path.join(s.root, 'other');
  fs.mkdirSync(vaultPath);
  s.eng.setCachedConfig({ enabled: true, vaultPath });
  syncBesideOf(s, 'acme q3 planning');
  fs.unlinkSync(path.join(s.output, 'n1_summary.md'));
  await s.eng.reconcileOnLaunch();
  const folder = path.join(vaultPath, 'Sales');
  assert.deepEqual(fs.readdirSync(folder), ['2026-07-15 acme q3 planning.md']);

  fs.writeFileSync(path.join(folder, '2026-07-15 acme q3 planning.md'), 'my edit of n2');
  await s.eng.reconcileOnLaunch();
  assert.deepEqual(Object.keys(s.eng.listConflicts()), ['n2']);
});

test('a deleted note edited in one vault leaves the files of another vault alone', async (t) => {
  const s = editedCopy(t);
  s.writeNote('n2', NOTE.replace('Acme Q3 Planning', 'Other'));
  fs.unlinkSync(path.join(s.output, 'n1_summary.md'));
  const { conflicts, notes } = s.eng.loadIndex();
  const other = path.join(s.root, 'other');
  const theirs = path.join(other, notes.n1.vaultRelPath);
  fs.mkdirSync(path.dirname(theirs), { recursive: true });
  // One that differs from Steno's last version, and one that does not.
  for (const text of ['my own file', s.written]) {
    fs.writeFileSync(theirs, text);
    s.eng.setCachedConfig({ enabled: true, vaultPath: other });
    await s.eng.reconcileOnLaunch();
    assert.equal(fs.readFileSync(theirs, 'utf8'), text);
    assert.deepEqual(s.eng.loadIndex().conflicts, conflicts);
  }
});

test('a note knows what keeps its vault copy behind', async (t) => {
  const s = editedCopy(t);
  const file = path.join(s.output, 'n1_summary.md');
  const { stem, conflict } = s.eng.noteState(file);
  assert.equal(stem, 'n1');
  assert.equal(conflict.reason, 'external-edit');
  const locked = s.eng.loadIndex();
  locked.failures.n1 = { code: 'EBUSY', at: new Date().toISOString() };
  s.eng.saveIndex(locked);
  assert.deepEqual(s.eng.noteState(file), { stem, conflict, editedCopy: null }, 'the edit is still the reason');
  fs.writeFileSync(s.copy, s.written);
  assert.equal(s.eng.noteState(file).failureCode, 'EBUSY', 'the edit was undone');
  fs.unlinkSync(s.copy);
  fs.mkdirSync(s.copy);
  assert.equal(s.eng.noteState(file).failureCode, 'EBUSY', 'it cannot be read');
  fs.rmdirSync(s.copy);
  fs.writeFileSync(s.copy, 'my edit');
  assert.equal(s.eng.noteState(path.join(s.output, 'n2_summary.md')), null);
  assert.equal(s.eng.noteState(undefined), null);

  s.eng.setCachedConfig({ enabled: false, vaultPath: s.vault });
  assert.equal(s.eng.noteState(file), null, 'nothing to report while sync is off');
  s.eng.setCachedConfig({ enabled: true, vaultPath: s.vault });

  await s.replace();
  assert.equal(s.eng.noteState(file), null, 'the copy is up to date again');

  const idx = s.eng.loadIndex();
  idx.failures.n1 = { code: 'EACCES', at: new Date().toISOString() };
  s.eng.saveIndex(idx);
  assert.deepEqual(s.eng.noteState(file), { failureCode: 'EACCES' });
  assert.equal(s.eng.noteState(path.join(s.output, 'toString_summary.md')), null);
});

test('a note reports a failed write along with the conflict before it', async (t) => {
  const s = editedCopy(t);
  const file = path.join(s.output, 'n1_summary.md');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, dest) => {
    if (dest.startsWith(s.vault)) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    rename(from, dest);
  });
  assert.deepEqual(await s.replace(), { status: 'trashed' });
  const { stem, conflict, failureCode } = s.eng.noteState(file);
  assert.deepEqual({ stem, path: conflict.path, failureCode },
    { stem: 'n1', path: s.copy, failureCode: 'ENOSPC' });
});

test('a regenerated note goes beside the edited copy and stays up to date there', (t) => {
  const s = editedCopy(t);
  const file = path.join(s.output, 'n1_summary.md');
  const regenerate = () => s.eng.syncNoteBySummaryPath(file, { regenerated: true }).status;
  const folder = path.dirname(s.copy);
  const second = path.join(folder, '2026-07-15 Acme Q3 Planning (n1).md');

  assert.equal(regenerate(), 'synced');
  assert.equal(fs.readFileSync(s.copy, 'utf8'), 'my edit');
  assert.match(fs.readFileSync(second, 'utf8'), /pricing page Thursday/);
  assert.deepEqual(s.eng.noteState(file), {
    editedCopy: path.relative(s.vault, s.copy), vaultRelPath: path.relative(s.vault, second),
  });

  s.writeNote('n1', NOTE);
  assert.equal(s.sync(), 'synced', 'a plain change follows it there');
  assert.match(fs.readFileSync(second, 'utf8'), /pricing page Friday/);

  fs.unlinkSync(s.copy);
  assert.equal(s.sync(), 'synced');
  assert.deepEqual(fs.readdirSync(folder), ['2026-07-15 Acme Q3 Planning.md'], 'one copy again');
  assert.equal(s.eng.noteState(file), null);

  fs.writeFileSync(s.copy, 'my next edit');
  s.writeNote('n1', NOTE.replace('Friday', 'Monday'));
  assert.equal(regenerate(), 'synced', 'and the same again after the next edit');
  assert.equal(fs.readFileSync(s.copy, 'utf8'), 'my next edit');
});

test('once both copies were edited, regenerating writes nothing until the user decides', async (t) => {
  const s = editedCopy(t);
  const file = path.join(s.output, 'n1_summary.md');
  const regenerate = () => s.eng.syncNoteBySummaryPath(file, { regenerated: true }).status;
  s.writeNote('n1', NOTE.replace('Acme Q3 Planning', 'Acme Q4')); // a new title, too
  assert.equal(regenerate(), 'synced');
  const folder = path.dirname(s.copy);
  const second = path.join(folder, '2026-07-15 Acme Q4.md');
  fs.writeFileSync(second, 'my other edit');
  s.writeNote('n1', NOTE.replace('Acme Q3 Planning', 'Acme Q5'));

  assert.equal(regenerate(), 'conflict');
  assert.equal(regenerate(), 'conflict');
  assert.equal(fs.readFileSync(s.copy, 'utf8'), 'my edit');
  assert.equal(fs.readFileSync(second, 'utf8'), 'my other edit');
  assert.equal(fs.readdirSync(folder).length, 2);
  const { conflict, editedCopy: first } = s.eng.noteState(file);
  assert.deepEqual([first, conflict.vaultRelPath], [s.copy, second].map((p) => path.relative(s.vault, p)));

  assert.deepEqual(await s.replace(), { status: 'synced' });
  assert.deepEqual(s.trashed, ['my other edit']);
  assert.equal(fs.readFileSync(s.copy, 'utf8'), 'my edit');
  assert.deepEqual(fs.readdirSync(folder).sort(), ['2026-07-15 Acme Q3 Planning.md', '2026-07-15 Acme Q5.md']);

  fs.unlinkSync(file);
  assert.equal(s.eng.removeNoteBySummaryPath(file).status, 'removed');
  assert.deepEqual(fs.readdirSync(folder), ['2026-07-15 Acme Q3 Planning.md'], "the user's file stays");
});

test('a copy that Steno wrote before a visit to another vault does not count as edited', (t) => {
  const s = editedCopy(t);
  const file = path.join(s.output, 'n1_summary.md');
  fs.unlinkSync(s.copy);
  assert.equal(s.sync(), 'synced');
  const other = path.join(s.root, 'other');
  fs.mkdirSync(other);
  s.eng.setCachedConfig({ enabled: true, vaultPath: other });
  s.writeNote('n1', NOTE);
  assert.equal(s.sync(), 'synced');

  s.eng.setCachedConfig({ enabled: true, vaultPath: s.vault });
  s.writeNote('n1', NOTE.replace('Friday', 'Monday'));
  assert.equal(s.eng.syncNoteBySummaryPath(file, { regenerated: true }).status, 'conflict');
  assert.equal(fs.readdirSync(path.dirname(s.copy)).length, 1);
});

test('a regenerated note does not lead to a third copy after a visit to another vault', (t) => {
  const s = editedCopy(t);
  const file = path.join(s.output, 'n1_summary.md');
  const regenerate = () => s.eng.syncNoteBySummaryPath(file, { regenerated: true }).status;
  assert.equal(regenerate(), 'synced');
  const files = fs.readdirSync(path.dirname(s.copy));

  const other = path.join(s.root, 'other');
  fs.mkdirSync(other);
  s.eng.setCachedConfig({ enabled: true, vaultPath: other });
  assert.equal(s.sync(), 'synced');
  assert.equal(s.eng.noteState(file), null, 'nobody edited the copy there');

  s.eng.setCachedConfig({ enabled: true, vaultPath: s.vault });
  assert.equal(s.eng.noteState(file), null, 'before the first sync here');
  assert.equal(regenerate(), 'conflict');
  assert.deepEqual(fs.readdirSync(path.dirname(s.copy)), files);
  assert.equal(fs.readFileSync(s.copy, 'utf8'), 'my edit');
  const { conflict, editedCopy: first } = s.eng.noteState(file);
  assert.deepEqual([path.join(s.vault, conflict.vaultRelPath), first], [s.copy, null], 'one edit');
});

test('a note is written on when the folder of its edited copy is a file now', (t) => {
  const s = editedCopy(t);
  const file = path.join(s.output, 'n1_summary.md');
  assert.equal(s.eng.syncNoteBySummaryPath(file, { regenerated: true }).status, 'synced');
  s.writeNote('n1', NOTE.replace('folders: ["fold1234"]', 'folders: []'));
  assert.equal(s.sync(), 'synced');
  const copy = path.join(s.vault, s.eng.loadIndex().notes.n1.vaultRelPath);
  assert.notEqual(path.dirname(copy), path.dirname(s.copy));
  fs.rmSync(path.dirname(s.copy), { recursive: true });
  fs.writeFileSync(path.dirname(s.copy), 'a file');
  s.writeNote('n1', NOTE.replace('folders: ["fold1234"]', 'folders: []').replace('Friday', 'Monday'));
  assert.equal(s.sync(), 'synced');
  assert.match(fs.readFileSync(copy, 'utf8'), /Monday/);
});

for (const [title, noTime] of [
  ['Acme Q3 Planning'], ['Acme Q4'], ['Acme Q4', 0n], ['Acme Q4', -11644473600000000000n],
]) {
  const drive = noTime === undefined ? '' : `, a drive without file numbers, creation time ${noTime}`;
  test(`a regenerated note does not lead to a third copy when the vault folder was away (${title}${drive})`, (t) => {
    const s = editedCopy(t);
    const { statSync } = fs;
    if (noTime !== undefined) {
      t.mock.method(fs, 'statSync', (...args) => {
        const stat = statSync(...args);
        return stat && Object.assign(stat, { ino: 0n, birthtimeNs: noTime });
      });
    }
    const file = path.join(s.output, 'n1_summary.md');
    const regenerate = (day) => {
      s.writeNote('n1', NOTE.replace('Acme Q3 Planning', title).replace('Friday', day));
      return s.eng.syncNoteBySummaryPath(file, { regenerated: true }).status;
    };
    const folder = path.dirname(s.copy);
    assert.equal(regenerate('Monday'), 'synced');
    const files = fs.readdirSync(folder);
    const second = files.find((name) => name !== path.basename(s.copy));
    assert.equal(files.length, 2);
    for (const day of ['Tuesday', 'Wednesday']) {
      fs.writeFileSync(path.join(folder, second), `my edit on ${day}`);
      fs.renameSync(s.vault, `${s.vault}-away`);
      assert.equal(regenerate(day), 'synced', 'in a folder that is made anew');
      assert.equal(regenerate('Friday'), 'synced', 'and once more');
      assert.equal(s.eng.noteState(file), null);
      fs.rmSync(s.vault, { recursive: true });
      fs.renameSync(`${s.vault}-away`, s.vault);
      assert.equal(regenerate('Monday'), 'conflict');
      assert.deepEqual(fs.readdirSync(folder), files);
      assert.equal(fs.readFileSync(s.copy, 'utf8'), 'my edit');
      assert.equal(fs.readFileSync(path.join(folder, second), 'utf8'), `my edit on ${day}`);
    }
  });
}

test('once both copies were deleted, the next edit gets a second copy again', (t) => {
  const s = editedCopy(t);
  const file = path.join(s.output, 'n1_summary.md');
  const regenerate = () => s.eng.syncNoteBySummaryPath(file, { regenerated: true }).status;
  const folder = path.dirname(s.copy);
  assert.equal(regenerate(), 'synced');
  for (const name of fs.readdirSync(folder)) fs.unlinkSync(path.join(folder, name));
  assert.equal(regenerate(), 'synced');
  assert.deepEqual(fs.readdirSync(folder), [path.basename(s.copy)]);
  fs.writeFileSync(s.copy, 'my next edit');
  s.writeNote('n1', NOTE);
  assert.equal(regenerate(), 'synced');
  assert.equal(fs.readFileSync(s.copy, 'utf8'), 'my next edit');
  assert.equal(fs.readdirSync(folder).length, 2);
});

test('a new spelling of the title does not lead to a third copy on a drive without file numbers', (t) => {
  const s = editedCopy(t);
  if (fs.existsSync(path.join(s.vault, 'SALES'))) return t.skip('this drive keeps one');
  const { lstatSync } = fs;
  t.mock.method(fs, 'lstatSync', (...args) => {
    const stat = lstatSync(...args);
    if (stat) stat.ino = 0n;
    return stat;
  });
  const file = path.join(s.output, 'n1_summary.md');
  const regenerate = (title) => {
    s.writeNote('n1', NOTE.replace('Acme Q3 Planning', title));
    return s.eng.syncNoteBySummaryPath(file, { regenerated: true }).status;
  };
  assert.equal(regenerate('Acme Q3 Planning'), 'synced');
  assert.equal(regenerate('ACME Q3 Planning'), 'synced');
  const folder = path.dirname(s.copy);
  const files = fs.readdirSync(folder);
  assert.equal(files.length, 2);
  for (const name of files) fs.writeFileSync(path.join(folder, name), 'my edit');
  assert.equal(regenerate('ACME Q3 planning'), 'conflict');
  assert.deepEqual(fs.readdirSync(folder), files);
});

// What stops the write of the second copy, and which files are there afterwards.
for (const [what, breaks, count] of [
  ['the app ends right after it', (dest) => !dest.endsWith('.json') && 'after', 2],
  ['the vault takes no more files', (dest) => !dest.endsWith('.json') && 'before', 1],
  ['the state cannot be saved', (dest) => dest.endsWith('.json') && 'before', 1],
]) {
  test(`one second copy at most when ${what}`, (t) => {
    const s = editedCopy(t);
    const file = path.join(s.output, 'n1_summary.md');
    const folder = path.dirname(s.copy);
    const regenerate = () => s.eng.syncNoteBySummaryPath(file, { regenerated: true }).status;
    const rename = fs.renameSync;
    let ended = false;
    const mock = t.mock.method(fs, 'renameSync', (from, dest) => {
      const when = breaks(dest);
      if (when === 'after') rename(from, dest);
      if (when || ended) {
        ended ||= when === 'after'; // nothing is written any more, the state neither
        throw Object.assign(new Error('no'), { code: 'ENOSPC' });
      }
      rename(from, dest);
    });
    assert.equal(regenerate(), 'error');
    mock.mock.restore();
    assert.equal(fs.readdirSync(folder).length, count);
    if (what.startsWith('the vault')) assert.deepEqual(s.eng.noteState(file), { failureCode: 'ENOSPC' });
    // Once it is the user's, nobody offers to replace the edited file any more.
    assert.equal('n1' in s.eng.listConflicts(), what.startsWith('the state'));

    s.writeNote('n1', NOTE.replace('Friday', 'Monday'));
    assert.equal(regenerate(), 'synced');
    assert.equal(fs.readdirSync(folder).length, 2);
    assert.equal(fs.readFileSync(s.copy, 'utf8'), 'my edit');
  });
}

test('deleting a note whose second copy had no folder to go to leaves nothing behind', (t) => {
  const s = editedCopy(t);
  const file = path.join(s.output, 'n1_summary.md');
  fs.writeFileSync(path.join(s.dataDir, 'folders.json'),
    JSON.stringify({ folders: [{ id: 'fold1234', name: 'Taken' }] }));
  fs.writeFileSync(path.join(s.vault, 'Taken'), 'a file, not a folder');
  assert.equal(s.eng.syncNoteBySummaryPath(file, { regenerated: true }).status, 'error');
  assert.deepEqual(Object.keys(s.eng.listConflicts()), [], 'the edited file is the user\'s');
  fs.unlinkSync(file);
  s.eng.removeNoteBySummaryPath(file);
  const { notes, conflicts, editedCopies, failures } = s.eng.loadIndex();
  assert.deepEqual({ notes, conflicts, editedCopies, failures },
    { notes: {}, conflicts: {}, editedCopies: {}, failures: {} });
  assert.equal(fs.readFileSync(s.copy, 'utf8'), 'my edit');
});

test('a deleted note is forgotten, also when only its edited copy is known', (t) => {
  const s = editedCopy(t);
  const file = path.join(s.output, 'n1_summary.md');
  assert.equal(s.eng.syncNoteBySummaryPath(file, { regenerated: true }).status, 'synced');
  const idx = s.eng.loadIndex();
  delete idx.notes.n1;
  s.eng.saveIndex(idx);
  fs.unlinkSync(file);
  assert.equal(s.eng.removeNoteBySummaryPath(file).status, 'absent');
  assert.deepEqual(s.eng.loadIndex().editedCopies, {});
});

test('a file of the user under the name of a second copy that was never written is not offered', async (t) => {
  const s = editedCopy(t);
  const file = path.join(s.output, 'n1_summary.md');
  const regenerate = () => s.eng.syncNoteBySummaryPath(file, { regenerated: true }).status;
  s.writeNote('n1', NOTE.replace('Acme Q3 Planning', 'Weekly'));
  const rename = fs.renameSync;
  const full = t.mock.method(fs, 'renameSync', (from, dest) => {
    if (dest.startsWith(s.vault)) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    rename(from, dest);
  });
  assert.equal(regenerate(), 'error');
  full.mock.restore();
  const own = path.join(path.dirname(s.copy), '2026-07-15 Weekly.md');
  fs.writeFileSync(own, 'not a note of Steno');
  assert.equal(regenerate(), 'conflict');
  assert.equal(s.eng.listConflicts().n1.path, own);
  assert.equal(s.eng.listConflicts().n1.replaceable, false);

  fs.unlinkSync(own);
  assert.equal(regenerate(), 'synced');
  fs.writeFileSync(own, 'my edit of the second copy');
  assert.equal(regenerate(), 'conflict');
  assert.equal(s.eng.listConflicts().n1.replaceable, true, 'once written it is');
});

test('deleting a note whose second copy could not be written leaves no conflict behind', (t) => {
  const s = editedCopy(t);
  const file = path.join(s.output, 'n1_summary.md');
  const write = fs.writeFileSync;
  const full = t.mock.method(fs, 'writeFileSync', (p, ...rest) => {
    if (String(p).startsWith(s.vault)) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    return write(p, ...rest);
  });
  assert.equal(s.eng.syncNoteBySummaryPath(file, { regenerated: true }).status, 'error');
  full.mock.restore();
  fs.unlinkSync(file);
  assert.equal(s.eng.removeNoteBySummaryPath(file).status, 'removed');
  assert.deepEqual(Object.keys(s.eng.listConflicts()), []);
  assert.equal(fs.readFileSync(s.copy, 'utf8'), 'my edit');
});

test('a note that takes the name of an edited copy is not mistaken for it', (t) => {
  for (const title of ['Acme Q3 Planning', 'acme q3 planning']) {
    const s = editedCopy(t);
    oneFilePerName(t, s.root);
    const file = path.join(s.output, 'n1_summary.md');
    assert.equal(s.eng.syncNoteBySummaryPath(file, { regenerated: true }).status, 'synced');
    fs.unlinkSync(s.copy);
    s.writeNote('n2', NOTE.replace('Acme Q3 Planning', title));
    assert.equal(s.eng.syncNoteBySummaryPath(path.join(s.output, 'n2_summary.md')).status, 'synced');
    const taken = path.join(path.dirname(s.copy), `2026-07-15 ${title}.md`);
    assert.ok(fs.existsSync(taken));
    assert.equal(s.eng.noteState(file), null);
    fs.writeFileSync(taken, 'my edit of n2');
    s.writeNote('n2', NOTE.replace('Acme Q3 Planning', title).replace('Friday', 'Monday'));
    assert.equal(s.eng.syncNoteBySummaryPath(
      path.join(s.output, 'n2_summary.md'), { regenerated: true }).status, 'synced');
    assert.equal(s.eng.noteState(file), null, 'the edited copy is that of n2');
    fs.writeFileSync(path.join(s.vault, s.eng.loadIndex().notes.n1.vaultRelPath), 'my edit of n1');
    s.writeNote('n1', NOTE);
    assert.equal(s.eng.syncNoteBySummaryPath(file, { regenerated: true }).status, 'synced');
    t.mock.restoreAll();
  }
});

test('a copy left to the user stays so when another note fails to take its name', (t) => {
  const s = editedCopy(t);
  const sync = (stem, regenerated) =>
    s.eng.syncNoteBySummaryPath(path.join(s.output, `${stem}_summary.md`), { regenerated }).status;
  const folder = path.dirname(s.copy);
  assert.equal(sync('n1', true), 'synced');
  s.writeNote('n2', NOTE.replace('Acme Q3 Planning', 'Other'));
  assert.equal(sync('n2'), 'synced');
  fs.writeFileSync(path.join(folder, '2026-07-15 Other.md'), 'my other edit');

  const away = path.join(s.root, 'away.md');
  fs.renameSync(s.copy, away); // not synced to this computer yet, for example
  s.writeNote('n2', NOTE);
  const rename = fs.renameSync;
  const mock = t.mock.method(fs, 'renameSync', (from, dest) => {
    if (dest.startsWith(s.vault)) throw Object.assign(new Error('no'), { code: 'ENOSPC' });
    rename(from, dest);
  });
  assert.equal(sync('n2', true), 'error');
  mock.mock.restore();
  fs.renameSync(away, s.copy);

  const files = fs.readdirSync(folder);
  fs.writeFileSync(path.join(folder, '2026-07-15 Acme Q3 Planning (n1).md'), 'my second edit');
  s.writeNote('n1', NOTE);
  assert.equal(sync('n1', true), 'conflict');
  assert.deepEqual(fs.readdirSync(folder), files);
});
