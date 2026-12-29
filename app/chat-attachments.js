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
const { StringDecoder } = require('string_decoder');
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
// A file no saved chat refers to may still be a draft in a composer: it is
// kept for a week before the launch sweep treats it as a leftover.
const ORPHAN_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// extract-attachment is one subprocess per file; a document that keeps the
// parser busy this long is refused rather than left running.
const EXTRACT_TIMEOUT_MS = 60_000;
const NAME_NOISE = /[\x00-\x1f\x7f\u2028\u2029]+/g;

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

/** A display name fit for a card and a prompt header: one line, no control characters, bounded. */
function cleanName(name) {
  // Split on both separators: a Windows path arriving on macOS keeps its backslashes.
  const base = String(name || '').split(/[\\/]/).pop();
  const clean = base.replace(NAME_NOISE, ' ').replace(/\s+/g, ' ').trim();
  return (clean || 'document').slice(0, MAX_NAME_CHARS);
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
 * stored text files: `[{ id, name, path, truncated? }]`, in the order given, at most
 * MAX_ATTACHMENTS_PER_REQUEST. An id whose file is gone stays in the list: the
 * backend skips it and the answer's trace says that a document was missing.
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
    out.push({ id: item.id, name: cleanName(item.name), path: file, ...(item.truncated === true ? { truncated: true } : {}) });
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

/**
 * The attachment ids the saved chat sessions file refers to. Returns null when
 * the file cannot be read or parsed: callers then skip cleanup, because
 * "nothing is referenced" and "we could not tell" must not be confused (a
 * corrupt sessions file would otherwise delete every attachment). No file at
 * all means no chat was ever saved.
 */
function readSavedAttachmentIds(sessionsPath) {
  let raw;
  try {
    raw = fs.readFileSync(sessionsPath, 'utf8');
  } catch (err) {
    return err.code === 'ENOENT' ? new Set() : null;
  }
  try {
    const blob = JSON.parse(raw);
    if (!blob || typeof blob !== 'object' || !Array.isArray(blob.sessions)) return null;
    return referencedAttachmentIds(blob);
  } catch (_) {
    return null;
  }
}

/**
 * When the newest damaged history that was set aside next to the sessions file
 * (chat-sessions-store.js) was last written, or 0 without one. Someone may
 * still restore it, so attachments it can refer to, the ones stored by then,
 * are not cleaned up. Infinity when that cannot be told.
 */
function damagedHistoryTime(sessionsPath) {
  const dir = path.dirname(sessionsPath);
  const setAside = `${path.basename(sessionsPath)}.corrupt-`;
  try {
    const times = fs.readdirSync(dir)
      .filter((name) => name.startsWith(setAside))
      .map((name) => fs.statSync(path.join(dir, name)).mtimeMs);
    return Math.max(0, ...times);
  } catch (err) {
    return err.code === 'ENOENT' ? 0 : Infinity;
  }
}

/**
 * Delete the text of attachments a save dropped: referenced before, not after.
 * Skipped when "before" is unknown, and for texts stored up to `protectedUntil`
 * (damagedHistoryTime).
 */
function pruneUnreferenced(dir, beforeIds, afterIds, { protectedUntil = 0 } = {}) {
  const removed = [];
  if (!beforeIds || !afterIds) return removed;
  for (const id of beforeIds) {
    if (afterIds.has(id)) continue;
    try {
      if (protectedUntil && fs.statSync(attachmentTextPath(dir, id)).mtimeMs <= protectedUntil) continue;
      if (removeAttachment(dir, id)) removed.push(id);
    } catch (_) {
      // Best effort: a locked file is retried by the next sweep.
    }
  }
  return removed;
}

/**
 * Delete text files no chat refers to that are older than a week: leftovers
 * of a crash between attaching and sending. A fresh file may belong to a
 * composer that has not sent yet, so it is kept.
 */
function sweepOrphans(dir, referencedIds, { now = Date.now(), maxAgeMs = ORPHAN_MAX_AGE_MS, protectedUntil = 0 } = {}) {
  // Unknown references (unreadable sessions file): sweep nothing.
  if (!referencedIds) return [];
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
      if (now - stat.mtimeMs < maxAgeMs || stat.mtimeMs <= protectedUntil) continue;
      fs.unlinkSync(path.join(dir, name));
      removed.push(id);
    } catch (_) {
      // Skip what cannot be read or removed right now.
    }
  }
  return removed;
}

