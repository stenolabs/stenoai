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
// starts (or the file is queued) and removed when a run wrote its note. At the
// next launch, surfaceUnprocessed turns every marker whose audio is still there
// into something the user can see: the recording's own note if it has one
// (the instant note of a Parakeet recording), or else a new note for it, which
// offers Re-transcribe because its recording is on disk.
//
// Nothing is processed automatically at launch: the quit dialog tells the user
// that quitting cancels processing, and a recording that crashed the backend
// would otherwise crash it again on every launch.

const fs = require('fs');
const path = require('path');

const SUFFIX = '.pending';

function markerPath(audioFile) {
  return path.join(path.dirname(audioFile), `.${path.basename(audioFile)}${SUFFIX}`);
}

/** Record that `audioFile` waits for processing. Best-effort, never throws. */
function markPending(audioFile, { sessionName = null, appendTo = null, notesText = null } = {}) {
  if (!audioFile) return;
  try {
    fs.writeFileSync(
      markerPath(audioFile),
      JSON.stringify({ sessionName, appendTo, notesText, markedAt: new Date().toISOString() }),
      'utf-8',
    );
  } catch (_) {
    // Losing a marker only loses the recovery hint, never the recording.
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

function readMarker(file) {
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf-8'));
    return data && typeof data === 'object' ? data : {};
  } catch (_) {
    return {};
  }
}

/**
 * At launch, make every recording that was saved but never processed visible.
 * For each marker in `recordingsDir`:
 *   - its audio is gone (processed and removed, or deleted): drop the marker;
 *   - its own note exists, or `alreadyIn(audioFile, info)` (a continuation
 *     already appended to its note): drop the marker, a note shows it; typed
 *     notes from the marker go to the existing own note via `keepNotes`;
 *   - its audio is empty: drop the marker, there is nothing to process;
 *   - otherwise write a note for it with `writeNote(summaryFile, name)`, then
 *     drop the marker. A failed write keeps the marker for the next launch.
 * `inUse(audioFile)` names a recording this launch already works on (being
 * recorded or queued); it is left alone.
 * Returns what it did, for logging and tests.
 */
function surfaceUnprocessed({
  recordingsDir, summaryFileFor, writeNote, inUse = () => false,
  alreadyIn = () => false, keepNotes = () => {}, log = () => {},
}) {
  const result = { surfaced: [], alreadyVisible: [], gone: [], empty: [] };
  let entries;
  try {
    entries = fs.readdirSync(recordingsDir);
  } catch (_) {
    return result; // no recordings/ yet
  }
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
    } catch (_) { /* gone */ }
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
    const info = readMarker(marker);
    const summaryFile = summaryFileFor(audioFile);
    if (fs.existsSync(summaryFile)) {
      try {
        if (info.notesText) keepNotes(summaryFile, info.notesText);
      } catch (err) {
        log(`[recovery] could not keep the notes of ${audioName}: ${err?.message || err}`);
        continue; // keep the marker, try again next launch
      }
      drop();
      result.alreadyVisible.push(audioFile);
      continue;
    }
    if (alreadyIn(audioFile, info)) {
      drop();
      result.alreadyVisible.push(audioFile);
      continue;
    }
    const name = typeof info.sessionName === 'string' && info.sessionName.trim()
      ? info.sessionName.trim()
      : 'Note';
    try {
      writeNote(summaryFile, name, info);
      drop();
      result.surfaced.push({ audioFile, summaryFile, name });
      log(`[recovery] unprocessed recording ${audioName} now has a note`);
    } catch (err) {
      log(`[recovery] could not write a note for ${audioName}: ${err?.message || err}`);
    }
  }
  return result;
}

module.exports = { markerPath, markPending, clearPending, surfaceUnprocessed };
