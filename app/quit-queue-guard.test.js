'use strict';
// Quit vs the processing queue (follow-up to child-tracker.js). Once will-quit
// has stopped the backend jobs, the queue must not start the next recording
// (the stopped job's failure path schedules it), and a crash exit that skips
// will-quit must still stop them. Exercises the real main.js code.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

const processNext = file.statements.find((statement) =>
  ts.isFunctionDeclaration(statement) && statement.name?.text === 'processNextInQueue');
assert.ok(processNext, 'processNextInQueue must exist');

function runQueue({ closed }) {
  const job = { audioFile: '/synthetic/recordings/rec.webm', sessionName: 'Synthetic' };
  const spawned = [];
  const sandbox = {
    isProcessing: false,
    processingQueue: [job],
    currentProcessingJob: null,
    currentProcessingStartedAtMs: 0,
    backendJobs: { closed, track: (proc) => proc },
    spawn: (...args) => { spawned.push(args); throw new Error('stop here'); },
    console: { log() {}, error() {}, warn() {} },
  };
  vm.runInNewContext(`${processNext.getText(file)}\nresult = processNextInQueue();`, sandbox);
  return { sandbox, job, spawned };
}

test('after quit stopped the backend jobs, the queue starts nothing and keeps the job', async () => {
  const { sandbox, job, spawned } = runQueue({ closed: true });
  await sandbox.result;
  assert.equal(sandbox.isProcessing, false);
  assert.deepEqual(sandbox.processingQueue, [job], 'the recording stays queued, untouched');
  assert.equal(sandbox.currentProcessingJob, null);
  assert.equal(spawned.length, 0);
});

test('control: while the app runs, the queue takes the job', async () => {
  const { sandbox } = runQueue({ closed: false });
  // The rest of the pipeline is not stubbed; only how far it got matters.
  await sandbox.result.catch(() => {});
  assert.equal(sandbox.processingQueue.length, 0, 'the job was taken off the queue');
  assert.equal(sandbox.currentProcessingJob?.sessionName, 'Synthetic');
});

test('a crash exit (process.exit, no will-quit) still stops the backend jobs', () => {
  const exitHook = file.statements.find((statement) => {
    if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return false;
    const call = statement.expression;
    return ts.isPropertyAccessExpression(call.expression)
      && call.expression.expression.getText(file) === 'process'
      && call.expression.name.text === 'on'
      && ts.isStringLiteral(call.arguments[0]) && call.arguments[0].text === 'exit';
  });
  assert.ok(exitHook, "main.js registers a process 'exit' handler");
  const handlers = [];
  const stopped = [];
  vm.runInNewContext(exitHook.getText(file), {
    process: { on: (_name, fn) => handlers.push(fn) },
    backendJobs: { stopAll: (kill) => stopped.push(kill) },
    killProcessTreeNow: 'the-tree-kill',
  });
  assert.equal(handlers.length, 1);
  handlers[0](1);
  assert.deepEqual(stopped, ['the-tree-kill'], 'stops them synchronously, with the tree kill');
});
