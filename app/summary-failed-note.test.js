'use strict';
// When the summary of a new recording fails, process-streaming saves the note
// with its transcript and ends normally after a STREAM_ERROR line. The app must
// report the cause on the note, without the raw text, and still complete the
// run. This runs main.js's own close handler, extracted from the source.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { classifySummarizationStreamError } = require('./analytics-helpers');
const { classifyReprocessError } = require('./reprocess-error');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

function find(node, match) {
  if (match(node)) return node;
  return ts.forEachChild(node, (child) => find(child, match));
}

const handler = find(file, (node) =>
  ts.isCallExpression(node) && node.expression.getText(file) === 'proc.on' &&
  node.arguments[0].text === 'close' &&
  node.arguments[1].getText(file).includes('Completed streaming processing'));
assert.ok(handler, 'the process-streaming close handler must exist');

const NOTE = '/out/weekly_summary.md';

async function run(summarizationStreamError, { list = async () => '[]', jobFile = NOTE } = {}) {
  const sent = [];
  const events = [];
  const cleared = [];
  const onClose = vm.runInNewContext(`(${handler.arguments[1].getText(file)})`, {
    watchdog: { clear() {} },
    console: { log() {}, error() {} },
    currentProcessingJob: { audioFile: '/rec/weekly.webm', sessionName: 'Weekly', summaryFile: jobFile },
    pendingRecordings: { clearPending: (audioFile) => cleared.push(audioFile) },
    removeRetriedOriginal() {},
    obsidianSync: { syncNoteBySummaryPath() {} },
    mainWindow: {
      isDestroyed: () => false,
      webContents: { send: (channel, data) => sent.push([channel, { ...data }]) },
    },
    runPythonScript: list,
    isSameNoteFile: () => false,
    trackEvent: (name, props) => events.push([name, { ...props }]),
    classifySummarizationStreamError, classifyReprocessError,
    summarizationStreamError,
    summarizationCompleted: !summarizationStreamError,
    summaryDiscarded: Boolean(summarizationStreamError),
    savedSummaryFile: NOTE,
    transcriptionFailedMsg: null,
    stderrBuf: '',
    resolve() {},
    reject: assert.fail,
  });
  onClose(0);
  await new Promise((done) => setImmediate(done));
  return { sent: Object.fromEntries(sent), order: sent.map(([channel]) => channel), events, cleared };
}

test('a failed summary names its cause on the note and the run completes', async () => {
  const { sent, order, events, cleared } = await run('model "x" not found at http://10.0.0.5');
  assert.deepEqual(sent['summary-complete'], {
    success: false, sessionName: 'Weekly', summaryFile: NOTE, error_code: 'generation_model_unavailable',
  });
  // Not seconds earlier: until then the note still counts as being processed.
  assert.deepEqual(order, ['summary-complete', 'processing-complete']);
  assert.equal(sent['processing-complete'].success, true);
  assert.equal(sent['processing-complete'].notesGenerated, false);
  assert.equal(sent['processing-complete'].error_code, 'generation_model_unavailable');
  assert.equal(sent['processing-complete'].summaryFile, NOTE);
  assert.deepEqual(events.map(([name, props]) => [name, props.stage]), [['error_occurred', 'summarization']]);
  assert.doesNotMatch(JSON.stringify([sent, events]), /10\.0\.0\.5/);
  assert.deepEqual(cleared, ['/rec/weekly.webm']);
});

test('the cause waits for the list of notes, and comes also when that fails', async () => {
  const waiting = await run('boom', { list: () => new Promise(() => {}) });
  assert.deepEqual(waiting.order, []);
  const failed = await run('boom', { list: async () => { throw new Error('no list'); } });
  assert.deepEqual(failed.order, ['summary-complete', 'processing-complete']);
  assert.equal(failed.sent['summary-complete'].error_code, 'generation_failed');
  assert.equal(failed.sent['processing-complete'].summaryFailed, true);
});

test('an import, whose job has no note yet, reports the cause for the saved note', async () => {
  const { sent } = await run('boom', { jobFile: null });
  assert.equal(sent['summary-complete'].summaryFile, NOTE);
  const ok = await run(null, { jobFile: null });
  assert.equal(ok.sent['summary-complete'].summaryFile, null);
});

test('a finished summary reports no failure', async () => {
  const { sent, events } = await run(null);
  assert.deepEqual(sent['summary-complete'], { success: true, sessionName: 'Weekly', summaryFile: NOTE });
  assert.equal(sent['processing-complete'].notesGenerated, true);
  assert.equal(sent['processing-complete'].error_code, undefined);
  assert.deepEqual(events, []);
});
