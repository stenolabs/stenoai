// Obsidian vault sync (#413) — one-way mirror of Steno notes into a vault folder.
//
// Steno stores each note as `<stem>_summary.md` (YAML-ish frontmatter + `##`
// sections + a transcript). This module mirrors the *note* (transcript dropped)
// into a user-chosen Obsidian vault folder as a readable `YYYY-MM-DD Title.md`,
// organised under subfolders that mirror Steno's folders.
//
// Design contract:
//   - DISK IS THE SOURCE OF TRUTH. Callers pass only a summary-file path; this
//     module re-reads the note and reconciles. One code path for every trigger
//     (pipeline save, title edit, folder move, backfill, reconcile).
//   - NEVER THROW INTO A CALLER. A failing vault write (unplugged drive, cloud
//     folder mid-conflict, read-only) must never break a note save or a delete
//     commit. Every public method swallows its own fs errors.
//   - ONE-WAY. Obsidian-side edits are never read back. If the vault copy was
//     edited externally (its bytes differ from what we last wrote), we SKIP the
//     overwrite and flag a conflict rather than clobber the user's edit — on
//     update AND on delete.
//   - Identity is the stem (stable across title/folder changes); the index maps
//     stem -> vault path so a rename moves the file instead of orphaning it.
//
// Off by default: syncNoteBySummaryPath returns immediately unless the cached
// config has the toggle on AND a vault path set, so the note lifecycle pays
// nothing when the feature is off.

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { userNotesLine } = require('./note-sections');

const SUMMARY_SUFFIX = '_summary.md';
const STATE_VERSION = 1;
// Windows reserved device names (case-insensitive, with or without extension).
const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

// ---------------------------------------------------------------------------
// Pure helpers (exported for unit tests — no fs, no Electron)
// ---------------------------------------------------------------------------

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// Windows transiently locks a freshly-written file (AV / search indexer), so a
// same-instant unlink or rename can throw EPERM/EBUSY. Retry briefly with a real
// synchronous sleep — mirrors the app's own delete path (commitPendingDelete).
// (fs.rmSync's maxRetries is ignored for single files, so we roll our own.)
function sleepMs(ms) {
  // Busy-wait, deliberately: SharedArrayBuffer/Atomics can be unavailable in the
  // Electron main process, and this only runs on a rare Windows lock retry.
  const end = Date.now() + ms;
  while (Date.now() < end) { /* spin */ }
}
function retryTransient(fn, tries = 8) {
  for (let i = 0; ; i++) {
    try { return fn(); }
    catch (err) {
      const transient = err && ['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY'].includes(err.code);
      if (i >= tries - 1 || !transient) throw err;
      sleepMs(50 * (i + 1)); // escalating backoff, up to ~1.8s total
    }
  }
}
// Content hash of a file, null when there is none. Any other read error throws:
// a file that cannot be read may hold the user's edit.
function fileHash(p) {
  try { return sha256(fs.readFileSync(p)); }
  catch (err) { if (err.code === 'ENOENT') return null; throw err; }
}
// Whether a vault copy is there with a change by the user, as far as it can be read.
function isEdited(p, lastWrittenHash) {
  try {
    const hash = fileHash(p);
    return hash !== null && hash !== lastWrittenHash;
  } catch (_) { return false; }
}
// Delete a vault copy, but only while it still is what Steno wrote. That is
// checked again before every attempt: waiting out a lock gives the user time to
// save the file. Returns 'removed', 'absent' (nothing there), 'edited' (the
// user's by now, kept) or 'blocked' (locked or unreadable, so nobody can tell;
// the caller tries again later).
function removeOwnCopy(p, lastWrittenHash, tries) {
  try {
    return retryTransient(() => {
      const hash = fileHash(p);
      if (hash === null) return 'absent';
      if (hash !== lastWrittenHash) return 'edited';
      fs.unlinkSync(p);
      return 'removed';
    }, tries);
  } catch (err) { return err && err.code === 'ENOENT' ? 'absent' : 'blocked'; }
}

// Parse Steno's line-by-line frontmatter (NOT nested YAML — `folders:` is a
// one-line JSON array). Returns { fm, body }. Mirrors report_store._split_frontmatter.
function parseFrontmatter(raw) {
  if (!raw.startsWith('---')) return { fm: {}, body: raw };
  const rest = raw.slice(3);
  const end = rest.indexOf('\n---');
  if (end === -1) return { fm: {}, body: raw };
  const block = rest.slice(0, end);
  const body = rest.slice(end + 4).replace(/^(?:\r?\n)+/, '');
  const fm = {};
  for (const line of block.split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf(':');
    if (i === -1) continue;
    const key = t.slice(0, i).trim();
    let val = t.slice(i + 1).trim();
    if (val.length >= 2 && val[0] === '"' && val[val.length - 1] === '"') {
      val = val.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    }
    fm[key] = val;
  }
  return { fm, body };
}

