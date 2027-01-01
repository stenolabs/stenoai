'use strict';

// Recordings that are saved but not yet processed.
//
// A recording is written to recordings/ while it is being made, and its note
// only comes from the processing queue. When the app goes away in between (quit
// while recording, quit while it is queued or being processed, a crash), the
// audio stays on disk but nothing in the app points at it: a recording made
// with Whisper, an import, or a continued recording has no note of its own
// until processing writes one, so it was invisible.
//
// A small marker beside the audio, `.<audio file name>.pending`, says that the
// recording still waits for processing. It is written when the recording
// starts (or the file is queued) and removed when a run wrote its note. Stop
// moves the typed notes out of their shared draft file into the job, so they
// are kept in the marker too until then. At the next launch,
// surfaceUnprocessed turns every marker whose audio is still there into
// something the user can see: the recording's own note if it has one (the
// instant note of a Parakeet recording, which has the notes already), or else
// a new note for it with those notes, which offers Re-transcribe because its
// recording is on disk.
//
// Nothing is processed automatically at launch: the quit dialog tells the user
// that quitting cancels processing, and a recording that crashed the backend
// would otherwise crash it again on every launch.

const fs = require('fs');
const path = require('path');
const { splitFrontmatter } = require('./frontmatter');
const { parseMeetingMarkdown } = require('./meeting-markdown');
const { safeSessionStem } = require('./notes-file');

const SUFFIX = '.pending';
let tempCount = 0;

function markerPath(audioFile) {
  return path.join(path.dirname(audioFile), `.${path.basename(audioFile)}${SUFFIX}`);
}

/**
 * Record that `audioFile` waits for processing. Best-effort, never throws;
 * false when the marker could not be written. `notesText` is the typed notes
 * the recording took from their draft file at Stop, kept here until a run
 * wrote its note; left out, the marker keeps the notes it already has.
 * `queued` says the recording reached the processing queue (Stop handed it
 * over, or an import or Try again queued it), so its draft is gone.
 * `notesOnNote` says the recording's own note was written with these notes.
 */
function markPending(audioFile, { sessionName = null, appendTo = null, notesText, queued = false, notesOnNote = false, retryOf } = {}) {
  if (!audioFile) return false;
  let notes = notesText;
  // The earlier recordings a Try again copy stands for (retriedOriginals);
  // left out, the marker keeps the ones it has.
  let originals = Array.isArray(retryOf) ? retryOf : undefined;
  if (originals === undefined) {
    try {
      originals = retriedOriginalsIn(readMarker(markerPath(audioFile)));
    } catch (_) {
      originals = [];
    }
  }
  if (notes === undefined) {
    try {
      notes = readMarker(markerPath(audioFile)).notesText;
    } catch (_) {
      return false; // cannot read it just now: keep it as it is, notes and all
    }
  }
  // Written beside it and renamed over it, so a write cut off half way keeps
  // the marker it replaces: a garbled one would lose the note it continues.
  // The temporary name is short and not derived from the recording's, so it
  // fits wherever the marker fits and a leftover is never taken for a
  // recording of some stem.
  const marker = markerPath(audioFile);
  const temp = path.join(path.dirname(marker), `.marker-${process.pid}-${++tempCount}.tmp`);
  try {
    fs.writeFileSync(
      temp,
      JSON.stringify({
        sessionName, appendTo, notesText: notes, ...(queued ? { queued: true } : {}),
        ...(notesOnNote ? { notesOnNote: true } : {}),
        ...(originals.length ? { retryOf: originals } : {}), markedAt: new Date().toISOString(),
      }),
      'utf-8',
    );
    fs.renameSync(temp, marker);
    return true;
  } catch (_) {
    try { fs.rmSync(temp, { force: true }); } catch (_) { /* best-effort */ }
    // Losing a marker only loses the recovery hint, never the recording.
    return false;
  }
}

/**
 * The typed notes the marker of `audioFile` keeps, null without any, and
 * undefined when the marker cannot be read just now. Never throws.
 */
