'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  isValidAttachmentId,
  attachmentTextPath,
  parseExtraction,
  storeAttachment,
  removeAttachment,
  readAttachmentText,
  resolveAttachments,
  referencedAttachmentIds,
  pruneUnreferenced,
  sweepOrphans,
  extractFiles,
  validatePaths,
  readSavedAttachmentIds,
  damagedHistoryTime,
  makeRunExtract,
  cleanName,
  MAX_ATTACHMENTS_PER_REQUEST,
  ORPHAN_MAX_AGE_MS,
} = require('./chat-attachments');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { registerChatAttachmentsIpc } = require('./chat-attachments-ipc');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'chat-attachments-'));
const extracted = (over = {}) => ({ name: 'roadmap.pdf', kind: 'pdf', text: 'Ship attachments.', chars: 17, truncated: false, ...over });

test('ids are validated: no separators, dots or empty values', () => {
  for (const ok of ['att-1', 'att-m3k9-0a1b2c3d4e5f', 'A_Z']) assert.equal(isValidAttachmentId(ok), true, ok);
  for (const bad of ['', '../x', 'a/b', 'a\\b', 'a.txt', 'x'.repeat(65), 42, null, undefined]) {
    assert.equal(isValidAttachmentId(bad), false, String(bad));
  }
});

test('the text path stays inside the attachments dir and rejects other ids', () => {
  const dir = tmp();
  assert.equal(attachmentTextPath(dir, 'att-1'), path.join(path.resolve(dir), 'att-1.txt'));
  for (const bad of ['../escape', '..', 'a/b', '']) assert.throws(() => attachmentTextPath(dir, bad), /Invalid attachment id/);
});

test('store writes <id>.txt and returns the record without the text; remove deletes it', () => {
  const dir = path.join(tmp(), 'chat-attachments');
  const record = storeAttachment(dir, extracted());
  assert.match(record.id, /^att-[a-z0-9]+-[0-9a-f]{12}$/);
  assert.deepEqual(record, { id: record.id, name: 'roadmap.pdf', kind: 'pdf', chars: 17, truncated: false });
  assert.equal(fs.readFileSync(path.join(dir, `${record.id}.txt`), 'utf8'), 'Ship attachments.');
  assert.equal(readAttachmentText(dir, record.id), 'Ship attachments.');
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('.')), [], 'no temp file left behind');
  assert.equal(removeAttachment(dir, record.id), true);
  assert.equal(removeAttachment(dir, record.id), false);
  assert.equal(readAttachmentText(dir, record.id), null);
  assert.equal(removeAttachment(dir, '../x'), false);
  assert.equal(readAttachmentText(dir, '../x'), null);
});

test('parseExtraction validates the backend JSON and bounds the text', () => {
  const ok = parseExtraction(JSON.stringify({ success: true, name: '/tmp/../a.pdf', kind: 'pdf', chars: 5, text: 'hello', truncated: false }));
  assert.deepEqual(ok, { name: 'a.pdf', kind: 'pdf', text: 'hello', chars: 5, truncated: false });
  assert.throws(() => parseExtraction('not json'), /could not be read/);
  assert.throws(() => parseExtraction(JSON.stringify({ success: true, kind: 'exe', text: 'x' })), /Only these document types/);
  assert.throws(() => parseExtraction(JSON.stringify({ success: true, kind: 'pdf', text: '   ' })), /No text/);
  const refused = assert.throws(() => parseExtraction(JSON.stringify({ success: false, code: 'encrypted', error: 'This PDF is password protected.' })));
  assert.equal(refused, undefined);
  try {
    parseExtraction(JSON.stringify({ success: false, code: 'encrypted', error: 'This PDF is password protected.' }));
  } catch (e) {
    assert.equal(e.code, 'encrypted');
    assert.equal(e.message, 'This PDF is password protected.');
  }
});

