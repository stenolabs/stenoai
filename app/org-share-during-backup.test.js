'use strict';
// Share pressed while the auto-backup of the same note is still uploading must
// not put a second copy of the note into the org. Runs main.js's own IPC
// handlers for both.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const HANDLERS = ['org-share-meeting', 'org-try-auto-backup'];
// The handlers and whatever main.js declares at the top level for them.
const pieces = file.statements.filter((s) => {
  const text = s.getText(file);
  if (ts.isExpressionStatement(s)) return HANDLERS.some((h) => text.startsWith(`ipcMain.handle('${h}'`));
  if (ts.isFunctionDeclaration(s)) {
    return ['shareMeetingToOrg', 'tryOrgAutoBackup', 'runOrgNoteUpload', 'orgUploadContent', 'orgNoteUploadKey', 'isDueForOrg']
      .includes(s.name?.text);
  }
  if (ts.isVariableStatement(s)) return text.startsWith('const orgNoteUploads') || text.startsWith('const orgOf ');
  return false;
}).map((s) => s.getText(file));

function app() {
  const handlers = {};
  const uploads = [];
  const attempts = {};
  const failures = {};
  const config = { org_auto_backup_enabled: true };
  const failing = new Set();
  const switchedDuring = new Set();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let session = { adapterUrl: 'https://org', orgId: 'acme' };
  const sandbox = {
    Map, Promise, console, JSON, String, path, fs,
    ipcMain: { handle: (name, fn) => { handlers[name] = fn; } },
    uploadMeetingToOrg: async ({ title, body }) => {
      const n = uploads.push(`${title}: ${body}`);
      await gate;
      if (failing.has(n)) throw new Error('s3 upload failed (503)');
      if (switchedDuring.has(n)) throw Object.assign(new Error('You switched organisation'), { notAFailure: true });
      return { meeting: { id: `m${n}` }, s3_key: `k${n}` };
    },
    recordOrgBackupAttempt: (note, id) => { attempts[note] = id; },
    recordOrgBackupFailure: (note, message) => { failures[note] = message; },
    isOrgBackupAttempted: (note) => note in attempts,
    loadOrgSession: () => session,
    switchOrg: (orgId) => { session = { adapterUrl: 'https://org', orgId }; },
    // Due for the organisation the note was written in.
    getPendingOrgBackup: () => ({ since: 'x', adapter_url: 'https://org', org_id: 'acme' }),
    dropPendingOrgBackup: () => {},
    readOrgAutoBackupEnabled: async () => true,
    readConfigFile: () => config,
    configJsonPath: () => '/config.json',
  };
  vm.runInNewContext(pieces.join('\n'), sandbox);
  const call = (name, payload) => handlers[name]({}, payload);
  return { call, uploads, attempts, failures, release, config, failing, switchedDuring, switchOrg: (id) => sandbox.switchOrg(id) };
}

// Enough turns for a call to get through its awaits and join the queue.
const tick = async () => { for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r)); };

const NOTE = { summaryFile: '/out/a_summary.json', title: 'Weekly', body: '# Weekly' };

test('Share during the auto-backup of the same note uploads once', async () => {
  const { call, uploads, attempts, release } = app();
  const backup = call('org-try-auto-backup', NOTE);
  await new Promise((r) => setImmediate(r));
  const share = call('org-share-meeting', NOTE);
  await new Promise((r) => setImmediate(r));
  release();
  const [b, s] = await Promise.all([backup, share]);
  assert.deepEqual(uploads, ['Weekly: # Weekly'], 'one copy in the org');
  assert.equal(b.attempted, true);
  assert.equal(s.success, true);
  assert.equal(s.meeting.id, 'm1', 'Share reports the copy that landed');
  assert.equal(attempts[NOTE.summaryFile], 'm1');
});

test('an auto-backup that waited for a manual Share uploads nothing', async () => {
  const { call, uploads, release } = app();
  const share = call('org-share-meeting', NOTE);
  await new Promise((r) => setImmediate(r));
  const backup = call('org-try-auto-backup', NOTE);
  release();
  const [s, b] = await Promise.all([share, backup]);
  assert.deepEqual(uploads, ['Weekly: # Weekly']);
  assert.equal(s.success, true);
  assert.equal(b.attempted, false);
  assert.equal(b.reason, 'already-attempted');
});

test('uploads of different notes do not wait for each other', async () => {
  const { call, uploads, release } = app();
  const one = call('org-share-meeting', NOTE);
  const two = call('org-share-meeting', { ...NOTE, summaryFile: '/out/b_summary.json', title: 'Other' });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(uploads, ['Weekly: # Weekly', 'Other: # Weekly']);
  release();
  await Promise.all([one, two]);
});

test('Share, then the auto-backup, then Share again: still one copy', async () => {
  const { call, uploads, release } = app();
  const first = call('org-share-meeting', NOTE);
  await tick();
  const backup = call('org-try-auto-backup', NOTE);
  await tick(); // the auto-backup queues before the second Share
  const second = call('org-share-meeting', NOTE);
  release();
  const [a, b, c] = await Promise.all([first, backup, second]);
  assert.deepEqual(uploads, ['Weekly: # Weekly']);
  assert.equal(b.attempted, false);
  assert.equal(a.meeting.id, 'm1');
  assert.equal(c.meeting.id, 'm1');
});