function pendingNotes(audioFile) {
  try {
    const { notesText } = readMarker(markerPath(audioFile));
    return typeof notesText === 'string' ? notesText : null;
  } catch (_) {
    return undefined;
  }
}

/**
 * Whether the user has cleared the typed notes of `audioFile` on its note: the
 * note was written with them and has none now. False in doubt, also when the
 * note or the marker cannot be read just now. Never throws.
 */
function notesCleared(audioFile, summaryFile) {
  try {
    if (!readMarker(markerPath(audioFile)).notesOnNote) return false;
    const raw = fs.readFileSync(summaryFile, 'utf-8');
    return splitFrontmatter(raw).frontmatter !== null && !parseMeetingMarkdown(raw, summaryFile).user_notes;
  } catch (_) {
    return false;
  }
}

function retriedOriginalsIn(marker) {
  return Array.isArray(marker?.retryOf)
    ? marker.retryOf.filter((o) => typeof o?.path === 'string' && o.path && Number.isFinite(o.at))
    : [];
}

/**
 * The earlier recordings `audioFile` stands for when it is a Try again copy:
 * the failed recordings it was retried from, the first one last, each as
 * { path, at } with the time it was retried. A Try again of a copy
 * whose run failed again adds the copy to its originals. [] for a marker that
 * is missing, null for one that cannot be read just now: the chain is not
 * known then, and a retry without it would leave the earlier ones behind.
 * Never throws.
 */
function retriedOriginals(audioFile) {
  try {
    return retriedOriginalsIn(readMarker(markerPath(audioFile)));
  } catch (_) {
    return null;
  }
}

/** The recording no longer waits (processed, or removed). Never throws. */
function clearPending(audioFile) {
  if (!audioFile) return;
  try {
    fs.rmSync(markerPath(audioFile), { force: true });
  } catch (_) {
    /* best-effort */
  }
}

// {} for a missing or garbled marker; throws when it cannot be read just now,
// so the marker is kept rather than read as one without a name or note.
function readMarker(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf-8');
  } catch (err) {
    if (err?.code === 'ENOENT') return {};
    throw err;
  }
  try {
    const data = JSON.parse(raw);
    return data && typeof data === 'object' ? data : {};
  } catch (_) {
    return {};
  }
}

function readNote(file) {
  const raw = fs.readFileSync(file, 'utf-8');
  return file.endsWith('.json') ? JSON.parse(raw) : parseMeetingMarkdown(raw, file);
}

// A continuation segment already appended to its note is listed there. Throws
// when that note cannot be read just now (not when it is missing or garbled).
function continuationAppended(audioFile, appendTo) {
  if (!appendTo || typeof appendTo !== 'string') return false;
  try {
    const list = readNote(appendTo).continued_recordings;
    return Array.isArray(list) && list.includes(path.basename(audioFile, path.extname(audioFile)));
  } catch (err) {
    if (err?.code && err.code !== 'ENOENT') throw err;
    return false; // no such note, or not one we can parse
  }
}

/**
 * At launch, make every recording that was saved but never processed visible.
 * For each marker in `recordingsDir`:
 *   - its audio is gone (processed and removed, or deleted): drop the marker;
 *     any other error reading it, or the marker, keeps the marker;
 *   - its own note exists, or it is a continuation already appended to its
 *     note: drop the marker, a note shows it;
 *   - its audio is empty: drop the marker, there is nothing to process;
 *   - otherwise write a note for it with `writeNote(summaryFile, name,
 *     notesText)` (the typed notes kept in the marker, else ''), then drop the
 *     marker. A failed write keeps the marker for the next launch.
 * A marker, or the note it continues, that cannot be read just now is kept.
 * `inUse(audioFile)` names a recording this launch already works on (being
 * recorded or queued); it is left alone.
 * A recording that never got to Stop (a crash, or a quit whose Stop did not
 * finish) has no notes in its marker; its typed notes are still in the shared
 * draft of its session name. `draft.read(name)` gives that draft (null without
 * one) and `draft.drop(name)` removes it once a note has it. Every recording
 * start clears the draft of its name (see settleDraft), so a draft belongs to
 * the recording started last under that name: it goes only to that recording,
 * as its file name (`sysaudio-<start>-<name>.webm`) tells, and only when its
 * marker has no notes and it never reached the queue (Stop took the draft
 * then). Imports and Try again copies never get a draft. A draft that cannot be
 * read just now keeps the marker.
 * Returns what it did, for logging and tests.
 */