test('resolveAttachments maps ids to stored files, caps the count and rejects junk', () => {
  const dir = tmp();
  const a = storeAttachment(dir, extracted({ name: 'a.pdf' }));
  const b = storeAttachment(dir, extracted({ name: 'b.docx', kind: 'docx' }));
  assert.deepEqual(resolveAttachments(dir, undefined), []);
  const resolved = resolveAttachments(dir, [
    { id: a.id, name: 'a.pdf' },
    { id: a.id, name: 'a.pdf' }, // duplicate ignored
    { id: b.id, name: '../../b.docx' },
    { id: 'att-gone', name: 'gone.pdf' }, // no file: kept, the backend reports it as missing
  ]);
  assert.deepEqual(resolved, [
    { id: a.id, name: 'a.pdf', path: attachmentTextPath(dir, a.id) },
    { id: b.id, name: 'b.docx', path: attachmentTextPath(dir, b.id) },
    { id: 'att-gone', name: 'gone.pdf', path: attachmentTextPath(dir, 'att-gone') },
  ]);
  assert.throws(() => resolveAttachments(dir, 'nope'), /Invalid attachments/);
  assert.throws(() => resolveAttachments(dir, [{ id: '../x', name: 'x' }]), /Invalid attachments/);
  assert.throws(() => resolveAttachments(dir, [{ id: a.id }]), /Invalid attachments/);
  const many = Array.from({ length: MAX_ATTACHMENTS_PER_REQUEST + 1 }, (_, i) => ({ id: `att-${i}`, name: 'x' }));
  assert.throws(() => resolveAttachments(dir, many), /Invalid attachments/);
});

test('a saved chat that drops an attachment deletes its text; others are kept', () => {
  const dir = tmp();
  const kept = storeAttachment(dir, extracted());
  const dropped = storeAttachment(dir, extracted());
  const pending = storeAttachment(dir, extracted()); // in a composer, never saved yet
  const before = {
    sessions: [
      { id: 's1', messages: [{ role: 'user', content: 'q', attachments: [{ id: kept.id, name: 'a.pdf' }] }] },
      { id: 's2', messages: [{ role: 'user', content: 'q', attachments: [{ id: dropped.id, name: 'b.pdf' }, { id: '../bad' }] }] },
    ],
  };
  const after = { sessions: [before.sessions[0]] }; // s2 deleted
  assert.deepEqual([...referencedAttachmentIds(before)].sort(), [kept.id, dropped.id].sort());
  assert.deepEqual(referencedAttachmentIds(null), new Set());
  const removed = pruneUnreferenced(dir, referencedAttachmentIds(before), referencedAttachmentIds(after));
  assert.deepEqual(removed, [dropped.id]);
  assert.equal(fs.existsSync(attachmentTextPath(dir, kept.id)), true);
  assert.equal(fs.existsSync(attachmentTextPath(dir, dropped.id)), false);
  assert.equal(fs.existsSync(attachmentTextPath(dir, pending.id)), true, 'an unsaved composer attachment survives a save');
});

test('a corrupt or set-aside sessions file keeps every attachment (prune and sweep do nothing)', () => {
  const dir = tmp();
  const sessions = path.join(tmp(), 'chat_sessions_v2.json');
  const a = storeAttachment(dir, extracted());
  const b = storeAttachment(dir, extracted());
  const old = new Date(Date.now() - 2 * ORPHAN_MAX_AGE_MS);
  fs.utimesSync(attachmentTextPath(dir, a.id), old, old);
  fs.utimesSync(attachmentTextPath(dir, b.id), old, old);

  // Set aside as damaged: someone may still restore it, so what it can refer
  // to stays, while a document added later goes with its chat as usual.
  assert.equal(damagedHistoryTime(sessions), 0);
  const aside = `${sessions}.corrupt-1`;
  fs.writeFileSync(aside, '{');
  const wentBad = new Date(Date.now() - ORPHAN_MAX_AGE_MS - 60_000);
  fs.utimesSync(aside, wentBad, wentBad);
  const protection = { protectedUntil: damagedHistoryTime(sessions) };
  const later = storeAttachment(dir, extracted());
  assert.deepEqual(sweepOrphans(dir, new Set(), protection), []);
  assert.deepEqual(pruneUnreferenced(dir, new Set([a.id, later.id]), new Set(), protection), [later.id]);

  fs.rmSync(aside);
  // No file at all: no chat was ever saved, so nothing is referenced.
  assert.deepEqual(readSavedAttachmentIds(sessions), new Set());

  // Corrupt file: unknown references too.
  fs.writeFileSync(sessions, '{"sessions":[{"id":"s1","messages":[{"attachments":[{"id":"' + a.id + '"}]}');
  assert.equal(readSavedAttachmentIds(sessions), null);
  assert.deepEqual(sweepOrphans(dir, readSavedAttachmentIds(sessions)), []);
  assert.deepEqual(pruneUnreferenced(dir, readSavedAttachmentIds(sessions), new Set()), []);
  // Wrong shape: also unknown.
  fs.writeFileSync(sessions, '[]');
  assert.equal(readSavedAttachmentIds(sessions), null);
  assert.deepEqual(fs.readdirSync(dir).sort(), [`${a.id}.txt`, `${b.id}.txt`].sort(), 'nothing deleted');

  // A readable file: the references it holds.
  fs.writeFileSync(sessions, JSON.stringify({ sessions: [{ id: 's1', messages: [{ role: 'user', attachments: [{ id: a.id }] }] }] }));
  assert.deepEqual([...readSavedAttachmentIds(sessions)], [a.id]);
  assert.deepEqual(sweepOrphans(dir, readSavedAttachmentIds(sessions)), [b.id]);
});

