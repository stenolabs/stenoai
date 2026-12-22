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
