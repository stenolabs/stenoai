'use strict';
// Which quit confirmation the app asks for (before-quit in main.js). Quit
// stops every backend job (child-tracker.js), so a note rewrite started from
// a note - Re-summarize, Re-transcribe, a report, a title - must be asked
// about as well, not only the recording queue.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { quitConfirmation } = require('./quit-confirmation');

const idle = { recording: false, isProcessing: false, queueLength: 0, noteJobs: 0, backendJobs: 0 };

test('nothing running: quit without asking', () => {
  assert.equal(quitConfirmation(idle), null);
});

test('a recording is asked about first', () => {
  assert.deepEqual(quitConfirmation({ ...idle, recording: true, isProcessing: true, noteJobs: 2 }), { type: 'recording' });
});

test('the processing queue counts the running job and the queued ones', () => {
  assert.deepEqual(quitConfirmation({ ...idle, isProcessing: true, queueLength: 2 }), { type: 'processing', jobCount: 3 });
  assert.deepEqual(quitConfirmation({ ...idle, queueLength: 1 }), { type: 'processing', jobCount: 1 });
});

test('a note rewrite running on its own is asked about', () => {
  assert.deepEqual(quitConfirmation({ ...idle, noteJobs: 1, backendJobs: 1 }), { type: 'noteJobs', jobCount: 1 });
});

test('every job the quit would stop is counted, whichever count is larger', () => {
  assert.deepEqual(quitConfirmation({ ...idle, backendJobs: 1 }), { type: 'noteJobs', jobCount: 1 });
  assert.deepEqual(quitConfirmation({ ...idle, noteJobs: 2, backendJobs: 1 }), { type: 'noteJobs', jobCount: 2 });
});

test('a note rewrite running beside the queue is named in the processing dialog too', () => {
  assert.deepEqual(
    quitConfirmation({ ...idle, isProcessing: true, noteJobs: 1, backendJobs: 2 }),
    { type: 'processing', jobCount: 1, noteJobCount: 1 },
  );
});