/**
 * Run `extract-attachment <file>` as its own subprocess with a kill timeout.
 * Resolves stdout; rejects with err.stdout set (the CLI's JSON refusal) on a
 * non-zero exit, or err.code = 'timeout' when the file took too long to read.
 * backend / cwd / env may be values or functions (resolved per call, like the
 * other backend spawns in main.js).
 */
function makeRunExtract({ spawn, backend, cwd, env, timeoutMs = EXTRACT_TIMEOUT_MS }) {
  const resolve = (v) => (typeof v === 'function' ? v() : v);
  return (filePath) => new Promise((resolvePromise, reject) => {
    let done = false;
    let stdout = '';
    let stderr = '';
    // A character may straddle two chunks: decode the stream, not each chunk.
    const decoder = new StringDecoder('utf8');
    const proc = spawn(resolve(backend), ['extract-attachment', filePath], { cwd: resolve(cwd), env: resolve(env), windowsHide: true });
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      fn(value);
    };
    const timer = setTimeout(() => {
      try { proc.kill(); } catch (_) {}
      const err = new Error('This file took too long to read.');
      err.code = 'timeout';
      finish(reject, err);
    }, timeoutMs);
    proc.stdout.on('data', (d) => { if (stdout.length < 4 * MAX_TEXT_CHARS) stdout += decoder.write(d); });
    proc.stderr.on('data', (d) => { if (stderr.length < 8192) stderr += d.toString('utf8'); });
    proc.on('error', (e) => finish(reject, e));
    proc.on('close', (code) => {
      if (code === 0) return finish(resolvePromise, stdout);
      const err = new Error(`extract-attachment exited with code ${code}`);
      err.stdout = stdout;
      err.stderr = stderr;
      finish(reject, err);
    });
  });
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
  // Our own refusals carry a sentence; a system error (ENOSPC, EACCES) carries
  // a path and stays in the log.
  if (err && err.code === 'timeout') return { error: err.message, code: err.code };
  if (err && err.code === 'ENOSPC') return { error: 'There is not enough disk space to attach this file.', code: 'disk-full' };
  return { error: 'The document could not be read.', code: 'unreadable' };
}

/**
 * Extract and store each file. Resolves { attachments, errors } so one bad
 * file in a drop does not lose the others; errors carry the file name and a
 * sentence the composer can show.
 */
async function extractFiles(dir, filePaths, { runExtract, realpath = fs.promises.realpath }) {
  const attachments = [];
  const errors = [];
  for (const filePath of filePaths) {
    const name = cleanName(filePath);
    const supported = (file) => SUPPORTED_EXTENSIONS.includes(path.extname(file).slice(1).toLowerCase());
    // The type is checked on the file a link points to as well, so a link
    // named notes.txt cannot hand over some other kind of file.
    let target = filePath;
    if (supported(filePath)) {
      try {
        target = await realpath(filePath);
      } catch (_) {
        errors.push({ name, code: 'missing', error: 'This file could not be found.' });
        continue;
      }
    }
    if (!supported(target)) {
      errors.push({ name, code: 'unsupported', error: UNSUPPORTED });
      continue;
    }
    try {
      // The card shows the name the user chose, not the link target's.
      attachments.push(storeAttachment(dir, { ...parseExtraction(await runExtract(target)), name }));
    } catch (err) {
      errors.push({ name, ...failureFromError(err) });
    }
  }
  return { attachments, errors };
}

/**
 * A bounded list of absolute file paths, normalised for the platform (so a
 * Windows path keeps its drive letter and loses "..\" segments). Relative
 * paths, empty strings and non-strings are refused.
 */
function validatePaths(paths, platform = process.platform) {
  if (!Array.isArray(paths) || paths.length === 0) throw new Error('No files to attach.');
  if (paths.length > MAX_FILES_PER_ADD) throw new Error(`Attach up to ${MAX_FILES_PER_ADD} files at a time.`);
  const impl = platform === 'win32' ? path.win32 : path.posix;
  return paths.map((p) => {
    if (typeof p !== 'string' || !p || p.length > 4096 || p.includes('\0')) throw new Error('Invalid file path.');
    const normalised = impl.normalize(p);
    if (!impl.isAbsolute(normalised)) throw new Error('Invalid file path.');
    return normalised;
  });
}

module.exports = {
  ATTACHMENTS_DIRNAME,
  MAX_ATTACHMENTS_PER_REQUEST,
  MAX_FILES_PER_ADD,
  EXTRACT_TIMEOUT_MS,
  ORPHAN_MAX_AGE_MS,
  readSavedAttachmentIds,
  damagedHistoryTime,
  makeRunExtract,
  cleanName,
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
