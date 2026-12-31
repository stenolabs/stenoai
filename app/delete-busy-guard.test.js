'use strict';
// A note must not be deleted while a job still works on it: the delete would
// take the audio and sidecars, and the job would write files for a note that is
// gone. Whisper recordings and imports queue without a `summaryFile`, so the
// guard has to find their note through the audio file. Runs main.js's own code.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { makeLineReader } = require('./backend-stream');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

function declaration(name) {
  const node = file.statements.find((s) => ts.isFunctionDeclaration(s) && s.name.text === name);
  assert.ok(node, `${name} must exist in main.js`);
  return node.getText(file);
}

const out = path.resolve('/data/output');
const note = (stem, dir = out) => path.join(dir, `${stem}_summary.md`);

function context({ current = null, queue = [], outputDir = out, jobs = [] } = {}) {
  const sandbox = vm.createContext({
    path,
    canonicalPathForCompare: (p) => p,
    getOutputDir: () => outputDir,
    currentProcessingJob: current,
    processingQueue: queue,
    activeReprocessJobs: new Set(jobs),
    currentRecordingAppendTarget: null,
  });
  for (const name of ['summaryStemKey', 'summaryFileForAudio', 'isSummaryBusy', 'isJobNote']) {
    vm.runInContext(declaration(name), sandbox);
  }
  return sandbox;
}

const job = { audioFile: '/data/recordings/interview.m4a', sessionName: 'Interview' };

test('the note of a running or queued import is protected, others are not', () => {
  for (const state of [{ current: job }, { queue: [job] }]) {
    const { isJobNote } = context(state);
    assert.equal(isJobNote(note('interview')), true);
    assert.equal(isJobNote(path.join(out, 'interview_summary.json')), true);
    assert.equal(isJobNote(note('interview-2')), false);
  }
  assert.equal(context().isJobNote(note('interview')), false);
});

test('changing the storage folder during the run keeps the note protected', async () => {
  const sandbox = context({ queue: [{ ...job }] });
  // Only the start of the job matters here: stop right after it.
  Object.assign(sandbox, {
    isProcessing: false,
    backendJobs: {},
    console: { log() {} },
    loadTranscriptionContext: () => { throw new Error('stop here'); },
  });
  vm.runInContext(declaration('processNextInQueue'), sandbox);
  await assert.rejects(sandbox.processNextInQueue(), /stop here/);
  sandbox.getOutputDir = () => path.resolve('/elsewhere/output');
  assert.equal(sandbox.isJobNote(note('interview')), true);
});

test('the note the backend says it saved is the protected one', () => {
  // The folder changed just as the job started: the backend saw the new one
  // before main did.
  const elsewhere = path.resolve('/elsewhere/output');
  let handler;
  (function visit(node) {
    if (ts.isCallExpression(node) && node.expression.getText(file) === 'proc.stdout.on'
      && node.arguments[1].getText(file).includes("logPipelineStdoutLine(line, 'process-streaming')")) {
      handler = node.arguments[1].getText(file);
    }
    ts.forEachChild(node, visit);
  })(file);
  assert.ok(handler, 'the process-streaming stdout handler must exist');
  for (const marker of ['EARLY_SAVED', 'SAVED']) {
    const sandbox = context({ current: { ...job, noteFile: note('interview') } });
    Object.assign(sandbox, {
      watchdog: { reset() {} },
      stdoutReader: makeLineReader(),
      logPipelineStdoutLine() {},
      sendDebugLog() {},
      savedSummaryFile: null,
      mainWindow: null,
    });
    vm.runInContext(`(${handler})`, sandbox)(Buffer.from(`${marker}:${note('interview', elsewhere)}\r\n`));
    assert.equal(sandbox.isJobNote(note('interview', elsewhere)), true, marker);
  }
});

test('edits of a finished import note stay possible while its report is written', () => {
  assert.equal(context({ current: job }).isSummaryBusy(note('interview')), false);
});

test('delete-meeting asks both guards before it hides the note', () => {
  const start = source.indexOf("ipcMain.handle('delete-meeting'");
  const body = source.slice(start, source.indexOf('ipcMain.handle(', start + 1));
  const guard = body.indexOf('isSummaryBusy(summaryPath) || isJobNote(summaryPath)');
  assert.ok(start !== -1 && guard !== -1);
  assert.ok(guard < body.indexOf('renameSync'), 'the guard must come before the rename');
});

test('a note stays busy until its last job has ended', () => {
  const [title, report] = [{ summaryFile: note('interview') }, { summaryFile: note('interview') }];
  const sandbox = context({ jobs: [title, report] });
  sandbox.activeReprocessJobs.delete(title);
  assert.equal(sandbox.isSummaryBusy(path.join(out, 'interview_summary.json')), true);
  sandbox.activeReprocessJobs.delete(report);
  assert.equal(sandbox.isSummaryBusy(note('interview')), false);
});
