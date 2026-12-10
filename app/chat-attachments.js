'use strict';

/**
 * Documents attached to a chat (PDF, .docx, .txt, .md, .csv).
 *
 * The flow is: the renderer asks for a file (picker, drop or paste) → main
 * runs the backend's `extract-attachment` on it → the extracted TEXT is stored
 * at <userData>/chat-attachments/<id>.txt → the renderer keeps only
 * `{ id, name, kind, chars, truncated }` on the chat message. The original
 * file is read once and never copied. When a later question is asked, main
 * resolves the message's attachment ids back to those text files and passes
 * their paths to the backend (src/chat_query.py), which fits them into the
 * prompt budget.
 *
 * Ids are generated here and validated on every path they come back on, so
 * a renderer value can never escape the attachments directory. Text files are
 * deleted when the renderer removes a pending attachment, when a saved chat
 * no longer references them (save-chat-sessions diffs the referenced ids), and
 * on a startup sweep of files no chat refers to.
 *
 * The IPC handlers live in chat-attachments-ipc.js; this module is pure
 * (fs + the backend invoker it is handed) so `node --test` covers it.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { writeFileAtomicSync } = require('./atomic-write');

const ATTACHMENTS_DIRNAME = 'chat-attachments';
/** Documents sent with one question (also the backend's MAX_ATTACHMENTS). */
const MAX_ATTACHMENTS_PER_REQUEST = 5;
/** Files accepted from one pick / drop / paste. */
const MAX_FILES_PER_ADD = 5;
const MAX_TEXT_CHARS = 300_000;
const MAX_NAME_CHARS = 255;
const ATTACHMENT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const SUPPORTED_EXTENSIONS = ['pdf', 'docx', 'txt', 'md', 'csv'];
const KINDS = new Set(['pdf', 'docx', 'text', 'markdown', 'csv']);
const ORPHAN_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const UNSUPPORTED = `Only these document types can be attached: ${SUPPORTED_EXTENSIONS.map((e) => `.${e}`).join(', ')}.`;

function isValidAttachmentId(id) {
  return typeof id === 'string' && ATTACHMENT_ID.test(id);
}

function newAttachmentId() {
  return `att-${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}`;
}

/** The text file for an id; throws for an id that is not ours. */
function attachmentTextPath(dir, id) {
  if (!isValidAttachmentId(id)) throw new Error('Invalid attachment id');
  const root = path.resolve(dir);
  const file = path.resolve(root, `${id}.txt`);
  // Belt and braces: the id pattern already excludes separators and dots.
  if (path.dirname(file) !== root) throw new Error('Invalid attachment id');
  return file;
}

function cleanName(name) {
  const base = path.basename(String(name || '')).trim();
  return (base || 'document').slice(0, MAX_NAME_CHARS);
}

/** Validate what the backend printed for one file. */
function parseExtraction(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(String(stdout || '').trim());
  } catch (_) {
    throw new Error('The document could not be read.');
  }
  if (!parsed || typeof parsed !== 'object') throw new Error('The document could not be read.');
  if (parsed.success !== true) {
    const err = new Error(typeof parsed.error === 'string' && parsed.error ? parsed.error : 'The document could not be read.');
    if (typeof parsed.code === 'string') err.code = parsed.code;
    throw err;
  }
  if (typeof parsed.text !== 'string' || !parsed.text.trim()) throw new Error('No text was found in this file.');
  if (!KINDS.has(parsed.kind)) throw new Error(UNSUPPORTED);
  const text = parsed.text.slice(0, MAX_TEXT_CHARS);
  return {
    name: cleanName(parsed.name),
    kind: parsed.kind,
    text,
    chars: text.length,
    truncated: parsed.truncated === true || text.length < parsed.text.length,
  };
}

/** Store extracted text; returns the record the chat message keeps. */
function storeAttachment(dir, extracted) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const id = newAttachmentId();
  writeFileAtomicSync(attachmentTextPath(dir, id), extracted.text);
  return { id, name: extracted.name, kind: extracted.kind, chars: extracted.chars, truncated: extracted.truncated === true };
}

function removeAttachment(dir, id) {
  if (!isValidAttachmentId(id)) return false;
  try {
    fs.unlinkSync(attachmentTextPath(dir, id));
    return true;
  } catch (err) {
    if (err.code === 'ENOENT') return false;
    throw err;
  }
}