test('a draft attachment survives the sweep for a week', () => {
  const dir = tmp();
  const draft = storeAttachment(dir, extracted());
  const sixDays = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000);
  fs.utimesSync(attachmentTextPath(dir, draft.id), sixDays, sixDays);
  assert.deepEqual(sweepOrphans(dir, new Set()), []);
  const eightDays = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
  fs.utimesSync(attachmentTextPath(dir, draft.id), eightDays, eightDays);
  assert.deepEqual(sweepOrphans(dir, new Set()), [draft.id]);
});

test('the orphan sweep removes old unreferenced text files only', () => {
  const dir = tmp();
  const referenced = storeAttachment(dir, extracted());
  const oldOrphan = storeAttachment(dir, extracted());
  const freshOrphan = storeAttachment(dir, extracted());
  fs.writeFileSync(path.join(dir, 'notes.md'), 'not ours');
  const old = new Date(Date.now() - 2 * ORPHAN_MAX_AGE_MS);
  fs.utimesSync(attachmentTextPath(dir, oldOrphan.id), old, old);
  fs.utimesSync(attachmentTextPath(dir, referenced.id), old, old);
  const removed = sweepOrphans(dir, new Set([referenced.id]));
  assert.deepEqual(removed, [oldOrphan.id]);
  assert.deepEqual(fs.readdirSync(dir).sort(), [`${freshOrphan.id}.txt`, `${referenced.id}.txt`, 'notes.md'].sort());
  assert.deepEqual(sweepOrphans(path.join(dir, 'missing'), new Set()), []);
});

test('extractFiles stores each readable document and reports the rest by name', async () => {
  const dir = tmp();
  const calls = [];
  const runExtract = async (file) => {
    calls.push(file);
    if (file.endsWith('locked.pdf')) {
      const err = new Error('extract-attachment exited with code 1');
      err.stdout = JSON.stringify({ success: false, code: 'encrypted', error: 'Encrypted or password-protected PDFs are not supported yet.' });
      throw err;
    }
    if (file.endsWith('crash.pdf')) throw new Error('boom');
    if (file.endsWith('slow.pdf')) { const err = new Error('This file took too long to read.'); err.code = 'timeout'; throw err; }
    return JSON.stringify({ success: true, name: path.basename(file), kind: 'pdf', chars: 3, text: 'abc', truncated: false });
  };
  const { attachments, errors } = await extractFiles(dir, ['/docs/ok.pdf', '/docs/locked.pdf', '/docs/photo.png', '/docs/crash.pdf', '/docs/slow.pdf'], { runExtract, realpath: async (p) => p });
  assert.equal(attachments.length, 1);
  assert.equal(attachments[0].name, 'ok.pdf');
  assert.equal(readAttachmentText(dir, attachments[0].id), 'abc');
  assert.deepEqual(errors, [
    { name: 'locked.pdf', code: 'encrypted', error: 'Encrypted or password-protected PDFs are not supported yet.' },
    { name: 'photo.png', code: 'unsupported', error: 'Only these document types can be attached: .pdf, .docx, .txt, .md, .csv.' },
    { name: 'crash.pdf', code: 'unreadable', error: 'The document could not be read.' },
    { name: 'slow.pdf', code: 'timeout', error: 'This file took too long to read.' },
  ]);
  // The unsupported file never reaches the backend.
  assert.deepEqual(calls, ['/docs/ok.pdf', '/docs/locked.pdf', '/docs/crash.pdf', '/docs/slow.pdf']);
});

function fakeProc() {
  const proc = new EventEmitter();
  proc.stdout = new PassThrough();
  proc.stderr = new PassThrough();
  proc.killed = 0;
  proc.kill = () => { proc.killed += 1; };
  return proc;
}

