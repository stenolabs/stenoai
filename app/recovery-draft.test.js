'use strict';
// Which notes drafts the launch recovery may read once a recording of this
// launch started (main.js). Its own draft is off limits; the draft another,
// crashed recording left behind is not.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { safeSessionStem, userNotesFilePath } = require('./notes-file');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);

function find(node, match) {
  if (match(node)) return node;
  return ts.forEachChild(node, (child) => find(child, match));
}

const startHandler = find(file, (node) => ts.isCallExpression(node) &&
  node.expression.getText(file) === 'ipcMain.handle' && node.arguments[0].text === 'start-recording-ui');
const recovery = find(file, (node) => ts.isCallExpression(node) &&
  node.expression.getText(file) === 'pendingRecordings.surfaceUnprocessed');
const draftOption = find(recovery, (node) =>
  ts.isPropertyAssignment(node) && node.name.getText(file) === 'draft');
// The top-level state the start handler and the recovery share.
const shared = file.statements.filter((s) => ts.isVariableStatement(s) &&
  s.declarationList.declarations.some((d) => d.name.getText(file) === 'startedDraftStems'));

test('a recording started this launch keeps only its own notes draft from the recovery', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recovery-draft-'));
  let handler;
  const sandbox = {
    fs, safeSessionStem, userNotesFilePath,
    getOutputDir: () => dir,
    ipcMain: { handle: (_name, fn) => { handler = fn; } },
    recordingRequestVersion: 0,
    recordingStartCount: 0,
    autoStarts: { recordingStarted() {}, startFailed() {} },
    pendingCaptureStop: null,
    currentRecordingProcess: null,
    systemAudioRecordingActive: false,
    // The handler's later steps are not stubbed: it fails there, after the
    // start was counted.
    loadTranscriptionEngine: () => 'whisper',
    sendDebugLog() {},
    trackEvent() {},
    resetRecordingRuntimeState() {},
    updateTrayIcon() {},
    classifyErrorReason: () => 'x',
    console: { log() {}, error() {}, warn() {} },
  };
  vm.runInNewContext(
    `${shared.map((s) => s.getText(file)).join('\n')}\n${startHandler.getText(file)};\n`
    + `draft = ${draftOption.initializer.getText(file)};`,
    sandbox,
  );
  try {
    await handler({}, 'Weekly Sync');
    assert.equal(sandbox.recordingStartCount, 1, 'the start was counted');
    fs.writeFileSync(userNotesFilePath(dir, 'Crashed call'), 'from the crashed one');
    fs.writeFileSync(userNotesFilePath(dir, 'Weekly Sync'), 'from this one');
    assert.equal(sandbox.draft.read('Crashed call'), 'from the crashed one');
    assert.equal(sandbox.draft.read('Weekly Sync'), null);
    // The same draft file: another spelling of the stem, or of its case.
    assert.equal(sandbox.draft.read('weekly_sync'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
