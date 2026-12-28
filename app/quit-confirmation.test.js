'use strict';
// Which quit confirmation the app asks for (before-quit in main.js). Quit
// stops every backend job (child-tracker.js), so a note rewrite started from
// a note - Re-summarize, Re-transcribe, a report, a title - must be asked
// about as well, not only the recording queue.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { quitConfirmation, coversWork } = require('./quit-confirmation');

const idle = { recording: false, isProcessing: false, queueLength: 0, noteJobs: 0, backendJobs: 0 };

test('nothing running: quit without asking', () => {
  assert.equal(quitConfirmation(idle), null);
});

test('a recording is asked about first', () => {
  assert.deepEqual(quitConfirmation({ ...idle, recording: true }), { type: 'recording' });
});

test('the recording dialog also names the processing and note rewrites the quit would stop', () => {
  assert.deepEqual(
    quitConfirmation({ ...idle, recording: true, isProcessing: true, queueLength: 1, noteJobs: 2, backendJobs: 3 }),
    { type: 'recording', jobCount: 2, noteJobCount: 2 },
  );
  // With the queue idle every backend job is a note rewrite.
  assert.deepEqual(
    quitConfirmation({ ...idle, recording: true, backendJobs: 1 }),
    { type: 'recording', noteJobCount: 1 },
  );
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

test('a second rewrite of the same note is counted while the queue runs', () => {
  // Two rewrites of one note share its activeReprocessJobs entry; the backend
  // jobs beside the running pipeline still show the second one.
  assert.deepEqual(
    quitConfirmation({ ...idle, isProcessing: true, noteJobs: 1, backendJobs: 3 }),
    { type: 'processing', jobCount: 1, noteJobCount: 2 },
  );
  assert.deepEqual(
    quitConfirmation({ ...idle, recording: true, isProcessing: true, noteJobs: 1, backendJobs: 3 }),
    { type: 'recording', jobCount: 1, noteJobCount: 2 },
  );
});

test('a yes covers what was asked about, and nothing that came on top', () => {
  const recording = { type: 'recording' };
  const processing = { type: 'processing', jobCount: 1 };
  const noteJobs = { type: 'noteJobs', jobCount: 1 };
  const covered = [
    [recording, recording],
    [processing, processing],
    [noteJobs, noteJobs],
    [recording, processing], // stopped in between, so it is in the queue now
    [{ ...recording, jobCount: 1 }, { ...processing, jobCount: 2 }],
    [{ ...processing, jobCount: 2, noteJobCount: 1 }, processing],
    [{ ...processing, noteJobCount: 1 }, noteJobs],
    [{ ...recording, noteJobCount: 1 }, noteJobs],
  ];
  const notCovered = [
    [null, processing],
    [processing, recording],
    [noteJobs, recording],
    [processing, { ...processing, jobCount: 2 }],
    [processing, { ...processing, noteJobCount: 1 }],
    [processing, noteJobs],
    [noteJobs, processing],
    [noteJobs, { ...noteJobs, jobCount: 2 }],
    [recording, { ...recording, jobCount: 1 }],
    [recording, { ...processing, jobCount: 2 }],
  ];
  for (const [agreed, ask] of covered) assert.equal(coversWork(agreed, ask), true, JSON.stringify([agreed, ask]));
  for (const [agreed, ask] of notCovered) assert.equal(coversWork(agreed, ask), false, JSON.stringify([agreed, ask]));
});