test('makeRunExtract runs extract-attachment as its own process and kills it after the timeout', async () => {
  let proc;
  let spawned;
  const spawn = (backend, args, options) => { spawned = { backend, args, options }; proc = fakeProc(); return proc; };
  const run = makeRunExtract({ spawn, backend: () => '/bundle/stenoai', cwd: '/bundle', env: { A: '1' }, timeoutMs: 50 });

  // Success: stdout is the result.
  const ok = run('/docs/a.pdf');
  assert.deepEqual(spawned, { backend: '/bundle/stenoai', args: ['extract-attachment', '/docs/a.pdf'], options: { cwd: '/bundle', env: { A: '1' }, windowsHide: true } });
  proc.stdout.write('{"success":true}');
  proc.emit('close', 0);
  assert.equal(await ok, '{"success":true}');

  // A character split over two chunks arrives whole.
  const split = run('/docs/umlaut.pdf');
  const bytes = Buffer.from('{"text":"\u00fcber \u6f22"}');
  const cut = bytes.indexOf(0xc3) + 1;
  proc.stdout.write(bytes.subarray(0, cut));
  proc.stdout.write(bytes.subarray(cut));
  proc.emit('close', 0);
  assert.equal(await split, '{"text":"\u00fcber \u6f22"}');

  // A refusal: the CLI's JSON travels on the error.
  const refused = run('/docs/b.pdf');
  proc.stdout.write('{"success":false,"code":"unsupported","error":"no"}');
  proc.emit('close', 1);
  await assert.rejects(refused, (e) => e.stdout === '{"success":false,"code":"unsupported","error":"no"}');

  // Silence: killed at the deadline with a clear message.
  const slow = run('/docs/slow.pdf');
  await assert.rejects(slow, { code: 'timeout', message: 'This file took too long to read.' });
  assert.equal(proc.killed, 1);
  // A late close after the kill changes nothing.
  proc.emit('close', null);
});

test('a link is judged by the file it points to, and keeps the name the user chose', async () => {
  const dir = tmp();
  const calls = [];
  const runExtract = async (file) => {
    calls.push(file);
    return JSON.stringify({ success: true, name: path.basename(file), kind: 'text', chars: 2, text: 'hi', truncated: false });
  };
  const targets = { '/docs/link.txt': '/other/real.md', '/docs/key.txt': '/home/me/.ssh/id_rsa' };
  const realpath = async (p) => {
    if (!targets[p]) throw Object.assign(new Error('gone'), { code: 'ENOENT' });
    return targets[p];
  };
  const { attachments, errors } = await extractFiles(dir, ['/docs/link.txt', '/docs/key.txt', '/docs/gone.txt'], { runExtract, realpath });
  assert.deepEqual(calls, ['/other/real.md']);
  assert.deepEqual(attachments.map((a) => a.name), ['link.txt']);
  assert.deepEqual(errors.map((e) => [e.name, e.code]), [['key.txt', 'unsupported'], ['gone.txt', 'missing']]);
});

test('text over the cap is cut and marked, whatever the backend said', () => {
  const out = parseExtraction(JSON.stringify({ success: true, name: 'a.txt', kind: 'text', text: 'x'.repeat(300_001), truncated: false }));
  assert.equal(out.chars, 300_000);
  assert.equal(out.truncated, true);
});

test('display names lose control characters, newlines and path prefixes', () => {
  assert.equal(cleanName('line one\nline two.pdf'), 'line one line two.pdf');
  assert.equal(cleanName('a\u0000b\u001fc.txt'), 'a b c.txt');
  assert.equal(cleanName('C:\\Users\\me\\brief.docx'), 'brief.docx');
  assert.equal(cleanName('/tmp/x/notes.md'), 'notes.md');
  assert.equal(cleanName(''), 'document');
  assert.equal(cleanName('x'.repeat(400)).length, 255);
});

