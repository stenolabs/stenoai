'use strict';

// Which confirmation quitting needs, if any (before-quit in main.js). Quit
// stops every tracked backend job (child-tracker.js), so each kind of work it
// would throw away is asked about first:
//   - a recording: it is stopped and saved, then queued;
//   - the processing queue: the running job and the queued recordings;
//   - a note rewrite started from a note (Re-summarize, Re-transcribe, a
//     report, a title), which runs outside the queue.
// One dialog at a time, in that order; the processing one also names the
// rewrites. noteJobs is the rewrites registered
// in activeReprocessJobs, backendJobs the processes the quit would stop; the
// larger counts, so no job is stopped without being asked about. Pure.
function quitConfirmation({ recording, isProcessing, queueLength, noteJobs, backendJobs }) {
  if (recording) return { type: 'recording' };
  if (isProcessing || queueLength > 0) {
    // A rewrite running beside the queue is named there too. Only the
    // registered rewrites count: backendJobs includes the pipeline itself.
    const ask = { type: 'processing', jobCount: queueLength + (isProcessing ? 1 : 0) };
    if (noteJobs > 0) ask.noteJobCount = noteJobs;
    return ask;
  }
  const jobCount = Math.max(noteJobs || 0, backendJobs || 0);
  if (jobCount > 0) return { type: 'noteJobs', jobCount };
  return null;
}

module.exports = { quitConfirmation };
