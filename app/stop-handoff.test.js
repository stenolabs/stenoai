'use strict';
// The notes snapshots Stop writes to the temp dir, run from main.js's own
// functions.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const liveFormat = require('./live-transcript-format');
const ts = require('typescript');
const pendingRecordings = require('./pending-recordings');
const { takeDraft } = require('./notes-file');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const functionText = (name) => {
  const node = file.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === name);
  assert.ok(node, `${name} must exist`);
  return node.getText(file);
};

// Runs the Stop handoff of a recording with typed notes, with notes-file.js's
// own takeDraft (main.js swallows a missing one in a catch, so the checks below
// would notice only through what the job got).
async function handOff() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stop-handoff-'));
  const tmp = path.join(dir, 'tmp');
  fs.mkdirSync(tmp);
  const audio = path.join(dir, 'sysaudio-1700000000000-Weekly.webm');
  fs.writeFileSync(audio, 'x');
  const draft = path.join(dir, 'Weekly_notes.txt');
  fs.writeFileSync(draft, 'typed during the meeting');
  const queue = [];
  const sandbox = {
    path, fs, process: { env: {} }, pendingRecordings,
    os: { tmpdir: () => tmp },
    takeDraft,
    ALLOW_E2E_PATH_SEAMS: false,
    getAllowedBaseDirs: () => [dir],
    validateSafeFilePath: () => true,
    getOutputDir: () => dir,
    userNotesFilePath: () => draft,
    currentRecordingAppendTarget: null,
    snapshotLiveTranscriptForFallback: async () => null,
    loadTranscriptionEngine: () => 'whisper',
    summaryFileForAudio: () => null,
    activeSysAudioSummaryFile: null,
    processingQueue: queue,
    processNextInQueue() {},
    updateOrgBackupDue() {},
    sendDebugLog() {},
    trackEvent() {},
    classifyErrorReason: () => 'x',
    lastClosedSysAudio: null,
    instantNoteNotes: new Map(),
    console: { log() {}, error() {}, warn() {} },
  };
  vm.runInNewContext(
    `${functionText('addToProcessingQueue')}\n${functionText('queueSystemAudioRecording')}`,
    sandbox,
  );
  const result = await sandbox.queueSystemAudioRecording(audio, 'Weekly');
  assert.equal(result.success, true, result.error);
  return { audio, draft, tmp, job: queue[0], cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('a stopped recording hands its typed notes to the job in a private copy', async () => {
  const t = await handOff();
  try {
    assert.equal(path.dirname(t.job.notesFile), t.tmp);
    assert.equal(fs.readFileSync(t.job.notesFile, 'utf-8'), 'typed during the meeting');
    if (process.platform !== 'win32') assert.equal(fs.statSync(t.job.notesFile).mode & 0o777, 0o600);
    // The next recording of this name starts a new draft.
    assert.equal(fs.existsSync(t.draft), false);
    assert.equal(pendingRecordings.pendingNotes(t.audio), 'typed during the meeting');
  } finally { t.cleanup(); }
});

const assertPrivate = ({ target, options }) => {
  assert.equal(options?.mode, 0o600);
  assert.equal(options?.flag, 'wx');
  if (process.platform !== 'win32') assert.equal(fs.statSync(target).mode & 0o777, 0o600);
};

function snapshotSandbox(tmp, writeFileSync) {
  return {
    path,
    os: { tmpdir: () => tmp },
    fs: { ...fs, writeFileSync },
    liveTranscriptState: { sessionName: 'Weekly', segments: [] },
    waitForLiveTranscribeDrain: async () => {},
    finalLiveSegments: (segments) => segments,
    formatLiveTranscript: () => ({ plainText: 'what was said' }),
    hasLiveSpeech: () => true,
    buildLiveSnapshot: () => 'what was said',
    LIVE_TRANSCRIPT_FALLBACK_MIN_CHARS: 1,
    loadTranscriptionEngine: () => 'parakeet',
    currentLiveTranscribeProcess: null,
    sendDebugLog() {},
  };
}

async function snapshot(sandbox) {
  vm.runInNewContext(`${functionText('writePrivateTemp')}\n${functionText('snapshotLiveTranscriptForFallback')}`, sandbox);
  return sandbox.snapshotLiveTranscriptForFallback('Weekly');
}

test('the live transcript snapshot is private and never overwrites a file', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'live-snapshot-'));
  const writes = [];
  const sandbox = snapshotSandbox(tmp, (target, data, options) => {
    writes.push({ target, options });
    fs.writeFileSync(target, data, options);
  });
  try {
    assert.equal(await snapshot(sandbox), writes[0]?.target);
    assertPrivate(writes[0]);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('too little live text is passed on without the text, silence not at all', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'live-snapshot-'));
  // The real helpers, so that the call between them and main.js is covered.
  const sandbox = { ...snapshotSandbox(tmp, fs.writeFileSync), ...liveFormat, LIVE_TRANSCRIPT_FALLBACK_MIN_CHARS: 100 };
  const handedOver = async (...segments) => {
    sandbox.liveTranscriptState.segments = segments;
    const file = await snapshot(sandbox);
    return file && JSON.parse(fs.readFileSync(file, 'utf8'));
  };
  const heardOnly = { format: liveFormat.LIVE_SNAPSHOT_FORMAT, segments: [], heard: true };
  try {
    assert.equal(await handedOver(), null);
    assert.equal(await handedOver({ isFinal: false, text: 'preview' }), null);
    assert.deepEqual(await handedOver({ isFinal: true, text: 'what was said' }), heardOnly);
    assert.deepEqual(await handedOver({ isFinal: true, text: '', unclear: true }), heardOnly);
    const long = await handedOver({ isFinal: true, text: 'word '.repeat(30) });
    assert.equal(long.segments.length, 1);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('a live transcript snapshot cut off half way leaves no file and no fallback', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'live-snapshot-'));
  let tried = 0;
  const sandbox = snapshotSandbox(tmp, (target, data, options) => {
    tried += 1;
    fs.writeFileSync(target, String(data).slice(0, 4), options);
    throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
  });
  try {
    assert.equal(await snapshot(sandbox), null);
    assert.equal(tried, 1, 'the snapshot was attempted');
    assert.deepEqual(fs.readdirSync(tmp), []);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
