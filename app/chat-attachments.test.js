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
  MAX_ATTACHMENTS_PER_REQUEST,
} = require('./chat-attachments');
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

test('resolveAttachments maps ids to existing files, caps the count and rejects junk', () => {
  const dir = tmp();
  const a = storeAttachment(dir, extracted({ name: 'a.pdf' }));
  const b = storeAttachment(dir, extracted({ name: 'b.docx', kind: 'docx' }));
  assert.deepEqual(resolveAttachments(dir, undefined), []);
  const resolved = resolveAttachments(dir, [
    { id: a.id, name: 'a.pdf' },
    { id: a.id, name: 'a.pdf' }, // duplicate ignored
    { id: b.id, name: '../../b.docx' },
    { id: 'att-gone', name: 'gone.pdf' }, // no file: dropped, not fatal
  ]);
  assert.deepEqual(resolved, [
    { id: a.id, name: 'a.pdf', path: attachmentTextPath(dir, a.id) },
    { id: b.id, name: 'b.docx', path: attachmentTextPath(dir, b.id) },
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

test('the orphan sweep removes old unreferenced text files only', () => {
  const dir = tmp();
  const referenced = storeAttachment(dir, extracted());
  const oldOrphan = storeAttachment(dir, extracted());
  const freshOrphan = storeAttachment(dir, extracted());
  fs.writeFileSync(path.join(dir, 'notes.md'), 'not ours');
  const old = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000);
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
  const runPythonScript = async (_script, args) => {
    calls.push(args);
    const file = args[1];
    if (file.endsWith('locked.pdf')) {
      const err = new Error('Python script failed with code 1: ');
      err.stdout = JSON.stringify({ success: false, code: 'encrypted', error: 'This PDF is password protected.' });
      throw err;
    }
    if (file.endsWith('crash.pdf')) throw new Error('boom');
    return JSON.stringify({ success: true, name: path.basename(file), kind: 'pdf', chars: 3, text: 'abc', truncated: false });
  };
  const { attachments, errors } = await extractFiles(dir, ['/docs/ok.pdf', '/docs/locked.pdf', '/docs/photo.png', '/docs/crash.pdf'], { runPythonScript });
  assert.equal(attachments.length, 1);
  assert.equal(attachments[0].name, 'ok.pdf');
  assert.equal(readAttachmentText(dir, attachments[0].id), 'abc');
  assert.deepEqual(errors, [
    { name: 'locked.pdf', code: 'encrypted', error: 'This PDF is password protected.' },
    { name: 'photo.png', code: 'unsupported', error: 'Only these document types can be attached: .pdf, .docx, .txt, .md, .csv.' },
    { name: 'crash.pdf', code: 'unreadable', error: 'The document could not be read.' },
  ]);
  // The unsupported file never reaches the backend.
  assert.deepEqual(calls.map((a) => a[1]), ['/docs/ok.pdf', '/docs/locked.pdf', '/docs/crash.pdf']);
  assert.deepEqual(calls.map((a) => a[0]), ['extract-attachment', 'extract-attachment', 'extract-attachment']);
});

test('validatePaths wants a bounded list of absolute paths', () => {
  assert.deepEqual(validatePaths(['/a/b.pdf']), ['/a/b.pdf']);
  assert.throws(() => validatePaths([]), /No files/);
  assert.throws(() => validatePaths('x'), /No files/);
  assert.throws(() => validatePaths(['relative.pdf']), /Invalid file path/);
  assert.throws(() => validatePaths([1]), /Invalid file path/);
  assert.throws(() => validatePaths(Array(6).fill('/a.pdf')), /up to 5 files/);
});

test('the IPC handlers: pick extracts the chosen files, cancel is not an error, remove and read check ids', async () => {
  const dir = tmp();
  const handlers = new Map();
  const ipcMain = { handle: (channel, fn) => handlers.set(channel, fn) };
  let dialogResult = { canceled: true, filePaths: [] };
  const dialog = { showOpenDialog: async (_win, options) => { dialog.options = options; return dialogResult; } };
  const runPythonScript = async (_s, args) => JSON.stringify({ success: true, name: path.basename(args[1]), kind: 'text', chars: 2, text: 'hi', truncated: false });
  registerChatAttachmentsIpc({ ipcMain, dialog, getMainWindow: () => ({}), runPythonScript, attachmentsDir: () => dir });
  assert.deepEqual([...handlers.keys()].sort(), ['chat-attachment-add', 'chat-attachment-pick', 'chat-attachment-read', 'chat-attachment-remove']);

  assert.deepEqual(await handlers.get('chat-attachment-pick')({}), { success: true, cancelled: true, attachments: [], errors: [] });
  assert.deepEqual(dialog.options.filters, [{ name: 'Documents', extensions: ['pdf', 'docx', 'txt', 'md', 'csv'] }]);
  assert.ok(dialog.options.properties.includes('multiSelections'));

  dialogResult = { canceled: false, filePaths: ['/docs/a.txt'] };
  const picked = await handlers.get('chat-attachment-pick')({});
  assert.equal(picked.success, true);
  assert.equal(picked.attachments.length, 1);
  assert.equal(picked.attachments[0].name, 'a.txt');
  assert.deepEqual(picked.errors, []);

  const added = await handlers.get('chat-attachment-add')({}, ['/docs/b.md']);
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
