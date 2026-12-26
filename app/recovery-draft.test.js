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
const { createStorageGate } = require('./storage-gate');
const { createWaitingStarts } = require('./waiting-starts');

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
const isStartedDraft = file.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === 'isStartedDraft');

function load({ fsImpl = fs } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'recovery-draft-'));
  let handler;
  const sandbox = {
    fs: fsImpl, safeSessionStem, userNotesFilePath,
    getOutputDir: () => dir,
    ipcMain: { handle: (_name, fn) => { handler = fn; } },
    recordingRequestVersion: 0,
    recordingStartCount: 0,
    autoStarts: { recordingStarted() {}, startFailed() {} },
    pendingCaptureStop: null,
    storageGate: createStorageGate(),
    waitingStarts: createWaitingStarts(),
    pendingRecordingStarts: 0,
    autoStartedSession: null,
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
    `${shared.map((s) => s.getText(file)).join('\n')}\n${isStartedDraft.getText(file)}\n${startHandler.getText(file)};\n`
    + `draft = ${draftOption.initializer.getText(file)};`,
    sandbox,
  );
  return { dir, sandbox, start: (name) => handler({}, name) };
}

test('a recording started this launch keeps only its own notes draft from the recovery', async () => {
  const { dir, sandbox, start } = load();
  try {
    await start('Weekly Sync');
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

test('on a disk that keeps case, a draft whose name differs only in case is still rescued', async () => {
  // Stand-in for such a disk, whatever the test machine's disk does: a path
  // exists only under its exact name.
  const exact = (p) => fs.readdirSync(path.dirname(p)).includes(path.basename(p));
  const missing = (p) => Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
  const cs = { ...fs,
    existsSync: (p) => exact(p),
    statSync: (p, o) => { if (!exact(p)) throw missing(p); return fs.statSync(p, o); },
    readFileSync: (p, o) => { if (!exact(p)) throw missing(p); return fs.readFileSync(p, o); } };
  const { dir, sandbox, start } = load({ fsImpl: cs });
  try {
    await start('weekly sync');
    fs.writeFileSync(userNotesFilePath(dir, 'Weekly Sync'), 'from the crashed one');
    assert.equal(sandbox.draft.read('Weekly Sync'), 'from the crashed one');
    assert.equal(sandbox.draft.read('weekly sync'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('on a disk that ignores case, the same draft under another case stays off limits', async () => {
  // Stand-in for such a disk: every path is looked up lowercased.
  const fold = (p) => path.join(path.dirname(p), path.basename(p).toLowerCase());
  const ci = { ...fs,
    existsSync: (p) => fs.existsSync(fold(p)),
    statSync: (p) => fs.statSync(fold(p)),
    readFileSync: (p, o) => fs.readFileSync(fold(p), o),
    writeFileSync: (p, d, o) => fs.writeFileSync(fold(p), d, o) };
  const { dir, sandbox, start } = load({ fsImpl: ci });
  try {
    await start('weekly sync');
    ci.writeFileSync(userNotesFilePath(dir, 'Weekly Sync'), 'from this one');
    assert.equal(sandbox.draft.read('Weekly Sync'), null);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
