'use strict';
// process-streaming prints SUMMARY_DISCARDED when the model stopped at its
// length limit. The app must take the streamed text down at once and nothing
// else: 'note-updated' would release the note while the job still runs. This
// runs main.js's own stdout handler, extracted from the source.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { makeLineReader } = require('./backend-stream');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

function find(node, match) {
  if (match(node)) return node;
  return ts.forEachChild(node, (child) => find(child, match));
}

const handler = find(file, (node) =>
  ts.isCallExpression(node) && node.expression.getText(file) === 'proc.stdout.on' &&
  node.arguments[0].text === 'data' &&
  node.arguments[1].getText(file).includes("logPipelineStdoutLine(line, 'process-streaming')"));
assert.ok(handler, 'the process-streaming stdout handler must exist');

function run(line, summaryFile) {
  const sent = [];
  const onData = vm.runInNewContext(`(${handler.arguments[1].getText(file)})`, {
    watchdog: { reset() {} },
    stdoutReader: makeLineReader(),
    logPipelineStdoutLine() {},
    sendDebugLog() {},
    forwardDiagnosticStdout() {},
    mainWindow: {
      isDestroyed: () => false,
      webContents: { send: (channel, data) => sent.push([channel, { ...data }]) },
    },
    currentProcessingJob: { audioFile: '/rec/weekly.webm', sessionName: 'Weekly', summaryFile },
  });
  onData(Buffer.from(`${line}\r\n`));
  return sent;
}

test('a cut-off summary only takes the streamed text of its own note down', () => {
  assert.deepEqual(run('SUMMARY_DISCARDED', '/out/weekly_summary.md'), [
    ['summary-discarded', { sessionName: 'Weekly', summaryFile: '/out/weekly_summary.md' }],
  ]);
});

test('a Whisper recording or import has no note yet and is named by its session', () => {
  assert.deepEqual(run('SUMMARY_DISCARDED', undefined), [
    ['summary-discarded', { sessionName: 'Weekly', summaryFile: undefined }],
  ]);
});

test('only the exact line counts', () => {
  assert.deepEqual(run('SUMMARY_DISCARDED_X', undefined), []);
});
