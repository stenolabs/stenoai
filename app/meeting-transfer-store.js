'use strict';

// Library mapping is separate from the untrusted archive decoder. The only
// publication point is the exclusive link of a complete summary document (or,
// without hard links, its rename over an exclusive reservation).
const fs = require('node:fs/promises');
const { constants, lstatSync, readdirSync, rmSync } = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { inspectCAF, LIMITS, TransferError } = require('./meeting-transfer-codec');
const STORE_DOCUMENT_LIMIT = 100 * 1024 * 1024;
const STAGED_DOCUMENT = 'meeting.json';
// From staging to publishing takes a rename and a link.
const INTERRUPTED_AFTER_MS = 60000;
const EPOCH = Date.UTC(2001, 0, 1) / 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Windows reports a volume without them (FAT, exFAT) as EISDIR or UNKNOWN.
const NO_HARD_LINKS = new Set([...(process.platform === 'win32' ? ['EISDIR', 'UNKNOWN'] : []), 'EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV']);

class StoreError extends Error {
  constructor(code) { super(code); this.code = code; }
}

// Audio copies of an export or import that quit or a crash cut short. Only their
// own mkdtemp directories are removed, and never through a link.
function sweepTransferScratch(root) {
  try {
    if (!lstatSync(root).isDirectory()) return;
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^(?:export|import)-audio-[A-Za-z0-9]{6}$/.test(entry.name)) continue;
      try { rmSync(path.join(root, entry.name), { recursive: true, force: true }); } catch (_) { /* next launch */ }
    }
  } catch (_) { /* nothing exported yet, or unreadable: cosmetic only */ }
}

// The same in the library, where another computer may be importing right now or
// have put media aside (removeUnpublishedMedia). So only what is a day old and
// holds nothing but the files of an import that never got to publish.
const ABANDONED_AFTER_MS = 24 * 60 * 60 * 1000;
async function sweepAbandonedImports(outputDir, now = Date.now()) {
  const root = path.join(outputDir, '.meeting-transfer');
  try {
    if (!(await fs.lstat(root)).isDirectory()) return;
    for (const entry of await fs.readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !/^import-[A-Za-z0-9]{6}$/.test(entry.name)) continue;
      const directory = path.join(root, entry.name);
      try {
        const files = await fs.readdir(directory);
        if (!files.every(name => name === STAGED_DOCUMENT || /^track-\d+\.caf$/.test(name))) continue;
        const stats = await Promise.all([directory, ...files.map(name => path.join(directory, name))].map(file => fs.lstat(file)));
        if (stats.every(stat => now - stat.mtimeMs > ABANDONED_AFTER_MS)) await fs.rm(directory, { recursive: true, force: true });
      } catch (_) { /* next launch */ }
    }
  } catch (_) { /* nothing imported yet, or the drive is not there */ }
}

async function privateDirectory(parent, name) {
  const root = path.join(parent, name);
  await fs.mkdir(root, { mode: 0o700, recursive: true });
  const stat = await fs.lstat(root);
  if (!stat.isDirectory() || stat.isSymbolicLink() || (process.getuid && stat.uid !== process.getuid())) {
    throw new StoreError('unsafe_storage');
  }
  await fs.chmod(root, 0o700);
  return fs.realpath(root);
}

function sameIdentity(a, b) {
  return !!a && !!b && a.dev === b.dev && a.ino === b.ino;
}

async function readJSON(file) {
  // Windows has no O_NOFOLLOW (the flag is 0 there), so the lstat before and
  // the identity check after opening are what refuse a link; on Darwin and
  // Linux the open itself already does.
  const before = await fs.lstat(file, { bigint: true });
  if (!before.isFile()) throw new StoreError('unsafe_storage');
  const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || !sameIdentity(before, stat) || stat.size > BigInt(STORE_DOCUMENT_LIMIT)) {
      throw new StoreError('unsafe_storage');
    }
    return JSON.parse(await handle.readFile('utf8'));
  } finally { await handle.close(); }
}