test('a note edited before Share is shared again, not passed off as the earlier copy', async () => {
  const { call, uploads, release } = app();
  const backup = call('org-try-auto-backup', NOTE);
  await tick();
  const share = call('org-share-meeting', { ...NOTE, body: '# Weekly, edited' });
  release();
  const [, s] = await Promise.all([backup, share]);
  assert.deepEqual(uploads, ['Weekly: # Weekly', 'Weekly: # Weekly, edited']);
  assert.equal(s.meeting.id, 'm2');
});

test('auto-backup turned off while it waited for a failing Share uploads nothing', async () => {
  const { call, uploads, release, config, failing } = app();
  failing.add(1);
  const share = call('org-share-meeting', NOTE);
  await tick();
  const backup = call('org-try-auto-backup', NOTE);
  await tick();
  config.org_auto_backup_enabled = false;
  release();
  const [s, b] = await Promise.all([share, backup]);
  assert.equal(s.success, false);
  assert.deepEqual({ ...b }, { attempted: false, reason: 'disabled' });
  assert.deepEqual(uploads, ['Weekly: # Weekly']);
});

test('Share after signing in to another organisation is not passed off as the first copy', async () => {
  const { call, uploads, release, switchOrg } = app();
  const first = call('org-share-meeting', NOTE);
  await tick();
  switchOrg('other');
  const second = call('org-share-meeting', NOTE);
  release();
  const [, b] = await Promise.all([first, second]);
  assert.equal(uploads.length, 2, 'shared into the other organisation as well');
  assert.equal(b.meeting.id, 'm2');
});

test('Share that waited while the user switched organisation sends nothing to the new one', async () => {
  const { call, uploads, failures, release, switchOrg } = app();
  const backup = call('org-try-auto-backup', NOTE);
  await tick();
  const share = call('org-share-meeting', NOTE);
  await tick();
  switchOrg('other');
  release();
  const [, s] = await Promise.all([backup, share]);
  assert.equal(uploads.length, 1, 'only the backup into the first organisation');
  assert.equal(s.success, false);
  assert.match(s.error, /switched organisation/);
  assert.deepEqual(failures, {}, 'not recorded as a failed backup');
});

test('the same note under another spelling of its path waits as well', async () => {
  const { call, uploads, attempts, release } = app();
  const backup = call('org-try-auto-backup', NOTE);
  await tick();
  const share = call('org-share-meeting', { ...NOTE, summaryFile: '/out/./a_summary.json' });
  release();
  const [, s] = await Promise.all([backup, share]);
  assert.deepEqual(uploads, ['Weekly: # Weekly']);
  assert.equal(s.success, true);
  assert.equal(s.meeting.id, 'm1', 'Share reports the copy that landed');
  assert.equal(attempts['/out/./a_summary.json'], 'm1', 'shared under the path the Share came with');
});

test('the same note reached through a link to its folder waits as well', async (ctx) => {
  const real = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'org-share-'));
  const link = `${real}-link`;
  let linked = false;
  try {
    fs.writeFileSync(path.join(real, 'a_summary.json'), '{}');
    try { fs.symlinkSync(real, link, 'dir'); linked = true; } catch (_) { ctx.skip('no symlinks here'); return; }
    const { call, uploads, attempts, release } = app();
    const backup = call('org-try-auto-backup', { ...NOTE, summaryFile: path.join(real, 'a_summary.json') });
    await tick();
    const share = call('org-share-meeting', { ...NOTE, summaryFile: path.join(link, 'a_summary.json') });
    release();
    const [, s] = await Promise.all([backup, share]);
    assert.deepEqual(uploads, ['Weekly: # Weekly']);
    assert.equal(s.success, true);
    assert.equal(s.meeting.id, 'm1');
    assert.equal(attempts[path.join(link, 'a_summary.json')], 'm1');
  } finally {
    // Only the link made here.
    if (linked) fs.rmSync(link, { force: true });
    fs.rmSync(real, { recursive: true, force: true });
  }
});

test('an auto-backup that waited while the user switched organisation is no longer due', async () => {
  const { call, uploads, release, switchOrg, failing } = app();
  failing.add(1);
  const share = call('org-share-meeting', NOTE);
  await tick();
  const backup = call('org-try-auto-backup', NOTE);
  await tick();
  switchOrg('other');
  release();
  const [, b] = await Promise.all([share, backup]);
  assert.deepEqual({ ...b }, { attempted: false, reason: 'not-due' });
  assert.deepEqual(uploads, ['Weekly: # Weekly']);
});

test('an auto-backup through the real path after a Share through another spelling uploads once', async () => {
  const { call, uploads, attempts, release } = app();
  const share = call('org-share-meeting', { ...NOTE, summaryFile: '/out/./a_summary.json' });
  await tick();
  const backup = call('org-try-auto-backup', NOTE);
  await tick();
  release();
  const [s, b] = await Promise.all([share, backup]);
  assert.equal(s.success, true);
  assert.deepEqual(uploads, ['Weekly: # Weekly']);
  assert.deepEqual({ ...b }, { attempted: false, reason: 'already-attempted' });
  assert.equal(attempts[NOTE.summaryFile], 'm1');
});

test('an auto-backup stopped by a switch of organisation records no failure', async () => {
  const { call, attempts, failures, release, switchedDuring } = app();
  switchedDuring.add(1);
  const backup = call('org-try-auto-backup', NOTE);
  release();
  const result = await backup;
  assert.equal(result.attempted, false);
  assert.equal(result.reason, 'not-due');
  assert.deepEqual(failures, {});
  assert.deepEqual(attempts, {});
});