function surfaceUnprocessed({
  recordingsDir, summaryFileFor, writeNote, inUse = () => false, log = () => {}, draft = null,
}) {
  const result = { surfaced: [], alreadyVisible: [], gone: [], empty: [] };
  let entries;
  try {
    entries = fs.readdirSync(recordingsDir);
  } catch (_) {
    return result; // no recordings/ yet
  }
  const latest = latestRecordings(recordingsDir, entries);
  for (const entry of entries) {
    if (!entry.startsWith('.') || !entry.endsWith(SUFFIX)) continue;
    const audioName = entry.slice(1, -SUFFIX.length);
    if (!audioName || path.basename(audioName) !== audioName) continue;
    const marker = path.join(recordingsDir, entry);
    const audioFile = path.join(recordingsDir, audioName);
    if (inUse(audioFile)) continue;
    const drop = () => {
      try { fs.rmSync(marker, { force: true }); } catch (_) { /* */ }
    };
    let size = -1;
    try {
      const st = fs.statSync(audioFile);
      if (st.isFile()) size = st.size;
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        log(`[recovery] could not read ${audioName}: ${err?.message || err}`);
        continue; // maybe a passing error: keep the marker
      }
    }
    if (size < 0) {
      drop();
      result.gone.push(audioFile);
      continue;
    }
    if (size === 0) {
      drop();
      result.empty.push(audioFile);
      continue;
    }
    let info;
    try {
      info = readMarker(marker);
    } catch (err) {
      log(`[recovery] could not read the marker of ${audioName}: ${err?.message || err}`);
      continue;
    }
    const summaryFile = summaryFileFor(audioFile);
    let visible;
    try {
      visible = fs.existsSync(summaryFile) || continuationAppended(audioFile, info.appendTo);
    } catch (err) {
      log(`[recovery] could not read the note ${audioName} continues: ${err?.message || err}`);
      continue;
    }
    if (visible) {
      drop();
      result.alreadyVisible.push(audioFile);
      continue;
    }
    const name = typeof info.sessionName === 'string' && info.sessionName.trim()
      ? info.sessionName.trim()
      : 'Note';
    // The name the recording was started with: its draft and file are keyed on it.
    const startName = typeof info.sessionName === 'string' && info.sessionName ? info.sessionName : 'Note';
    let notesText = typeof info.notesText === 'string' ? info.notesText : '';
    let fromDraft = false;
    if (draft && ownsDraft(info) && latest.owns(entry, startName)) {
      let text;
      try {
        text = draft.read(startName);
      } catch (err) {
        log(`[recovery] could not read the notes draft of ${audioName}: ${err?.message || err}`);
        continue; // keep the marker, and the draft, for the next launch
      }
      if (typeof text === 'string' && text.trim()) {
        notesText = text;
        fromDraft = true;
      }
    }
    try {
      writeNote(summaryFile, name, notesText);
      drop();
      if (fromDraft) {
        try { draft.drop(startName); } catch (_) { /* best-effort */ }
      }
      result.surfaced.push({ audioFile, summaryFile, name });
      log(`[recovery] unprocessed recording ${audioName} now has a note`);
    } catch (err) {
      log(`[recovery] could not write a note for ${audioName}: ${err?.message || err}`);
    }
  }
  return result;
}

/**
 * A recording is about to start under `sessionName`. `text` is what the draft
 * file of that name still holds ('' without one), typed during an earlier
 * recording that never got to Stop (a crash whose note could not be written at
 * launch, or a window that went away while recording). It goes into the marker
 * of the recording it belongs to, told as surfaceUnprocessed tells it, so the
 * note the next launch writes for that recording has it. Without text the
 * marker says so: what is typed from here on is not that recording's.
 * True once a marker holds the text. False when it is still the caller's to
 * keep: there is no such recording, this launch works on it (`inUse`), or the
 * next launch would write no note for it (it has one, or no audio).
 * Never throws.
 */
