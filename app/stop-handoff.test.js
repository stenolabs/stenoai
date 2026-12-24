'use strict';
// The notes snapshots Stop writes to the temp dir, run from main.js's own
// functions.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const pendingRecordings = require('./pending-recordings');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const file = ts.createSourceFile('main.js', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
const functionText = (name) => {
  const node = file.statements.find((s) => ts.isFunctionDeclaration(s) && s.name?.text === name);
  assert.ok(node, `${name} must exist`);
  return node.getText(file);
};

// Runs the Stop handoff of a recording with typed notes. `writeTemp` stands in
// for writes into the temp dir.
async function handOff({ writeTemp, renameSync } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stop-handoff-'));
  const tmp = path.join(dir, 'tmp');
  fs.mkdirSync(tmp);
  const audio = path.join(dir, 'sysaudio-1700000000000-Weekly.webm');
  fs.writeFileSync(audio, 'x');
  const draft = path.join(dir, 'Weekly_notes.txt');
  fs.writeFileSync(draft, 'typed during the meeting');
  const writes = [];
  const queue = [];
  const sandbox = {
    path, process: { env: {} }, pendingRecordings,
    os: { tmpdir: () => tmp },
    fs: {
      ...fs,
      renameSync: renameSync || fs.renameSync,
      writeFileSync: (target, data, options) => {
        if (path.dirname(target) !== tmp) return fs.writeFileSync(target, data, options);
        writes.push({ target, options });
        return (writeTemp || fs.writeFileSync)(target, data, options);
      },
    },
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
    sendDebugLog() {},
    trackEvent() {},
    classifyErrorReason: () => 'x',
    lastClosedSysAudio: null,
    instantNoteNotes: new Map(),
    console: { log() {}, error() {}, warn() {} },
  };
  vm.runInNewContext(
    `${functionText('writePrivateTemp')}\n${functionText('addToProcessingQueue')}\n${functionText('queueSystemAudioRecording')}`,
    sandbox,
  );
  const result = await sandbox.queueSystemAudioRecording(audio, 'Weekly');
  assert.equal(result.success, true, result.error);
  return { audio, draft, tmp, writes, job: queue[0], cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

const assertPrivate = ({ target, options }) => {
  assert.equal(options?.mode, 0o600);
  assert.equal(options?.flag, 'wx');
  if (process.platform !== 'win32') assert.equal(fs.statSync(target).mode & 0o777, 0o600);
};

test('the notes snapshot of a stopped recording is private and never overwrites a file', async () => {
  const t = await handOff();
  try {
    assert.equal(t.writes.length, 1);
    assertPrivate(t.writes[0]);
    assert.equal(t.job.notesFile, t.writes[0].target);
  } finally { t.cleanup(); }
});

test('a notes snapshot cut off half way leaves the job and the marker the whole notes', async () => {
  const t = await handOff({
    writeTemp: (target, data, options) => {
      fs.writeFileSync(target, data.slice(0, 5), options);
      throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
    },
  });
  try {
    assert.equal(pendingRecordings.pendingNotes(t.audio), 'typed during the meeting');
    assert.equal(fs.readFileSync(t.job.notesFile, 'utf-8'), 'typed during the meeting');
    // Not the shared draft: the next recording of this name starts a new one.
    assert.notEqual(t.job.notesFile, t.draft);
    assert.equal(fs.existsSync(t.draft), false);
    // The cut-off copy is gone from the temp dir.
    assert.deepEqual(fs.readdirSync(t.tmp), []);
  } finally { t.cleanup(); }
});

test('when the draft can be neither copied nor moved aside, the job keeps the draft itself', async () => {
  const t = await handOff({
    writeTemp: () => { throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); },
    renameSync: () => { throw Object.assign(new Error('read-only'), { code: 'EROFS' }); },
  });
  try {
    assert.equal(t.job.notesFile, t.draft);
    assert.equal(fs.readFileSync(t.draft, 'utf-8'), 'typed during the meeting');
  } finally { t.cleanup(); }
});

function snapshotSandbox(tmp, writeFileSync) {
  return {
    path,
    os: { tmpdir: () => tmp },
    fs: { ...fs, writeFileSync },
    liveTranscriptState: { sessionName: 'Weekly', segments: [] },
    waitForLiveTranscribeDrain: async () => {},
    finalLiveSegments: (segments) => segments,
    formatLiveTranscript: () => ({ plainText: 'what was said' }),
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
