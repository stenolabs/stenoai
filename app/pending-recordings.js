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
const { parseMeetingMarkdown } = require('./meeting-markdown');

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
 */
function markPending(audioFile, { sessionName = null, appendTo = null, notesText } = {}) {
  if (!audioFile) return false;
  let notes = notesText;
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
      JSON.stringify({ sessionName, appendTo, notesText: notes, markedAt: new Date().toISOString() }),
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
 * one) and `draft.drop(name)` removes it once a note has it. A recording start
 * deletes the draft of its name, so a draft belongs to the latest recording of
 * that name: it goes only to the newest marker of the name (continuations
 * included), and only when that marker has no notes and continues no note.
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
  const newestOfName = newestMarkers(recordingsDir, entries);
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
    const name = markerName(info);
    let notesText = typeof info.notesText === 'string' ? info.notesText : '';
    let fromDraft = false;
    if (draft && typeof info.notesText !== 'string' && !info.appendTo && newestOfName.get(name) === entry) {
      try {
        const text = draft.read(name);
        if (typeof text === 'string' && text.trim()) {
          notesText = text;
          fromDraft = true;
        }
      } catch (_) { /* no draft to read: the note goes without */ }
    }
    try {
      writeNote(summaryFile, name, notesText);
      drop();
      if (fromDraft) {
        try { draft.drop(name); } catch (_) { /* best-effort */ }
      }
      result.surfaced.push({ audioFile, summaryFile, name });
      log(`[recovery] unprocessed recording ${audioName} now has a note`);
    } catch (err) {
      log(`[recovery] could not write a note for ${audioName}: ${err?.message || err}`);
    }
  }
  return result;
}

function markerName(info) {
  return typeof info.sessionName === 'string' && info.sessionName.trim() ? info.sessionName.trim() : 'Note';
}

// For each session name, the marker (entry name) of the recording made last
// with that name, by markedAt. A continuation counts too: it may have typed
// into the draft of its name last, so an older marker does not get it.
function newestMarkers(recordingsDir, entries) {
  const newest = new Map();
  const at = new Map();
  for (const entry of entries) {
    if (!entry.startsWith('.') || !entry.endsWith(SUFFIX)) continue;
    let info;
    try {
      info = readMarker(path.join(recordingsDir, entry));
    } catch (_) {
      info = {};
    }
    const name = markerName(info);
    const time = Date.parse(info.markedAt) || 0;
    if (!newest.has(name) || time > at.get(name)) {
      newest.set(name, entry);
      at.set(name, time);
    } else if (time === at.get(name)) {
      newest.set(name, null); // a tie: nobody can say whose draft it is
    }
  }
  return newest;
}

module.exports = { markerPath, markPending, clearPending, pendingNotes, surfaceUnprocessed };