function readAttachmentText(dir, id, maxChars = MAX_TEXT_CHARS) {
  if (!isValidAttachmentId(id)) return null;
  try {
    return fs.readFileSync(attachmentTextPath(dir, id), 'utf8').slice(0, maxChars);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * The `attachments` a chat request may carry, validated and resolved to the
 * stored text files: `[{ id, name, path }]`, in the order given, at most
 * MAX_ATTACHMENTS_PER_REQUEST, dropping ids with no file (removed meanwhile).
 * Throws on a malformed list so the request fails loudly rather than quietly
 * answering without the document.
 */
function resolveAttachments(dir, list) {
  if (list == null) return [];
  if (!Array.isArray(list) || list.length > MAX_ATTACHMENTS_PER_REQUEST) throw new Error('Invalid attachments.');
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object' || !isValidAttachmentId(item.id) || typeof item.name !== 'string') {
      throw new Error('Invalid attachments.');
    }
    if (seen.has(item.id)) continue;
    seen.add(item.id);
    const file = attachmentTextPath(dir, item.id);
    if (!fs.existsSync(file)) continue;
    out.push({ id: item.id, name: cleanName(item.name), path: file });
  }
  return out;
}

/** Every attachment id a sessions blob refers to. */
function referencedAttachmentIds(blob) {
  const ids = new Set();
  const sessions = blob && Array.isArray(blob.sessions) ? blob.sessions : [];
  for (const session of sessions) {
    const messages = session && Array.isArray(session.messages) ? session.messages : [];
    for (const message of messages) {
      const attachments = message && Array.isArray(message.attachments) ? message.attachments : [];
      for (const a of attachments) if (a && isValidAttachmentId(a.id)) ids.add(a.id);
    }
  }
  return ids;
}

/** Delete the text of attachments a save dropped: referenced before, not after. */
function pruneUnreferenced(dir, beforeIds, afterIds) {
  const removed = [];
  for (const id of beforeIds) {
    if (afterIds.has(id)) continue;
    try {
      if (removeAttachment(dir, id)) removed.push(id);
    } catch (_) {
      // Best effort: a locked file is retried by the next sweep.
    }
  }
  return removed;
}

/**
 * Delete text files no chat refers to that are older than a day: leftovers
 * of a crash between attaching and sending. A fresh file may belong to a
 * composer that has not sent yet, so it is kept.
 */
function sweepOrphans(dir, referencedIds, { now = Date.now(), maxAgeMs = ORPHAN_MAX_AGE_MS } = {}) {
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch (_) {
    return [];
  }
  const removed = [];
  for (const name of names) {
    if (!name.endsWith('.txt')) continue;
    const id = name.slice(0, -4);
    if (!isValidAttachmentId(id) || referencedIds.has(id)) continue;
    try {
      const stat = fs.statSync(path.join(dir, name));
      if (now - stat.mtimeMs < maxAgeMs) continue;
      fs.unlinkSync(path.join(dir, name));
      removed.push(id);
    } catch (_) {
      // Skip what cannot be read or removed right now.
    }
  }
  return removed;
}

function failureFromError(err) {
  // runPythonScript rejects with the backend's stdout attached: the CLI prints
  // {success: false, code, error} right before exiting 1 for a refused file.
  try {
    const parsed = JSON.parse(String(err && err.stdout ? err.stdout : '').trim());
    if (parsed && parsed.success === false && typeof parsed.error === 'string') {
      return { error: parsed.error, code: typeof parsed.code === 'string' ? parsed.code : 'unreadable' };
    }
  } catch (_) {
    // Not the CLI's JSON refusal: fall through.
  }
  if (err && typeof err.code === 'string' && err.message) return { error: err.message, code: err.code };
  return { error: 'The document could not be read.', code: 'unreadable' };
}

/**
 * Extract and store each file. Resolves { attachments, errors } so one bad
 * file in a drop does not lose the others; errors carry the file name and a
 * sentence the composer can show.
 */
async function extractFiles(dir, filePaths, { runPythonScript }) {
  const attachments = [];
  const errors = [];
  for (const filePath of filePaths) {
    const name = cleanName(filePath);
    const ext = path.extname(filePath).slice(1).toLowerCase();
    if (!SUPPORTED_EXTENSIONS.includes(ext)) {
      errors.push({ name, code: 'unsupported', error: UNSUPPORTED });
      continue;
    }
    try {
      const stdout = await runPythonScript('simple_recorder.py', ['extract-attachment', filePath], true);
      attachments.push(storeAttachment(dir, parseExtraction(stdout)));
    } catch (err) {
      errors.push({ name, ...failureFromError(err) });
    }
  }
  return { attachments, errors };
}

function validatePaths(paths) {
  if (!Array.isArray(paths) || paths.length === 0) throw new Error('No files to attach.');
  if (paths.length > MAX_FILES_PER_ADD) throw new Error(`Attach up to ${MAX_FILES_PER_ADD} files at a time.`);
  for (const p of paths) {
    if (typeof p !== 'string' || !p || p.length > 4096 || !path.isAbsolute(p)) throw new Error('Invalid file path.');
  }
  return paths;
}

module.exports = {
  ATTACHMENTS_DIRNAME,
  MAX_ATTACHMENTS_PER_REQUEST,
  MAX_FILES_PER_ADD,
  isValidAttachmentId,
  newAttachmentId,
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
  SUPPORTED_EXTENSIONS,
};