function settleDraft({ recordingsDir, sessionName, text, summaryFileFor, inUse = () => false }) {
  try {
    const latest = latestRecordings(recordingsDir, fs.readdirSync(recordingsDir));
    const entry = latest.ofDraft(sessionName);
    if (!entry) return false;
    const audioFile = path.join(recordingsDir, entry.slice(1, -SUFFIX.length));
    const info = readMarker(path.join(recordingsDir, entry));
    if (!ownsDraft(info) || !latest.owns(entry, info.sessionName || 'Note') || inUse(audioFile)) return false;
    const st = fs.statSync(audioFile);
    if (!st.isFile() || !st.size || fs.existsSync(summaryFileFor(audioFile))
      || continuationAppended(audioFile, info.appendTo)) return false;
    return markPending(audioFile, {
      sessionName: info.sessionName, appendTo: info.appendTo || null, notesText: text.trim() ? text : '',
    });
  } catch (_) {
    return false;
  }
}

// Whether a recording's typed notes are still in the draft of its name: Stop
// moves them into the marker, and the queue only gets what Stop handed over.
function ownsDraft(info) {
  return typeof info.notesText !== 'string' && !info.queued;
}

// The name part of a recording's file name, as main.js builds it.
function fileStem(sessionName) {
  return String(sessionName).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

const RECORDING = /^\.sysaudio-(\d+)-(.+)\.webm\.pending$/;

// The recording started last for each draft file, by the start time in its file
// name: names whose file names differ (an emoji) can share a draft, and names
// cut to the same file name can have one each. On a disk that ignores case,
// "Call" and "call" share a draft too. A marker that cannot be read, or tells
// no name, does not tell its draft: nothing started before it under its file
// name owns one.
// Continuations count too: one may have typed into the draft of its name last.
// An import never matches, and a Try again copy (`...-<name>-1.webm`, whose
// marker keeps the original's name) counts for neither: it started nothing.
function latestRecordings(recordingsDir, entries) {
  const byDraft = newest();
  const nameless = newest();
  const fold = ignoresCase(recordingsDir, entries) ? (key) => key.toLowerCase() : (key) => key;
  const draftKey = (name) => fold(safeSessionStem(name));
  for (const entry of entries) {
    const m = RECORDING.exec(entry);
    if (!m) continue;
    const [, start, stem] = m;
    const time = Number(start);
    let info = {};
    try {
      info = readMarker(path.join(recordingsDir, entry));
    } catch (_) { /* counts by its file name */ }
    if (typeof info.sessionName !== 'string') {
      nameless.add(fold(stem), entry, time);
    } else if (fileStem(info.sessionName || 'Note') === stem) {
      byDraft.add(draftKey(info.sessionName || 'Note'), entry, time);
    }
  }
  const ofDraft = (name) => byDraft.map.get(draftKey(name));
  const owns = (entry, name) => {
    if (ofDraft(name) !== entry) return false;
    const other = nameless.at.get(fold(fileStem(name)));
    return other === undefined || other < byDraft.at.get(draftKey(name));
  };
  return { ofDraft, owns };
}

// The disk decides, not the platform: whether a marker is also there under
// another case. The drafts are in the same storage folder.
function ignoresCase(recordingsDir, entries) {
  const marker = entries.find((entry) => RECORDING.test(entry));
  if (!marker) return false;
  const other = marker.toUpperCase();
  return !entries.includes(other) && fs.existsSync(path.join(recordingsDir, other));
}

function newest() {
  const map = new Map();
  const at = new Map();
  return {
    map,
    at,
    add(key, entry, time) {
      if (!map.has(key) || time > at.get(key)) {
        map.set(key, entry);
        at.set(key, time);
      } else if (time === at.get(key)) {
        map.set(key, null); // a tie: nobody can say whose draft it is
      }
    },
  };
}

module.exports = { markerPath, markPending, clearPending, pendingNotes, notesCleared, retriedOriginals, settleDraft, surfaceUnprocessed };
