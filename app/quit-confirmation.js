'use strict';

// Which confirmation quitting needs, if any (before-quit in main.js). Quit
// stops every tracked backend job (child-tracker.js), so each kind of work it
// would throw away is asked about first:
//   - a recording: it is stopped and saved, then queued;
//   - the processing queue: the running job and the queued recordings;
//   - a note rewrite started from a note (Re-summarize, Re-transcribe, a
//     report, a title), which runs outside the queue.
// One dialog at a time, in that order; the recording one also names the
// processing and the rewrites, the processing one the rewrites, so
// confirming one dialog never stops work nobody was asked about. noteJobs is
// the rewrites registered in activeReprocessJobs, backendJobs the processes
// the quit would stop. Pure.
function quitConfirmation({ recording, isProcessing, queueLength, noteJobs, backendJobs }) {
  const queued = queueLength + (isProcessing ? 1 : 0);
  // With the queue busy only the registered rewrites count (backendJobs
  // includes the pipeline); with it idle every backend job is a rewrite, so
  // the larger count wins and none is stopped without being asked about.
  const notes = queued > 0 ? noteJobs || 0 : Math.max(noteJobs || 0, backendJobs || 0);
  if (recording) {
    const ask = { type: 'recording' };
    if (queued > 0) ask.jobCount = queued;
    if (notes > 0) ask.noteJobCount = notes;
    return ask;
  }
  if (queued > 0) {
    const ask = { type: 'processing', jobCount: queued };
    if (notes > 0) ask.noteJobCount = notes;
    return ask;
  }
  if (notes > 0) return { type: 'noteJobs', jobCount: notes };
  return null;
}

module.exports = { quitConfirmation };