test('validatePaths wants a bounded list of absolute paths, normalised per platform', () => {
  assert.deepEqual(validatePaths(['/a/b.pdf'], 'darwin'), ['/a/b.pdf']);
  assert.deepEqual(validatePaths(['/a/../b.pdf'], 'linux'), ['/b.pdf']);
  assert.throws(() => validatePaths([], 'darwin'), /No files/);
  assert.throws(() => validatePaths('x', 'darwin'), /No files/);
  assert.throws(() => validatePaths(['relative.pdf'], 'darwin'), /Invalid file path/);
  assert.throws(() => validatePaths([1], 'darwin'), /Invalid file path/);
  assert.throws(() => validatePaths(['/a/b\0.pdf'], 'darwin'), /Invalid file path/);
  assert.throws(() => validatePaths(Array(6).fill('/a.pdf'), 'darwin'), /up to 5 files/);
  // Windows: drive letters and UNC paths are absolute; backslashes are kept;
  // ".." segments collapse; a bare relative path is refused.
  assert.deepEqual(validatePaths(['C:\\Users\\me\\docs\\a.pdf'], 'win32'), ['C:\\Users\\me\\docs\\a.pdf']);
  assert.deepEqual(validatePaths(['C:\\Users\\me\\..\\a.pdf'], 'win32'), ['C:\\Users\\a.pdf']);
  assert.deepEqual(validatePaths(['\\\\server\\share\\a.pdf'], 'win32'), ['\\\\server\\share\\a.pdf']);
  assert.throws(() => validatePaths(['docs\\a.pdf'], 'win32'), /Invalid file path/);
  assert.throws(() => validatePaths(['C:a.pdf'], 'win32'), /Invalid file path/);
  // A Windows path is not absolute on POSIX.
  assert.throws(() => validatePaths(['C:\\Users\\me\\a.pdf'], 'darwin'), /Invalid file path/);
  // Ids never accept separators of either kind, so a text path cannot leave the dir.
  const dir = tmp();
  for (const bad of ['..\\x', 'a\\b', 'C:\\x', '..']) assert.throws(() => attachmentTextPath(dir, bad), /Invalid attachment id/);
});

test('the IPC handlers: pick extracts the chosen files, cancel is not an error, remove and read check ids', async () => {
  const dir = tmp();
  const handlers = new Map();
  const ipcMain = { handle: (channel, fn) => handlers.set(channel, fn) };
  let dialogResult = { canceled: true, filePaths: [] };
  const dialog = { showOpenDialog: async (_win, options) => { dialog.options = options; return dialogResult; } };
  const runExtract = async (file) => JSON.stringify({ success: true, name: path.basename(file), kind: 'text', chars: 2, text: 'hi', truncated: false });
  registerChatAttachmentsIpc({ ipcMain, dialog, getMainWindow: () => ({}), runExtract, attachmentsDir: () => dir });
  assert.deepEqual([...handlers.keys()].sort(), ['chat-attachment-add', 'chat-attachment-pick', 'chat-attachment-read', 'chat-attachment-remove']);

  assert.deepEqual(await handlers.get('chat-attachment-pick')({}), { success: true, cancelled: true, attachments: [], errors: [] });
  assert.deepEqual(dialog.options.filters, [{ name: 'Documents', extensions: ['pdf', 'docx', 'txt', 'md', 'csv'] }]);
  assert.ok(dialog.options.properties.includes('multiSelections'));

  const docs = tmp();
  const doc = (name) => { const file = path.join(docs, name); fs.writeFileSync(file, 'hi'); return file; };
  dialogResult = { canceled: false, filePaths: [doc('a.txt')] };
  const picked = await handlers.get('chat-attachment-pick')({});
  assert.equal(picked.success, true);
  assert.equal(picked.attachments.length, 1);
  assert.equal(picked.attachments[0].name, 'a.txt');
  assert.deepEqual(picked.errors, []);

  // Only as many files as the composer has room for are read.
  dialogResult = { canceled: false, filePaths: [doc('c.txt'), doc('d.txt'), doc('e.txt')] };
  const some = await handlers.get('chat-attachment-pick')({}, 2);
  assert.deepEqual(some.attachments.map((a) => a.name), ['c.txt', 'd.txt']);
  assert.deepEqual(some.errors.map((e) => e.code), ['too-many']);

  const added = await handlers.get('chat-attachment-add')({}, [doc('b.md')]);
  assert.equal(added.attachments[0].name, 'b.md');
  assert.equal((await handlers.get('chat-attachment-add')({}, ['nope'])).success, false);

  const read = await handlers.get('chat-attachment-read')({}, added.attachments[0].id);
  assert.deepEqual(read, { success: true, text: 'hi' });
  assert.equal((await handlers.get('chat-attachment-read')({}, '../x')).success, false);
  assert.equal((await handlers.get('chat-attachment-read')({}, 'att-missing')).success, false);

  assert.deepEqual(await handlers.get('chat-attachment-remove')({}, added.attachments[0].id), { success: true, removed: true });
  assert.equal(fs.existsSync(attachmentTextPath(dir, added.attachments[0].id)), false);
  assert.equal((await handlers.get('chat-attachment-remove')({}, '../x')).success, false);
});