// Return the text of a `## <heading>` section (up to the next `## ` or EOF),
// or '' if absent. Matches a line that IS the heading after trim.
function sectionText(body, heading) {
  const lines = body.split('\n');
  const out = [];
  let inside = false;
  const notesAt = userNotesLine(lines);
  for (const [i, line] of lines.entries()) {
    const m = (notesAt === -1 || i <= notesAt) && line.match(/^##\s+(.+?)\s*$/);
    if (m) {
      if (inside) break;
      if (m[1].toLowerCase() === heading.toLowerCase()) { inside = true; continue; }
    } else if (inside) {
      out.push(line);
    }
  }
  return out.join('\n').trim();
}

// Body with the named `## <heading>` section removed (heading + content, up to
// the next `## ` or EOF). Used to strip `## Transcript` from the vault copy.
// Every such section goes: a note can also hold one that a model wrote.
function stripSection(body, heading) {
  const lines = body.split('\n');
  const out = [];
  let dropping = false;
  for (const line of lines) {
    const m = line.match(/^##\s+(.+?)\s*$/);
    if (m) {
      dropping = m[1].toLowerCase() === heading.toLowerCase();
      if (dropping) continue;
    }
    if (!dropping) out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

function yamlQuote(v) {
  return '"' + String(v).replace(/\\/g, '\\\\').replace(/"/g, '\\"')
    .replace(/\r?\n/g, ' ') + '"';
}

// Filesystem-safe filename *segment* for macOS + Windows. Never returns '.' /
// '..' / '' — a folder named ".." must not let a write escape the vault via
// path.join (folder names are unvalidated in src/folders.py). Strips leading
// AND trailing dots/spaces so pure-dot names collapse, then falls back to a
// sanitized stem, then to '_'.
function sanitizeFilename(name, stem) {
  const clean = (v) => String(v || '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s]+|[.\s]+$/g, ''); // no leading/trailing dot/space (kills '.'/'..')
  let s = clean(name) || clean(stem) || '_';
  if (process.platform === 'win32' && WIN_RESERVED.test(s)) s = '_' + s;
  if (s.length > 180) s = s.slice(0, 180).replace(/[.\s]+$/, '') || '_';
  return s;
}

// `YYYY-MM-DD Title.md`. When a *different* note already owns that name
// (collision), append the stem — and keep probing suffixed candidates so even
// a second pre-existing collision is never clobbered.
function deriveFilename(dateStr, title, stem, isTaken) {
  const base = [dateStr, sanitizeFilename(title, stem)].filter(Boolean).join(' ');
  let name = `${base}.md`;
  const taken = (n) => typeof isTaken === 'function' && isTaken(n);
  if (taken(name)) {
    name = `${base} (${stem}).md`;
    for (let i = 2; taken(name); i += 1) name = `${base} (${stem}-${i}).md`;
  }
  return name;
}

// Build the vault-side note from a raw `<stem>_summary.md`. `resolveFolderName`
// maps a folder id -> name (or null). Returns { vaultBody, title, dateStr,
// folderName }.
function transformNote(raw, { stem, resolveFolderName }) {
  const { fm, body } = parseFrontmatter(raw);
  const title = fm.title || stem;
  // Only a well-formed YYYY-MM-DD becomes part of the filename — a hand-edited
  // date must never inject path separators / '..' into the vault path.
  const rawDate = fm.date ? String(fm.date).slice(0, 10) : '';
  const dateStr = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : '';
  let folderIds = [];
  if (fm.folders) {
    try { folderIds = JSON.parse(fm.folders); } catch (_) { folderIds = []; }
  }
  const folderName = folderIds.length && typeof resolveFolderName === 'function'
    ? resolveFolderName(folderIds[0]) : null;
  const participants = sectionText(body, 'Participants')
    .split(',').map((p) => p.trim()).filter(Boolean);

  const props = [
    `title: ${yamlQuote(title)}`,
    dateStr ? `date: ${dateStr}` : null,
    folderName ? `folder: ${yamlQuote(folderName)}` : null,
  ].filter(Boolean);
  const partBlock = participants.length
    ? 'participants:\n' + participants.map((p) => `  - ${yamlQuote(p)}`).join('\n')
    : null;
  const fmOut = ['---', ...props, partBlock, 'source: Steno',
    `steno_stem: ${yamlQuote(stem)}`, '---'].filter(Boolean).join('\n');

  const vaultBody = fmOut + '\n\n' + stripSection(body, 'Transcript');
  return { vaultBody, title, dateStr, folderName };
}

// ---------------------------------------------------------------------------
// The stateful engine
// ---------------------------------------------------------------------------

function registerObsidianSync({
  getUserDataDir,
  getAllowedBaseDirs,
  validateSafeFilePath,
  resolveFoldersJsonPath,
  trashItem,
  sendDebugLog = () => {},
} = {}) {
  let cached = { enabled: false, vaultPath: '' };
  let backfilling = false;
  let backfillQueued = false;

  const log = (msg) => { try { sendDebugLog(`[obsidian-sync] ${msg}`); } catch (_) {} };
  const currentVaultPath = () => cached.vaultPath ? path.resolve(cached.vaultPath) : '';

  function setCachedConfig(cfg) {
    cached = { enabled: !!(cfg && cfg.enabled), vaultPath: (cfg && cfg.vaultPath) || '' };
    // Compare persisted identity, including on the first config read after a
    // restart. Keep the full path: two targets can have the same folder name.
    try {
      const idx = loadIndex();
      if (idx.failureVaultPath !== currentVaultPath()) saveIndex(idx);
    } catch (_) { /* best effort */ }
  }
  function getCachedConfig() { return cached; }
  function isActive() { return cached.enabled && !!cached.vaultPath; }

  const statePath = () => path.join(getUserDataDir(), '.obsidian-sync-state.json');

  function loadIndex() {
    try {
      const d = JSON.parse(fs.readFileSync(statePath(), 'utf8'));
      if (d && typeof d === 'object') {
        return releaseSharedFiles({
          version: STATE_VERSION,
          notes: d.notes || {},
          conflicts: d.conflicts || {},
          editedCopies: d.editedCopies || {},
          failureVaultPath: d.failureVaultPath || '',
          // Legacy failures without an identity cannot safely be attributed to
          // this vault. Retain the note index and its conflict/delete guards.
          failures: d.failureVaultPath === currentVaultPath() && d.failures &&
            typeof d.failures === 'object' ? d.failures : {},
          // Replaces the earlier `stale` list. Its bare relative paths named
          // neither the vault nor what Steno wrote there, so nothing on it can
          // be deleted safely: leaving a duplicate beats removing a user's file.
          pendingDeletes: Array.isArray(d.pendingDeletes) ? d.pendingDeletes : [],
        });
      }
    } catch (_) { /* missing or corrupt → fresh */ }
    return {
      version: STATE_VERSION, notes: {}, conflicts: {}, editedCopies: {}, failures: {},
      failureVaultPath: currentVaultPath(), pendingDeletes: [],
    };
  }

  // Names that may be one file: macOS and Windows do not tell `One.md` from
  // `one.md`, macOS not even `ß` from `ss`. Some that every drive keeps apart are
  // among them too, so only `isOneFile` says what this vault does.
  const folded = new Map();
  function foldName(vaultRelPath) {
    if (typeof vaultRelPath !== 'string') return null; // damaged state
    if (!folded.has(vaultRelPath)) {
      folded.set(vaultRelPath, path.normalize(vaultRelPath)
        .normalize('NFKD').toLowerCase().toUpperCase().normalize('NFKD'));
    }
    return folded.get(vaultRelPath);
  }
  // True or false, or null when the drive does not tell: neither name is there,
  // it has no file numbers (some network drives), or the file has hard links and
  // so one number under several names. A symbolic link is a file of its own.
  function isOneFile(a, b) {
    if (a === b) return true;
    if (foldName(a) !== foldName(b)) return false;
    try {
      const [one, two] = [a, b].map((rel) => fs.lstatSync(
        path.join(currentVaultPath(), rel), { bigint: true, throwIfNoEntry: false },
      ));
      if (!one !== !two) return false;
      if (one && (one.dev !== two.dev || one.ino !== two.ino)) return false;
      return one && one.ino && one.nlink === 1n ? true : null;
    } catch (_) { return null; }
  }

  // Older versions did not record the vault of a conflict.
  const isInOtherVault = (conflict) =>
    !!conflict && (conflict.vaultPath ?? currentVaultPath()) !== currentVaultPath();

  // The state of an older version may name one file for two notes. Whose text it
  // holds cannot be told, so it is neither's: it stays as it is, like any file of
  // the user, and each note gets one of its own with the next sync. An entry that
  // is kept for a conflict in another vault says nothing about the files in this one.
  function releaseSharedFiles(idx) {
    const byName = new Map();
    const shared = new Set();
    for (const [stem, entry] of Object.entries(idx.notes)) {
      const name = foldName(entry?.vaultRelPath);
      if (name === null || isInOtherVault(idx.conflicts[stem])) continue;
      if (!byName.has(name)) { byName.set(name, [stem]); continue; }
      for (const other of byName.get(name)) {
        // A name alone proves nothing: in a vault that has neither file yet, or
        // whose drive is not connected, a drive that tells them apart keeps both.
        if (isOneFile(idx.notes[other].vaultRelPath, entry.vaultRelPath) !== false
          && fs.existsSync(path.join(currentVaultPath(), entry.vaultRelPath))) {
          shared.add(other).add(stem);
        }
      }
      byName.get(name).push(stem);
    }
    for (const stem of shared) {
      // A delete still queued for the file would take it away after all.
      const { vaultRelPath } = idx.notes[stem];
      idx.pendingDeletes = idx.pendingDeletes.filter((d) =>
        d?.vaultPath !== currentVaultPath() || isOneFile(d.vaultRelPath, vaultRelPath) === false);
      delete idx.notes[stem];
      delete idx.conflicts[stem];
    }
    return idx;
  }

  const isQueuedFor = (d, vaultRelPath) =>
    !!d && d.vaultPath === currentVaultPath() && d.vaultRelPath === vaultRelPath;
  // Every delete in the vault goes through here, so a copy is queued exactly as
  // long as its latest attempt was blocked. Once it is gone or the user's, nothing
  // may delete a file that turns up at that path later. Only this very copy: an
  // older one queued for the same path has its own attempt in the next drain.
  function deleteCopy(idx, { vaultRelPath, lastWrittenHash }, tries) {
    const result = removeOwnCopy(path.join(currentVaultPath(), vaultRelPath), lastWrittenHash, tries);
    // On a drive that is not connected every copy is absent, which says nothing
    // about what is there: what is queued stays, and nothing is added.
    if (result === 'absent' && !fs.existsSync(currentVaultPath())) return result;
    idx.pendingDeletes = idx.pendingDeletes.filter(
      (d) => !(isQueuedFor(d, vaultRelPath) && d.lastWrittenHash === lastWrittenHash),
    );
    if (result === 'blocked') {
      idx.pendingDeletes.push({ vaultPath: currentVaultPath(), vaultRelPath, lastWrittenHash });
    }
    return result;
  }
  // Vault copies whose unlink was blocked by a persistent Windows lock during a
  // rename/delete. Re-attempt them on every sync/reconcile so a transiently-
  // locked file is never permanently orphaned (self-healing). By then the user
  // may have switched vaults or edited the file, so each entry records the vault
  // and the hash of what Steno last wrote there.
  function drainPendingDeletes(idx) {
    const queued = idx.pendingDeletes;
    idx.pendingDeletes = queued.filter((d) => d && typeof d.vaultPath === 'string'
      && typeof d.vaultRelPath === 'string');
    for (const d of idx.pendingDeletes) {
      // Another vault's are retried once that vault is selected again. One
      // attempt: every sync comes by here, so waiting out a lock would only add
      // up while a large history is reconciled.
      if (d.vaultPath === currentVaultPath()) deleteCopy(idx, d, 1);
    }
    // At once, since the caller may still find that it has nothing to sync.
    if (idx.pendingDeletes.length < queued.length) saveIndex(idx);
  }
  // One spelling per folder, so that a link to it, or on Windows and macOS another
  // way to write its path, still counts as the same one.
  const realDir = (dir) => {
    try { return fs.realpathSync.native(dir); } catch (_) { return dir; }
  };
  // The note's copy is in place, so nothing older is left to delete there.
  // `sourceDir` is where the note itself lies, see reconcileOnLaunch.
  function trackNote(idx, stem, vaultRelPath, lastWrittenHash, sourceDir) {
    idx.notes[stem] = {
      vaultPath: currentVaultPath(), vaultRelPath, lastWrittenHash, sourceDir,
      lastSyncedAt: new Date().toISOString(),
    };
    idx.pendingDeletes = idx.pendingDeletes.filter((d) =>
      d?.vaultPath !== currentVaultPath() || isOneFile(d.vaultRelPath, vaultRelPath) === false);
  }

  // `stillExpected` is asked right before every attempt to put the file in
  // place. When it says no, `dest` stays as it is and the result is false.
  function atomicWriteFileSync(dest, data, stillExpected = () => true) {
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const tmp = path.join(path.dirname(dest),
      `.tmp-${path.basename(dest)}-${process.pid}-${Date.now()}`);
    try {
      fs.writeFileSync(tmp, data);
      return retryTransient(() => {
        if (!stillExpected()) return false;
        fs.renameSync(tmp, dest); // atomic on one volume (Windows-retry on lock)
        return true;
      });
    } finally {
      try { retryTransient(() => fs.rmSync(tmp, { force: true })); } catch (_) { /* best effort */ }
    }
  }

  function writeState(idx) {
    idx.failureVaultPath = currentVaultPath();
    atomicWriteFileSync(statePath(), JSON.stringify(idx, null, 2));
  }
  function saveIndex(idx) {
    try { writeState(idx); }
    catch (e) { log(`state write failed: ${e.code || e.message}`); }
  }

  function resolveFolderName(id) {
    try {
      const data = JSON.parse(fs.readFileSync(resolveFoldersJsonPath(), 'utf8'));
      const f = (data.folders || []).find((x) => x && x.id === id);
      return f ? f.name : null;
    } catch (_) { return null; }
  }

  function stemFromSummaryPath(p) {
    const b = path.basename(p);
    return b.endsWith(SUMMARY_SUFFIX) ? b.slice(0, -SUMMARY_SUFFIX.length) : null;
  }

  function recordConflict(idx, stem, vaultRelPath, reason) {
    idx.conflicts[stem] = {
      vaultPath: currentVaultPath(), vaultRelPath, detectedAt: new Date().toISOString(), reason,
    };
    // The vault copy was read to find the conflict, so the vault is reachable
    // again: an earlier write failure of this note is no longer its state, and
    // no later sync would clear it while the conflict stands.
    clearFailure(idx, stem);
  }

  // Last sync/remove failure per note (e.g. vault folder not writable or moved).
  // Without this an `error` left no trace and the user believed notes were
  // syncing. Only a short error code/class is stored, never paths or contents.
  // Cleared on the next successful sync/remove of the same note; bounded.
  const MAX_FAILURES = 50;
  const failureTime = (f) => String((f && f.at) || '');
  function recordFailure(idx, stem, err) {
    if (!stem) return;
    // Bookkeeping must never turn a handled sync error into a thrown one, even
    // with a hand-edited or damaged index.
    try {
      const code = String((err && (err.code || err.name)) || 'UNKNOWN').slice(0, 40);
      if (!idx.failures || typeof idx.failures !== 'object') idx.failures = {};
      delete idx.failures[stem]; // re-insert so the newest sits last
      idx.failures[stem] = { code, at: new Date().toISOString() };
      const stems = Object.keys(idx.failures);
      if (stems.length > MAX_FAILURES) {
        stems.sort((a, b) => failureTime(idx.failures[a]).localeCompare(failureTime(idx.failures[b])));
        for (const k of stems.slice(0, stems.length - MAX_FAILURES)) delete idx.failures[k];
      }
    } catch (_) { /* keep the caller's own error handling intact */ }
  }
  function clearFailure(idx, stem) { if (idx.failures) delete idx.failures[stem]; }
  // What the renderer may see: reason and time only, oldest first. The index
  // keys are note stems, which can carry the meeting title, so they stay here.
  // Empty while sync is off - a failure against a vault that is no longer in
  // use is not something the user can act on.
  function listFailures() {
    if (!isActive()) return [];
    const failures = loadIndex().failures || {};
    return Object.values(failures)
      .filter((f) => f && typeof f.code === 'string')
      .map((f) => ({ code: f.code, at: failureTime(f) }))
      .sort((a, b) => a.at.localeCompare(b.at));
  }

  // Whether the file of a conflict is a copy that Steno made. When the user moves to
  // another vault, a file of their own may have the name there already, and only
  // looks like an edited copy. Steno's names the note, unless the user took that out.
  // A name without a file has nothing to lose, such as after a replacement that
  // sent the copy to the trash and then could not write.
  function isStenosCopy(entry, stem, vaultRelPath) {
    try {
      const file = path.join(currentVaultPath(), vaultRelPath);
      if (!fs.lstatSync(file).isFile()) return false; // Steno makes no links
      if (entry?.vaultPath === currentVaultPath() && !entry.unwritten
        && isOneFile(entry.vaultRelPath, vaultRelPath)) return true;
      const made = parseFrontmatter(fs.readFileSync(file, 'utf8')).fm.steno_stem;
      return made === stem || made === `'${stem}'`; // other tools may change the quotes
    } catch (err) { return err.code === 'ENOENT'; }
  }

  // The conflicts in this vault, each with the `path` of its file and whether that
  // is `replaceable` by Steno's version. An entry that does not name a file inside
  // the vault is left out: the state on disk may be damaged, and the user can send
  // what is listed here to the trash. So is a file that is another note's, and a
  // conflict from an older version, which does not name its vault, until the sync
  // at launch has recorded it anew.
  function listConflicts(idx, stems) {
    const vault = currentVaultPath();
    const listed = Object.create(null); // a stem may be any name, `toString` too
    if (!vault) return listed;
    idx = idx || loadIndex();
    for (const stem of stems || Object.keys(idx.conflicts)) {
      const conflict = Object.hasOwn(idx.conflicts, stem) && idx.conflicts[stem];
      if (!conflict || typeof conflict.vaultRelPath !== 'string') continue;
      if (conflict.vaultPath !== vault) continue;
      if (Object.entries(idx.notes).some(([other, entry]) => other !== stem
        && entry && !isInOtherVault(idx.conflicts[other])
        && isOneFile(entry.vaultRelPath, conflict.vaultRelPath) !== false)) continue;
      const abs = path.join(vault, conflict.vaultRelPath);
      const rel = path.relative(vault, abs);
      if (!rel || path.isAbsolute(rel) || rel.split(path.sep)[0] === '..') continue;
      listed[stem] = {
        ...conflict, path: abs,
        replaceable: conflict.reason !== 'external-edit-on-delete'
          && isStenosCopy(idx.notes[stem], stem, conflict.vaultRelPath),
      };
    }
    return listed;
  }

  const mayRead = (summaryPath) => typeof validateSafeFilePath !== 'function'
    || validateSafeFilePath(summaryPath, getAllowedBaseDirs());

  // The text of a note's vault copy, and where that belongs as things are now.
  function planCopy(idx, stem, raw) {
    const { vaultBody, dateStr, title, folderName } =
      transformNote(raw, { stem, resolveFolderName });
    const sub = folderName ? sanitizeFilename(folderName, folderName) : '';
    const entry = idx.notes[stem];
    const takenBy = (name) => {
      const rel = path.join(sub, name);
      if (entry && isOneFile(entry.vaultRelPath, rel)) return false;
      // Names that another note has are left to it even where they could be two
      // files: the vault may be shared with a computer that keeps one for both.
      if (Object.values(idx.notes).some((e) => e && foldName(e.vaultRelPath) === foldName(rel)
        && e !== entry)) return true;
      // A pre-existing, untracked file with this name is the user's own — never
      // clobber it; disambiguate with the stem instead so the mirror lands on a
      // free path and the user's file survives (H1).
      return fs.existsSync(path.join(cached.vaultPath, rel));
    };
    return { vaultBody, vaultRelPath: path.join(sub, deriveFilename(dateStr, title, stem, takenBy)) };
  }

  const isInVault = (rel) =>
    typeof rel === 'string' && fs.existsSync(path.join(currentVaultPath(), rel));
  // Older versions did not record the vault of a copy.
  const isFromThisVault = (entry) =>
    !!entry && (entry.vaultPath ?? currentVaultPath()) === currentVaultPath();
  const isStenosFile = (idx, vaultRelPath) => Object.values(idx.notes)
    .some((e) => isFromThisVault(e) && isOneFile(e.vaultRelPath, vaultRelPath) !== false);
  // Tells the vault folder from another one at the same path: an empty mount point,
  // or one that was made anew while the vault was moved away. Null when there is
  // none, or on a network drive that has neither file numbers nor creation times
  // (Windows then gives a time before 1970).
  function vaultFolderId() {
    const stat = fs.statSync(currentVaultPath(), { bigint: true, throwIfNoEntry: false });
    return stat && (stat.ino || stat.birthtimeNs > 0n) ? `${stat.ino}-${stat.birthtimeNs}` : null;
  }

  // A regenerated note is not held back by an edit in Obsidian (#602): the edited
  // file becomes the user's own, and the next write finds a free name beside it.
  // Once only. Until that file is gone (see `lookForEditedCopy`), an edit to the
  // second copy stays a conflict, so that copies do not pile up. And only if Steno's
  // last write went to this vault: after one to another vault, a file that differs
  // from it need not have been edited.
  function leaveCopyToUser(idx, stem, vaultRelPath) {
    const vault = currentVaultPath();
    if (!isFromThisVault(idx.notes[stem]) || idx.editedCopies[stem]?.[vault]) return false;
    idx.editedCopies[stem] = {
      ...idx.editedCopies[stem], [vault]: { vaultRelPath, vaultFolderId: vaultFolderId() },
    };
    delete idx.notes[stem];
    delete idx.conflicts[stem]; // that file is the user's now, whatever comes next
    return true;
  }
  // The edited copy in this vault that Steno left to the user, null while it is not
  // there or Steno has a file of its own under that name.
  function editedCopyOf(idx, stem) {
    const rel = idx.editedCopies[stem]?.[currentVaultPath()]?.vaultRelPath;
    return isInVault(rel) && !isStenosFile(idx, rel) ? rel : null;
  }
  // Once the user deleted or renamed the edited copy, the next edit may get a second
  // copy again. Only the folder it was last seen in tells: if another one is at the
  // path of the vault, the right one may come back, with the edited copy in it.
  function lookForEditedCopy(idx, stem) {
    const copies = idx.editedCopies[stem];
    const copy = copies?.[currentVaultPath()];
    if (typeof copy?.vaultRelPath !== 'string') return;
    const abs = path.join(currentVaultPath(), copy.vaultRelPath);
    try {
      const isThere = !!fs.lstatSync(abs, { throwIfNoEntry: false });
      const folderId = vaultFolderId();
      if (!folderId) return;
      if (isThere && !isStenosFile(idx, copy.vaultRelPath)) copy.vaultFolderId = folderId;
      if (!isThere && copy.vaultFolderId === folderId) delete copies[currentVaultPath()];
    } catch (_) { /* its folder cannot be read, which says nothing about it */ }
  }
  // Another note took the name of an edited copy, which is gone then.
  function forgetEditedCopiesAt(idx, vaultRelPath, stem) {
    const vault = currentVaultPath();
    for (const [other, copies] of Object.entries(idx.editedCopies)) {
      const copy = other !== stem && copies?.[vault];
      if (copy?.vaultFolderId && copy.vaultFolderId === vaultFolderId()
        && isOneFile(copy.vaultRelPath, vaultRelPath) === true) delete copies[vault];
    }
  }

  // What the user should know about the vault copy of this note: why it is behind,
  // or that they edited another one. Null when there is nothing to say.
  function noteState(summaryPath) {
    const stem = stemFromSummaryPath(String(summaryPath));
    if (!isActive() || !stem) return null;
    const idx = loadIndex();
    const conflict = listConflicts(idx, [stem])[stem];
    const editedCopy = editedCopyOf(idx, stem);
    const failure = Object.hasOwn(idx.failures, stem) && idx.failures[stem];
    const failed = failure && typeof failure.code === 'string' && { failureCode: failure.code };
    if (conflict) {
      // As long as the edit is there, it is what holds Steno back. Without it, the
      // failure says why Steno's version did not get there instead.
      const isBlocking = failed && !isEdited(conflict.path, idx.notes[stem]?.lastWrittenHash);
      // After a visit to another vault both may be the same file.
      const isOther = isOneFile(editedCopy, conflict.vaultRelPath) === false;
      return { stem, conflict, editedCopy: isOther ? editedCopy : null, ...(isBlocking && failed) };
    }
    if (failed) return failed;
    const entry = idx.notes[stem];
    return editedCopy && isFromThisVault(entry) && isInVault(entry.vaultRelPath)
      ? { editedCopy, vaultRelPath: entry.vaultRelPath } : null;
  }

  // Core: reconcile the vault copy of one note from disk. Returns a status.
  // `regenerated`: the text is new, so it goes beside a copy that was edited.
  // `beside`: such a write, now that the edited copy was left to the user.
  function syncNoteBySummaryPath(summaryPath, { idx, regenerated = false, beside = false } = {}) {
    if (!isActive()) return { status: 'disabled' };
    const ownIdx = !idx;
    idx = idx || loadIndex();
    const errStem = summaryPath && summaryPath.endsWith(SUMMARY_SUFFIX)
      ? stemFromSummaryPath(summaryPath) : null;
    try {
      drainPendingDeletes(idx); // retry any previously-blocked unlink first
      if (!summaryPath || !summaryPath.endsWith(SUMMARY_SUFFIX)) {
        return { status: 'skipped' };
      }
      if (!mayRead(summaryPath)) return { status: 'skipped' };
      let raw;
      try { raw = fs.readFileSync(summaryPath, 'utf8'); }
      catch (_) { return { status: 'skipped' }; } // note gone → nothing to mirror
      const stem = stemFromSummaryPath(summaryPath);
      lookForEditedCopy(idx, stem);
      const { vaultBody, vaultRelPath } = planCopy(idx, stem, raw);
      const entry = idx.notes[stem];
      const absDest = path.join(cached.vaultPath, vaultRelPath);
      const newHash = sha256(Buffer.from(vaultBody));
      const sourceDir = realDir(path.dirname(summaryPath));
      // Only the spelling of the name changed, and the drive keeps one file for
      // both: there is no older copy to remove.
      const respelled = !!entry && entry.vaultRelPath !== vaultRelPath
        && isOneFile(entry.vaultRelPath, vaultRelPath);
      const synced = () => {
        trackNote(idx, stem, vaultRelPath, newHash, sourceDir);
        forgetEditedCopiesAt(idx, vaultRelPath, stem);
        delete idx.conflicts[stem];
        clearFailure(idx, stem);
        if (ownIdx) saveIndex(idx);
        return { status: 'synced' };
      };
      const conflictAt = (editedRelPath) => {
        recordConflict(idx, stem, editedRelPath, 'external-edit');
        const result = regenerated && leaveCopyToUser(idx, stem, editedRelPath)
          ? syncNoteBySummaryPath(summaryPath, { idx, beside: true }) : { status: 'conflict' };
        if (ownIdx) saveIndex(idx);
        return result;
      };

      // Rename: the note moved (title or folder changed) since we last wrote it.
      // Remove the old-name copy (unless the user edited it) — the normal write
      // below recreates it at the new path. Deliberately NOT fs.renameSync: it is
      // flaky on Windows (EPERM/EBUSY under the indexer/AV) and a partial rename
      // can orphan the old file; unlink-then-write is atomic-enough here because
      // the fresh content is about to be written regardless.
      if (entry && entry.vaultRelPath !== vaultRelPath && !respelled) {
        const absOld = path.join(cached.vaultPath, entry.vaultRelPath);
        // If a persistent Windows lock blocks the unlink, the old path is queued
        // so a later sync/reconcile removes it — never a permanent orphan.
        if (deleteCopy(idx, entry) === 'edited') return conflictAt(entry.vaultRelPath);
        try { fs.rmdirSync(path.dirname(absOld)); } catch (_) { /* not empty / root */ }
      }

      // A few short tries only: a file that stays unreadable is reported as a
      // failure, and the next sync looks again.
      const destHash = retryTransient(() => fileHash(absDest), 3);

      // Already in sync (identical bytes on disk): skip the write — no mtime
      // churn for cloud-synced vaults — and heal the index if a prior crash left
      // it stale (M1). A first write lands on a free path (see takenBy), so this
      // never mistakes a pre-existing user file for our own.
      if (destHash === newHash) return synced();

      // Known before it is there. Otherwise, after a crash in between, or with a
      // state that cannot be saved, the second copy would pass for a file of the
      // user, and the next text would go into a third.
      if (beside) {
        trackNote(idx, stem, vaultRelPath, newHash, sourceDir);
        idx.notes[stem].unwritten = true;
        writeState(idx);
      }

      // Conflict: an existing, tracked destination was edited in Obsidian since
      // our last write, or it changed while we were about to replace it.
      // (destHash === null means no file there — safe to create.)
      const ours = destHash === null || (!!entry
        && (respelled || entry.vaultRelPath === vaultRelPath) && entry.lastWrittenHash === destHash);
      if (ours && respelled) {
        // For the name on the drive. The note is written below either way.
        try { fs.renameSync(path.join(cached.vaultPath, entry.vaultRelPath), absDest); }
        catch (_) { /* the old spelling stays */ }
      }
      if (!ours || !atomicWriteFileSync(absDest, vaultBody, () => fileHash(absDest) === destHash)) {
        return conflictAt(respelled ? entry.vaultRelPath : vaultRelPath);
      }

      return synced();
    } catch (e) {
      log(`sync failed: ${e.code || e.message}`);
      recordFailure(idx, errStem, e);
      if (ownIdx) saveIndex(idx);
      return { status: 'error' };
    }
  }

  // Remove the vault copy on note deletion. Preserves an externally-edited copy
  // (skip + flag) — the locked decision favours the user's edit over no-orphan.
  function removeNoteBySummaryPath(target) {
    if (!isActive()) return { status: 'disabled' };
    const idx = loadIndex();
    const stem = target && target.endsWith && target.endsWith(SUMMARY_SUFFIX)
      ? stemFromSummaryPath(target) : target;
    try {
      drainPendingDeletes(idx);
      const entry = idx.notes[stem];
      if (!entry) {
        // A note whose first export failed has a failure but no entry.
        if (idx.failures[stem] || idx.editedCopies[stem]) {
          clearFailure(idx, stem);
          delete idx.editedCopies[stem];
          saveIndex(idx);
        }
        return { status: 'absent' };
      }
      // The copy of a note of the same name in another storage location stays.
      const dir = path.isAbsolute(target) ? realDir(path.dirname(target)) : null;
      if (dir && entry.sourceDir && entry.sourceDir !== dir) return { status: 'absent' };
      const abs = path.join(cached.vaultPath, entry.vaultRelPath);
      if (deleteCopy(idx, entry) === 'edited') {
        recordConflict(idx, stem, entry.vaultRelPath, 'external-edit-on-delete');
        saveIndex(idx);
        return { status: 'conflict' };
      }
      try { fs.rmdirSync(path.dirname(abs)); } catch (_) { /* not empty / root */ }
      delete idx.notes[stem];
      delete idx.conflicts[stem];
      delete idx.editedCopies[stem];
      clearFailure(idx, stem);
      saveIndex(idx);
      return { status: 'removed' };
    } catch (e) {
      log(`remove failed: ${e.code || e.message}`);
      recordFailure(idx, typeof stem === 'string' ? stem : null, e);
      saveIndex(idx);
      return { status: 'error' };
    }
  }

  // Returns { files, complete }. `complete` is false when a base's output dir
  // couldn't be read for a non-ENOENT reason (EACCES/EIO) — the scan can't be
  // trusted to be exhaustive, so callers must not delete on the strength of it.
  function listSummaryFiles() {
    const out = [];
    let complete = true;
    for (const base of (getAllowedBaseDirs() || [])) {
      const dir = path.join(base, 'output');
      let names = [];
      try { names = fs.readdirSync(dir); }
      catch (err) { if (err && err.code !== 'ENOENT') complete = false; continue; }
      for (const n of names) {
        if (n.endsWith(SUMMARY_SUFFIX)) out.push(path.join(dir, n));
      }
    }
    return { files: out, complete };
  }

  // One-time export of every existing note when the user turns sync on.
  async function backfillAll() {
    if (!isActive()) return { status: 'disabled' };
    // A backfill requested while one is running (e.g. the user switched the
    // vault folder mid-run) is queued, not dropped — otherwise the newly
    // selected vault could be left partially populated.
    if (backfilling) { backfillQueued = true; return { status: 'queued' }; }
    backfilling = true;
    let total = 0;
    try {
      // Each note self-loads/saves the index. Slower than a shared in-memory
      // index, but correct: a per-note hook (rename/update) firing during a
      // yield can't have its index write clobbered by backfill's final save (M2).
      do {
        backfillQueued = false;
        let n = 0;
        for (const p of listSummaryFiles().files) {
          syncNoteBySummaryPath(p); // reads cached.vaultPath live → new vault after a switch
          n += 1;
          if (n % 25 === 0) await new Promise((r) => setImmediate(r)); // yield
        }
        total += n;
        log(`backfill pass complete: ${n} notes`);
      } while (backfillQueued); // re-run against the vault it was switched to
    } finally { backfilling = false; }
    return { status: 'done', count: total };
  }

  // The user prefers Steno's version over the copy they edited. That copy goes to
  // the system trash rather than away for good, then the note is written afresh.
  // `confirmedPath` is the file the user was asked about. It may be another one by
  // now, after a rename or with another vault, and then nothing happens.
  async function replaceEditedCopy(stem, confirmedPath) {
    if (!isActive()) return { status: 'disabled' };
    let trashed = false;
    try {
      const conflict = listConflicts()[stem];
      // Two storage folders may each have a note with this stem. Steno shows the one in
      // the folder the user chose, which comes last, and the launch syncs that one too.
      const summaryPath = listSummaryFiles().files
        .filter((p) => stemFromSummaryPath(p) === stem).pop();
      if (!conflict?.replaceable || conflict.path !== confirmedPath
        || !summaryPath || !mayRead(summaryPath)) return { status: 'skipped' };
      fs.accessSync(currentVaultPath()); // writing would create it anew
      if (fs.existsSync(conflict.path)) {
        if (!fs.statSync(conflict.path).isFile()) return { status: 'skipped' };
        // Writes all of the new text where it belongs, but does not put it in place.
        // Throws for a note that cannot be written, or a vault that is full or
        // read-only, before the copy is gone.
        const { vaultBody, vaultRelPath } =
          planCopy(loadIndex(), stem, fs.readFileSync(summaryPath, 'utf8'));
        atomicWriteFileSync(path.join(currentVaultPath(), vaultRelPath), vaultBody, () => false);
        await trashItem(conflict.path);
        trashed = true;
        if (!isActive() || currentVaultPath() !== conflict.vaultPath) return { status: 'trashed' };
      }
      const result = syncNoteBySummaryPath(summaryPath);
      return trashed && result.status !== 'synced' ? { status: 'trashed' } : result;
    } catch (e) {
      log(`replacing the edited copy failed: ${e.code || e.message}`);
      return { status: 'error' };
    }
  }

  // Repair index drift at launch (notes deleted while closed, crash windows).
  // Async + yielding so a large history never janks the launch critical path.
  async function reconcileOnLaunch() {
    if (!isActive()) return { status: 'disabled' };
    const idx = loadIndex();
    drainPendingDeletes(idx);
    const scan = listSummaryFiles();
    const onDisk = new Map(scan.files.map((p) => [stemFromSummaryPath(p), p]));
    // Only delete on the strength of a scan that (a) completed without a read
    // error on any base and (b) actually found notes. Either an incomplete scan
    // (a custom storage path that failed to read/load this launch) or an empty
    // one is treated as untrustworthy — skip deletes rather than wipe the vault
    // (H2 + cubic: a partially-failed scan must not delete another dir's notes).
    const trustDeletes = scan.complete && onDisk.size > 0;
    // The same goes for each folder. Notes can lie in several (the default one and
    // a chosen storage folder), and a drive that is not connected takes only its
    // own along; that folder is then missing or empty. So a note counts as gone
    // only if the folder it was last seen in still has others. An entry that does
    // not name a folder is kept; older versions did not record it.
    const realDirs = new Map();
    for (const p of scan.files) {
      const dir = path.dirname(p);
      if (!realDirs.has(dir)) realDirs.set(dir, realDir(dir));
      const entry = idx.notes[stemFromSummaryPath(p)];
      // Not left to the sync below, which may not get as far as this note.
      if (entry) entry.sourceDir = realDirs.get(dir);
    }
    const dirsWithNotes = new Set(realDirs.values());
    const isGone = (stem) => !onDisk.has(stem) && dirsWithNotes.has(idx.notes[stem].sourceDir);
    try {
      // 1. Index entries whose source note is gone → remove the vault copy,
      //    UNLESS it was edited in Obsidian (preserve + flag the conflict).
      if (trustDeletes) {
        for (const stem of Object.keys(idx.notes)) {
          if (isGone(stem)) {
            const entry = idx.notes[stem];
            // An edited copy in another vault is for the launch with that vault. A
            // file of the same name in this one has nothing to do with it.
            const conflict = idx.conflicts[stem];
            if (isInOtherVault(conflict)) continue;
            const abs = path.join(cached.vaultPath, entry.vaultRelPath);
            const result = deleteCopy(idx, entry);
            if (result === 'edited') {
              recordConflict(idx, stem, entry.vaultRelPath, 'external-edit-on-delete');
              continue; // keep the file + entry so the conflict stays visible
            }
            // A conflict ends with its file. A locked file or a vault that is not
            // connected does not tell. The entry then stays too, so that the next
            // launch looks again.
            if (conflict && (result === 'blocked' || !fs.existsSync(currentVaultPath()))) continue;
            try { fs.rmdirSync(path.dirname(abs)); } catch (_) {}
            delete idx.notes[stem];
            delete idx.conflicts[stem];
            delete idx.editedCopies[stem];
          }
        }
      }
      // A complete empty scan can retire obsolete error records without
      // authorizing the vault-file deletions guarded above.
      if (scan.complete) {
        for (const stem of Object.keys(idx.failures || {})) {
          if (!onDisk.has(stem)) clearFailure(idx, stem);
        }
      }
      saveIndex(idx);
      // 2. Re-sync every present note (hash-aware: an unchanged note is a cheap
      //    no-op after the idempotent skip). This heals a note whose content /
      //    title / folder changed while the app was closed even when its old
      //    vault file still exists — including folder renames (subfolder drift).
      let n = 0;
      for (const [, p] of onDisk) {
        syncNoteBySummaryPath(p);
        if (++n % 25 === 0) await new Promise((r) => setImmediate(r)); // yield
      }
    } catch (e) { log(`reconcile failed: ${e.code || e.message}`); }
    return { status: 'done' };
  }

  return {
    setCachedConfig, getCachedConfig,
    syncNoteBySummaryPath, removeNoteBySummaryPath, replaceEditedCopy,
    backfillAll, reconcileOnLaunch,
    loadIndex, saveIndex, listFailures, listConflicts, noteState,
    // exported for tests:
    transformNote, deriveFilename, sanitizeFilename, parseFrontmatter,
  };
}

module.exports = {
  registerObsidianSync,
  // pure helpers for unit tests:
  transformNote, deriveFilename, sanitizeFilename, parseFrontmatter,
  sectionText, stripSection,
};