// Inode numbers are reused at once, so size and change times are compared too.
function unchangedFile(a, b) {
  return sameIdentity(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

// The same without the change time, which a link or a rename may set.
function sameDocument(a, b) {
  return sameIdentity(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs;
}

// Remove a file this import created, but never one that has replaced it since.
async function unlinkIfSame(file, identity) {
  const current = await fs.lstat(file, { bigint: true }).catch(() => null);
  if (current && unchangedFile(current, identity)) await fs.unlink(file).catch(() => {});
}

// FAT/exFAT volumes and some network shares (a custom storage location on
// Windows or Linux) have no hard links. Reserve the name with an exclusive
// create, which never replaces an existing meeting, then rename the complete
// staged document over the empty reservation. A reader therefore sees either
// no file, an empty one, or the whole document, never a partial one.
// Returns false when the name is already taken.
async function publishWithoutLink(staged, summaryFile, rename = fs.rename) {
  let handle;
  try { handle = await fs.open(summaryFile, 'wx', 0o600); } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
  let reserved = null;
  try {
    try { reserved = await handle.stat({ bigint: true }); } finally { await handle.close(); }
    // Another computer may have cleared the reservation, or put its own there.
    const current = await fs.lstat(summaryFile, { bigint: true }).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!unchangedFile(current, reserved)) throw new StoreError('transfer_conflict');
    await rename(staged, summaryFile);
    return true;
  } catch (error) {
    if (reserved) await unlinkIfSame(summaryFile, reserved);
    else {
      // The reservation exists but its identity is unknown: remove it only
      // while it is still the empty file this import created.
      const current = await fs.lstat(summaryFile).catch(() => null);
      if (current?.isFile() && current.size === 0) await fs.unlink(summaryFile).catch(() => {});
    }
    throw error;
  }
}

function transcriptText(snapshot) {
  if (!snapshot) return '';
  const labels = new Map(snapshot.speakers.map(speaker => [speaker.id, speaker.label]));
  return snapshot.turns.map(turn => {
    const text = turn.segments.map(segment => segment.text).join(' ');
    const label = turn.speakerID ? labels.get(turn.speakerID) : null;
    return label ? `${label}: ${text}` : text;
  }).join('\n');
}

// reservedBefore: whether an empty file is old enough to be left over.
async function existingImport(summaryFile, sourceID, digest, { reservedBefore } = {}) {
  let existing;
  try { existing = await readJSON(summaryFile); } catch (error) {
    if (error.code === 'ENOENT') return null;
    // An empty file at this name is a reservation left by an import that was
    // interrupted before its rename. Clear it so the import can be retried,
    // unless it is new: another computer may be about to publish.
    if (reservedBefore && error instanceof SyntaxError) {
      const stale = await fs.lstat(summaryFile, { bigint: true }).catch(() => null);
      if (stale?.isFile() && stale.size === 0n) {
        if (!await reservedBefore(stale)) throw new StoreError('import_unfinished');
        await unlinkIfSame(summaryFile, stale);
        return null;
      }
    }
    throw error;
  }
  const receipt = existing.steno_transfer;
  if (!receipt || receipt.sourceMeetingID.toLowerCase() !== sourceID.toLowerCase()
    || receipt.contentDigest !== digest) throw new StoreError('transfer_conflict');
  return { summaryFile, duplicate: true };
}

// During the undo window a deleted meeting is hidden in .pending-delete/<id>/
// next to the library's meetings (see main.js), by whichever computer deleted
// it. Its audio stays in place and has to survive.
async function deletionPending(summaryFile) {
  const root = path.join(path.dirname(summaryFile), '.pending-delete');
  const missing = error => { if (['ENOENT', 'ENOTDIR'].includes(error.code)) return null; throw error; };
  for (const id of await fs.readdir(root).catch(missing) ?? []) {
    if (await fs.lstat(path.join(root, id, path.basename(summaryFile))).catch(missing)) return true;
  }
  return false;
}

async function refusePendingDeletion(summaryFile) {
  if (await deletionPending(summaryFile)) throw Object.assign(new Error('delete_pending'), { code: 'delete_pending' });
}

// Delete a media directory that another computer sharing this library may
// replace or publish at any moment. A check followed by a delete could hit the
// other one's audio, so move the directory out of reach first (one atomic
// rename), look again, and put it back unless it is certainly unused: it still
// holds the document with this identity, and no meeting is published.
async function removeUnpublishedMedia(directory, identity, summaryFile) {
  const unused = async candidate => {
    const staged = await fs.lstat(path.join(candidate, STAGED_DOCUMENT), { bigint: true }).catch(() => null);
    // A second link means it was published, even if the meeting has since been
    // moved aside for Undo. Inode numbers can be reused, or missing on some
    // network shares, so size and time have to match too.
    if (!sameDocument(staged, identity) || staged.ino === 0n || staged.nlink > 1n) return false;
    // Any failure but ENOENT leaves the question open, so nothing is deleted.
    const absent = () => fs.lstat(summaryFile).then(() => false, error => error.code === 'ENOENT');
    // Asked twice: an Undo may restore the meeting between the two places.
    return await absent() && !await deletionPending(summaryFile).catch(() => true) && await absent();
  };
  if (!await unused(directory)) return false;
  const holder = await fs.mkdtemp(path.join(path.dirname(directory), 'import-'));
  const aside = path.join(holder, 'media');
  let removed = false;
  try {
    try { await fs.rename(directory, aside); } catch (error) {
      if (error.code === 'ENOENT') return false; // another computer was faster
      throw error;
    }
    removed = await unused(aside);
    if (removed) await fs.rm(aside, { recursive: true, force: true });
    // Another import may have taken the place; then the media stays aside.
    else await fs.rename(aside, directory).catch(() => {});
  } finally {
    // Only ever empty here, unless putting the media back failed: then it stays.
    await fs.rmdir(holder).catch(() => {});
  }
  return removed;
}

// own: the document this import has just staged on the same volume, so both
// times come from one clock even on a network share.
async function removeInterruptedMedia(directory, own, summaryFile, interruptedAfter) {
  let stat;
  try { stat = await fs.lstat(directory); } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  const staged = stat.isDirectory()
    ? await fs.lstat(path.join(directory, STAGED_DOCUMENT), { bigint: true }).catch(() => null) : null;
  if (!staged?.isFile()) {
    // Another computer may have cleared it away since the first look.
    const gone = await fs.lstat(directory).then(() => false, error => error.code === 'ENOENT');
    if (stat.isDirectory() && gone) return;
    throw new StoreError('transfer_conflict');
  }
  // Another computer sharing this library may be publishing right now.
  if (Number(own.mtimeMs - staged.mtimeMs) < interruptedAfter) throw new StoreError('import_unfinished');
  if (!await removeUnpublishedMedia(directory, staged, summaryFile)) throw new StoreError('import_unfinished');
}

function transcriptFingerprint(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function transferSummaryPath(outputDir, sourceID) {
  return path.join(outputDir, `transfer_${sourceID.toLowerCase()}_summary.json`);
}

async function importIntoLibrary(pkg, outputDir, { documentLimit = STORE_DOCUMENT_LIMIT, link = fs.link, rename = fs.rename, beforePublish = () => {},
  interruptedAfter = INTERRUPTED_AFTER_MS } = {}) {
  // A caller may impose a smaller bound (including in tests), never relax the
  // document limit shared with the application's summary reader.
  if (!Number.isSafeInteger(documentLimit) || documentLimit < 1 || documentLimit > STORE_DOCUMENT_LIMIT) {
    throw new TransferError('package_too_large');
  }
  await fs.mkdir(outputDir, { recursive: true });
  const output = await fs.realpath(outputDir);
  const sourceID = pkg.manifest.sourceMeetingID;
  if (!UUID.test(sourceID)) throw new StoreError('invalid_package');
  // Spelled the way the caller spells its library, like every other note's path:
  // the native realpath expands Windows 8.3 names (RUNNER~1), which the
  // realpathSync containment checks on delete and reveal do not.
  const summaryFile = transferSummaryPath(path.resolve(outputDir), sourceID);
  // Timed against a directory made now on the same volume, see removeInterruptedMedia.
  const reservedBefore = async stale => {
    const probe = await fs.mkdtemp(path.join(await privateDirectory(output, '.meeting-transfer'), 'import-'));
    try { return (await fs.lstat(probe)).mtimeMs - Number(stale.mtimeMs) >= interruptedAfter; } finally { await fs.rmdir(probe).catch(() => {}); }
  };
  const duplicate = await existingImport(summaryFile, sourceID, pkg.manifest.contentDigest, { reservedBefore });
  if (duplicate) return duplicate;
  const root = await privateDirectory(output, '.meeting-transfer');
  let owned = await fs.mkdtemp(path.join(root, 'import-'));
  const mediaName = `transfer_${sourceID.toLowerCase()}`;
  let published = false;
  let stagedIdentity = null;
  // What another computer has done with the same meeting since the first look.
  const importedMeanwhile = async () => {
    const look = () => existingImport(summaryFile, sourceID, pkg.manifest.contentDigest);
    // A reservation replaced by the meeting while it is being read: read again.
    const imported = await look().catch(failure => {
      if (failure.code === 'unsafe_storage') return look();
      throw failure;
    }).catch(failure => {
      // An empty file: the other computer is publishing right now.
      throw failure instanceof SyntaxError ? new StoreError('import_unfinished') : failure;
    });
    if (!imported) await refusePendingDeletion(summaryFile);
    return imported;
  };
  try {
    const audio = pkg.audio.map((track, index) => ({ name: `track-${index + 1}.caf`, metadata: track.metadata }));
    const text = transcriptText(pkg.transcript);
    const duration = (pkg.transcript?.turns ?? []).reduce((max, turn) => Math.max(max, turn.end),
      pkg.audio.reduce((max, a) => Math.max(max, a.metadata.duration), 0));
    const date = new Date((pkg.meeting.createdAt + EPOCH) * 1000).toISOString();
    const meeting = {
      session_info: {
        name: pkg.meeting.title, summary_file: summaryFile, processed_at: date,
        duration_seconds: duration, notes_generated: false,
      },
      summary: '', transcript: text, user_notes: pkg.notes ?? '',
      participants: [], discussion_areas: [], key_points: [], action_items: [], folders: [],
      steno_transfer: {
        sourceMeetingID: sourceID, contentDigest: pkg.manifest.contentDigest,
        sourceRevisionID: pkg.manifest.sourceRevisionID ?? null,
        sourceAppVersion: pkg.manifest.sourceAppVersion ?? null,
        sourceLocale: pkg.manifest.localeOrigin === 'absent' ? null : {
          localeIdentifier: pkg.manifest.localeIdentifier, origin: pkg.manifest.localeOrigin,
        },
        meeting: pkg.meeting, transcript: pkg.transcript,
        importedTranscriptSHA256: transcriptFingerprint(text), importedAt: new Date().toISOString(),
        mediaDirectory: audio.length ? mediaName : null, audio,
      },
    };
    const serialized = JSON.stringify(meeting);
    const documentBytes = Buffer.byteLength(serialized, 'utf8');
    if (documentBytes > documentLimit) throw new TransferError('package_too_large');
    const requiredBytes = pkg.audio.reduce((sum, track) => {
      if (!Number.isSafeInteger(track.metadata.byteCount) || track.metadata.byteCount < 0) {
        throw new StoreError('invalid_package');
      }
      return sum + BigInt(track.metadata.byteCount);
    }, BigInt(documentBytes) + BigInt(LIMITS.reserve));
    // The decoded package may live on another volume. Check the actual library
    // destination before copying any audio into it.
    const capacity = await fs.statfs(owned, { bigint: true });
    if (capacity.bavail * capacity.bsize < requiredBytes) throw new TransferError('insufficient_space');
    for (const [index, track] of pkg.audio.entries()) {
      const target = path.join(owned, audio[index].name);
      await fs.copyFile(track.sourcePath, target, constants.COPYFILE_EXCL);
      await fs.chmod(target, 0o600);
      // Validate the actual bytes retained in the library, not a former path.
      const actual = await inspectCAF(target);
      if (actual.sha256 !== track.metadata.sha256 || actual.byteCount !== track.metadata.byteCount) {
        throw new StoreError('invalid_package');
      }
    }
    // Staged before the media moves: a media directory that still holds this
    // document belongs to an import that never published its meeting.
    const handle = await fs.open(path.join(owned, STAGED_DOCUMENT), 'wx', 0o600);
    try { await handle.writeFile(serialized); await handle.sync(); } finally { await handle.close(); }
    if (audio.length) {
      const mediaDestination = path.join(root, mediaName);
      // Media without that document may belong to a pending deletion and is
      // never replaced implicitly.
      stagedIdentity = await fs.lstat(path.join(owned, STAGED_DOCUMENT), { bigint: true });
      beforePublish();
      await refusePendingDeletion(summaryFile);
      try {
        await removeInterruptedMedia(mediaDestination, stagedIdentity, summaryFile, interruptedAfter);
        await fs.rename(owned, mediaDestination);
      } catch (error) {
        const imported = await importedMeanwhile();
        if (imported) return imported;
        if (['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error.code)
          && await fs.lstat(mediaDestination).catch(() => null)) throw new StoreError('import_unfinished');
        throw error;
      }
      owned = mediaDestination;
    }
    const staged = path.join(owned, STAGED_DOCUMENT);
    await refusePendingDeletion(summaryFile);
    beforePublish();
    const overtaken = async () => {
      const imported = await importedMeanwhile();
      if (imported) return imported;
      throw new StoreError('import_unfinished');
    };
    try {
      await link(staged, summaryFile);
    } catch (error) {
      if (error.code === 'EEXIST') return await overtaken();
      try {
        if (!NO_HARD_LINKS.has(error.code)) throw error;
        if (!await publishWithoutLink(staged, summaryFile, rename)) return await overtaken();
      } catch (failure) {
        // Another computer replaced the empty reservation, or took this stalled
        // import for an interrupted one and may already have put its own in place.
        if (failure.code === 'transfer_conflict') return await overtaken();
        if (failure.code !== 'ENOENT' || !audio.length
          || sameDocument(await fs.lstat(staged, { bigint: true }).catch(() => null), stagedIdentity)) throw failure;
        return await overtaken();
      }
    }
    // Another computer's import may have taken the place of this stalled one
    // just before: then that one was published, perhaps in another version.
    // The content decides, as exFAT may number a file anew when it is moved.
    if (audio.length) {
      const visible = await fs.lstat(summaryFile, { bigint: true }).catch(error => error);
      const own = visible.code === 'ENOENT' || sameDocument(visible, stagedIdentity)
        || await readJSON(summaryFile).then(found => JSON.stringify(found) === serialized, () => false);
      if (!own) {
        // Its staged document is published now, so it goes like one's own.
        if (sameIdentity(await fs.lstat(staged, { bigint: true }).catch(() => null), visible)) {
          await fs.unlink(staged).catch(() => {});
        }
        return await overtaken();
      }
    }
    published = true;
    await fs.unlink(staged).catch(() => {});
    if (!audio.length) await fs.rmdir(owned).catch(() => {});
    return { summaryFile, duplicate: false };
  } finally {
    if (!published && path.basename(owned) !== mediaName) await fs.rm(owned, { recursive: true, force: true });
    else if (!published) {
      // An import that stalled after moving its media can find another
      // computer's import in its place, or its own document published by it.
      // That audio is not this import's to remove.
      await removeUnpublishedMedia(owned, stagedIdentity, summaryFile).catch(() => {});
    }
  }
}

// One entry as text, whether it is stored as a string or as an object.
function itemText(item) {
  if (item && typeof item === 'object') {
    return Object.values(item).filter(v => typeof v === 'string' && v.trim()).map(v => v.trim()).join(' - ');
  }
  return String(item ?? '').trim();
}

function topicText(topic) {
  if (!topic || typeof topic !== 'object') return topicText({ title: topic ?? '' });
  const title = itemText(topic.title);
  return [title && `### ${title}`, itemText(topic.analysis)].filter(Boolean).join('\n\n');
}

// The sections of the note as its own Markdown lays them out.
function visibleNotes(meeting) {
  const bullets = items => (items || []).map(itemText).filter(Boolean).map(p => `- ${p}`).join('\n');
  const participants = (meeting.participants || []).map(itemText).filter(Boolean).join(', ');
  const topics = (meeting.discussion_areas || []).map(topicText).filter(Boolean).join('\n\n');
  const points = bullets(meeting.key_points);
  const actions = bullets(meeting.action_items);
  const parts = [];
  if (meeting.summary?.trim()) parts.push(`## Summary\n\n${meeting.summary.trim()}`);
  if (participants) parts.push(`## Participants\n\n${participants}`);
  if (topics) parts.push(`## Key Topics\n\n${topics}`);
  if (points) parts.push(`## Key Points\n\n${points}`);
  if (actions) parts.push(`## Action Items\n\n${actions}`);
  if (meeting.user_notes?.trim()) parts.push(parts.length ? `## My notes\n\n${meeting.user_notes}` : meeting.user_notes);
  return parts.join('\n\n') || null;
}

async function exportSourceID(summaryFile, userDataDir, receipt) {
  if (receipt && UUID.test(receipt.sourceMeetingID)) return receipt.sourceMeetingID;
  const root = await privateDirectory(userDataDir, 'meeting-transfer');
  const key = crypto.createHash('sha256').update(summaryFile).digest('hex');
  const file = path.join(root, `${key}.json`);
  try {
    const existing = await readJSON(file);
    if (!UUID.test(existing.sourceMeetingID)) throw new StoreError('unsafe_storage');
    return existing.sourceMeetingID;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const id = crypto.randomUUID().toUpperCase();
  try { await fs.writeFile(file, JSON.stringify({ sourceMeetingID: id }), { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const existing = await readJSON(file);
    if (!UUID.test(existing.sourceMeetingID)) throw new StoreError('unsafe_storage');
    return existing.sourceMeetingID;
  }
  return id;
}

async function importedAudioSources(meeting, summaryFile) {
  const receipt = meeting.steno_transfer;
  if (!receipt?.audio?.length) return [];
  const expectedMedia = path.basename(summaryFile).replace(/_summary\.json$/, '');
  if (!/^transfer_[0-9a-f-]{36}$/.test(expectedMedia) || receipt.mediaDirectory !== expectedMedia) throw new StoreError('unsafe_storage');
  const root = path.join(await fs.realpath(path.dirname(summaryFile)), '.meeting-transfer');
  if (!(await fs.lstat(root)).isDirectory() || await fs.realpath(root) !== root) throw new StoreError('unsafe_storage');
  const folder = path.join(root, receipt.mediaDirectory);
  if (await fs.realpath(folder) !== folder || !(await fs.lstat(folder)).isDirectory()) throw new StoreError('unsafe_storage');
  return Promise.all(receipt.audio.map(async (track, index) => {
    if (track.name !== `track-${index + 1}.caf`) throw new StoreError('unsafe_storage');
    const sourcePath = path.join(folder, track.name);
    const actual = await inspectCAF(sourcePath);
    if (actual.sha256 !== track.metadata.sha256) throw new StoreError('invalid_package');
    return { metadata: track.metadata, sourcePath };
  }));
}

async function makeExportContent(meeting, summaryFile, userDataDir, audio = [], sourceAppVersion) {
  const receipt = meeting.steno_transfer;
  const sourceMeetingID = await exportSourceID(summaryFile, userDataDir, receipt);
  const notes = visibleNotes(meeting);
  const text = meeting.transcript ?? '';
  let transcript = null;
  let sourceLocale = receipt?.sourceLocale ?? null;
  if (text.trim()) {
    const unchanged = receipt?.importedTranscriptSHA256
      ? receipt.importedTranscriptSHA256 === transcriptFingerprint(text)
      : receipt?.importedTranscriptText === text;
    if (receipt?.transcript && unchanged) transcript = receipt.transcript;
    else {
      // Legacy text has no reliable word timing or confirmed speaker identity.
      // Preserve its exact text without inventing either.
      sourceLocale = null;
      const duration = Number.isFinite(meeting.session_info.duration_seconds) ? Math.max(0, meeting.session_info.duration_seconds) : 0;
      transcript = { localeOrigin: 'absent', speakers: [], turns: [
        { start: 0, end: duration, segments: [{ text, start: 0, end: duration, words: [] }] },
      ] };
    }
  }
  if (!notes && !transcript && !audio.length) throw new StoreError('empty_package');
  const parsedDate = Date.parse(meeting.session_info.processed_at);
  const createdAt = Number.isFinite(parsedDate) ? parsedDate / 1000 - EPOCH : Date.now() / 1000 - EPOCH;
  return {
    meeting: { sourceMeetingID, title: meeting.session_info.name ?? 'Meeting', createdAt, sourceStatus: 'ready' },
    notes, transcript, audio, sourceLocale,
    sourceAppVersion,
  };
}

module.exports = { importIntoLibrary, transferSummaryPath, makeExportContent, importedAudioSources, privateDirectory, sweepTransferScratch, sweepAbandonedImports, transcriptText, StoreError, STORE_DOCUMENT_LIMIT };
