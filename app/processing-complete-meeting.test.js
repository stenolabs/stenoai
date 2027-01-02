'use strict';
// The renderer backs up the meetingData of a processing-complete event to the
// organisation, so it must be the note this job saved. When list-meetings
// leaves that note out (a file it could not read just now), another note of
// the same name must not take its place. Runs main.js's own lookup.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

// The .then callback that reads list-meetings for a finished recording: the
// only one that sends a recordingId.
let lookup;
(function visit(node) {
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
    && node.expression.name.text === 'then'
    && node.expression.expression.getText(file).startsWith("runPythonScript('simple_recorder.py', ['list-meetings']")
    && node.arguments[0]?.getText(file).includes('recordingId: recordingIdAtClose')) {
    lookup = node.arguments[0];
  }
  ts.forEachChild(node, visit);
})(file);
assert.ok(lookup, 'the lookup of a finished recording must exist');

const sameNote = file.statements.find(
  (node) => ts.isFunctionDeclaration(node) && node.name.text === 'isSameNoteFile');
const isSameNoteFile = vm.runInNewContext(`(${sameNote.getText(file)})`, { fs, path });

function complete(meetings, savedSummaryFile, summaryDiscarded = false) {
  const sent = [];
  const callback = vm.runInNewContext(`(${lookup.getText(file)})`, {
    isSameNoteFile,
    savedSummaryFile,
    sessionNameAtClose: 'Weekly',
    recordingIdAtClose: '1',
    transcriptionFailedMsg: null,
    summarizationCompleted: true,
    sendSummaryFailure() {},
    summaryErrorCode: undefined,
    summaryDiscarded,
    mainWindow: { isDestroyed: () => false, webContents: { send: (channel, data) => sent.push({ channel, data }) } },
  });
  callback(JSON.stringify(meetings));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].channel, 'processing-complete');
  return sent[0].data;
}

const note = (summary_file) => ({ session_info: { name: 'Weekly', summary_file } });

test('the saved note is found among others of its name', () => {
  const data = complete([note('/out/old_summary.md'), note('/out/new_summary.md')], '/out/new_summary.md');
  assert.equal(data.meetingData.session_info.summary_file, '/out/new_summary.md');
});

test('without the saved note, no other note of the same name is sent', () => {
  const data = complete([note('/out/old_summary.md')], '/out/new_summary.md');
  assert.ok(!data.meetingData);
  assert.equal(data.summaryFile, '/out/new_summary.md');
});

test('a run that named no file sends no note', () => {
  assert.ok(!complete([note('/out/old_summary.md'), { session_info: { name: 'Weekly' } }], null).meetingData);
});

test('the saved note is found under its resolved path', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'processing-complete-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const folder of ['chosen', 'other']) {
    fs.mkdirSync(path.join(dir, folder));
    fs.writeFileSync(path.join(dir, folder, 'new_summary.md'), '');
  }
  fs.symlinkSync(path.join(dir, 'chosen'), path.join(dir, 'link'), 'junction');
  const listed = path.join(dir, 'link', 'new_summary.md');
  // As validateMeetingFilePath resolves the note to continue.
  const saved = await fs.promises.realpath(listed);
  const other = path.join(dir, 'other', 'new_summary.md');
  const data = complete([note(123), note(other), note(listed)], saved);
  assert.equal(data.meetingData?.session_info.summary_file, listed);
  assert.ok(!complete([note(other)], saved).meetingData, 'a file of the same name elsewhere is another note');
});

test('a summary that failed or was cut off is reported, also without an error code', () => {
  assert.equal(complete([note('/n/a.md')], '/n/a.md', true).summaryFailed, true);
  assert.equal(complete([note('/n/a.md')], '/n/a.md').summaryFailed, false);
});
