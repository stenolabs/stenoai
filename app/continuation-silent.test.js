'use strict';
// process-streaming prints CONTINUATION_SILENT when a continued recording held
// no speech. The app must then drop the recording's pending marker, or the next
// launch shows the silent segment as a note of its own. Other lines, among them
// a failed transcription, must keep the marker. This runs main.js's own stdout
// handler for process-streaming, extracted from the source.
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

// The handler is found by its log call, not by the line it must handle, so a
// missing CONTINUATION_SILENT branch fails the assertions below, not the lookup.
const handler = find(file, (node) =>
  ts.isCallExpression(node) && node.expression.getText(file) === 'proc.stdout.on' &&
  node.arguments[0].text === 'data' &&
  node.arguments[1].getText(file).includes("logPipelineStdoutLine(line, 'process-streaming')"));
assert.ok(handler, 'the process-streaming stdout handler must exist');

function run(lines, { appendTo = '/out/weekly_summary.md' } = {}) {
  const cleared = [];
  const sandbox = {
    watchdog: { reset() {} },
    stdoutReader: makeLineReader(),
    logPipelineStdoutLine() {},
    sendDebugLog() {},
    forwardDiagnosticStdout() {},
    trackEvent() {},
    durationBucket: () => 'x',
    Buffer,
    Date,
    console,
    mainWindow: null,
    currentProcessingJob: { audioFile: '/rec/meeting.wav', sessionName: 's', summaryFile: '/out/s.json', appendTo },
    pendingRecordings: { clearPending: (audioFile) => cleared.push(audioFile) },
    transcriptionCtx: {},
    summarizationCtx: {},
    processingStage: 'transcription',
    transcriptionEndedAtMs: 0,
    currentProcessingStartedAtMs: 0,
    summarizationCompleted: false,
    summarizationStreamError: null,
    savedSummaryFile: null,
    transcriptionFailedMsg: null,
    lastHeartbeatLogAt: 0,
  };
  const onData = vm.runInNewContext(`(${handler.arguments[1].getText(file)})`, sandbox);
  onData(Buffer.from(lines.join('\r\n') + '\r\n'));
  return cleared;
}

test('a silent continuation drops its pending marker', () => {
  assert.deepEqual(run(['CONTINUATION_SILENT']), ['/rec/meeting.wav']);
});

test('a failed transcription or a saved note line keeps the marker in the stream', () => {
  assert.deepEqual(run(['TRANSCRIPTION_FAILED: out of memory', 'SAVED:/out/s.json', 'STREAM_COMPLETE']), []);
});

test('only the exact line counts', () => {
  assert.deepEqual(run(['CONTINUATION_SILENT_X', 'note: CONTINUATION_SILENT']), []);
});

test('a job that continues no note keeps its marker on the line', () => {
  assert.deepEqual(run(['CONTINUATION_SILENT'], { appendTo: null }), []);
});
