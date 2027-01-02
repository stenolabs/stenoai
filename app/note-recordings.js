const fs = require('fs');
const path = require('path');
const { parseMeetingMarkdown } = require('./meeting-markdown');

/**
 * The stems of a note's further recordings, with null for a part whose
 * recording the note does not name (continued before that list existed).
 */
function continuedStems(notePath) {
  try {
    const text = fs.readFileSync(notePath, 'utf-8');
    const note = notePath.endsWith('.json') ? JSON.parse(text) : parseMeetingMarkdown(text, notePath);
    const stems = Array.isArray(note.continued_recordings) ? note.continued_recordings : [];
    const parts = (note.transcript || '').match(/^--- Resumed\b.*---$/gm) || [];
    return [...stems, ...Array(Math.max(0, parts.length - stems.length)).fill(null)];
  } catch {
    return [null];
  }
}

/**
 * Which recordings of a note are still on disk. `available` is about the first
 * one; `kept` is 'all' when Re-transcribe, which needs every part (`reprocess`
 * in simple_recorder.py), finds them, else 'some' or 'none'.
 */
function noteRecordings(recordingsDir, notePath) {
  // Derive the recording stem from the note filename: <stem>_summary.{md,json}.
  const base = path.basename(notePath).replace(/\.(md|json)$/, '');
  const stem = base.endsWith('_summary') ? base.slice(0, -'_summary'.length) : base;
  const onDisk = new Map(); // stem -> number of files
  try {
    // The recording keeps the note's stem with an arbitrary extension (native
    // .wav, system-audio .webm, imported .m4a/.mp3), so match on stem, not glob.
    for (const dirent of fs.readdirSync(recordingsDir, { withFileTypes: true })) {
      // Require a regular file — matches the Python _find_recording_for_stem
      // is_file() check, so a directory named e.g. `<stem>.wav` doesn't offer
      // a re-transcribe that then fails with RETRANSCRIBE_NO_AUDIO (#266).
      if (!dirent.isFile()) continue;
      const dot = dirent.name.lastIndexOf('.');
      const name = dot > 0 ? dirent.name.slice(0, dot) : dirent.name;
      onDisk.set(name, (onDisk.get(name) || 0) + 1);
    }
  } catch {
    // recordings dir may not exist yet
  }
  const parts = [stem, ...continuedStems(notePath)];
  let kept = 'none';
  // Two files of one name: Re-transcribe cannot tell which is the recording.
  if (parts.every((part) => onDisk.get(part) === 1)) kept = 'all';
  else if (parts.some((part) => onDisk.has(part))) kept = 'some';
  return { available: onDisk.has(stem), kept };
}

module.exports = { noteRecordings };
