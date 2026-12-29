'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const { isSafeToAutoInstall } = require('./update-idle-gate');
const updateErrorCopy = require('./update-error-copy');

// The all-clear baseline: opted in, an update is staged, nothing in flight, and
// idle well past the threshold. Each blocker test flips exactly one field so a
// failure names the single condition that failed to gate.
const ALL_CLEAR = {
  enabled: true,
  updateReady: true,
  isRecording: false,
  isProcessing: false,
  queueLength: 0,
  liveActive: false,
  streaming: false,
  otherJobsActive: false,
  idleSeconds: 700,
  idleThresholdSeconds: 600,
};

// The activity flags that must each be EXPLICITLY false to pass (fail closed).
// Reused by the blocker + garbled-value tests below.
const ACTIVITY_FLAGS = [
  'isRecording',
  'isProcessing',
  'liveActive',
  'streaming',
  'otherJobsActive',
];

test('all-clear -> true', () => {
  assert.strictEqual(isSafeToAutoInstall(ALL_CLEAR), true);
});

test('recording blocks', () => {
  assert.strictEqual(isSafeToAutoInstall({ ...ALL_CLEAR, isRecording: true }), false);
});

test('processing blocks', () => {
  assert.strictEqual(isSafeToAutoInstall({ ...ALL_CLEAR, isProcessing: true }), false);
});

test('non-empty queue blocks', () => {
  assert.strictEqual(isSafeToAutoInstall({ ...ALL_CLEAR, queueLength: 1 }), false);
});

test('live transcription active blocks', () => {
  assert.strictEqual(isSafeToAutoInstall({ ...ALL_CLEAR, liveActive: true }), false);
});

test('in-flight AI stream blocks', () => {
  assert.strictEqual(isSafeToAutoInstall({ ...ALL_CLEAR, streaming: true }), false);
});

test('reprocess/report/regen-title job active blocks', () => {
  assert.strictEqual(isSafeToAutoInstall({ ...ALL_CLEAR, otherJobsActive: true }), false);
});

test('idle below threshold blocks', () => {
  assert.strictEqual(isSafeToAutoInstall({ ...ALL_CLEAR, idleSeconds: 599 }), false);
});

test('idle exactly at threshold -> true (boundary is inclusive)', () => {
  assert.strictEqual(isSafeToAutoInstall({ ...ALL_CLEAR, idleSeconds: 600 }), true);
});

test('disabled by setting blocks', () => {
  assert.strictEqual(isSafeToAutoInstall({ ...ALL_CLEAR, enabled: false }), false);
});

test('no update staged (not ready) blocks', () => {
  assert.strictEqual(isSafeToAutoInstall({ ...ALL_CLEAR, updateReady: false }), false);
});

// FAIL CLOSED: a garbled / undefined / non-boolean activity flag (e.g. a failed
// state read) must NOT be treated as "inactive" — it blocks the install. Prove
// this for every activity flag against every non-false value, and that ONLY an
// explicit `false` (not merely a falsy value like 0) is accepted.
const NON_FALSE_VALUES = [undefined, null, true, 1, 0, '', 'false', {}, NaN];
for (const flag of ACTIVITY_FLAGS) {
  for (const bad of NON_FALSE_VALUES) {
    test(`${flag} = ${JSON.stringify(bad)} (non-false) blocks — fail closed`, () => {
      assert.strictEqual(isSafeToAutoInstall({ ...ALL_CLEAR, [flag]: bad }), false);
    });
  }
  test(`${flag} passes only when explicitly false`, () => {
    assert.strictEqual(isSafeToAutoInstall({ ...ALL_CLEAR, [flag]: false }), true);
  });
}

// The enabling flags likewise require an explicit `true` — a truthy-but-not-true
// value must not enable the install.
test('enabled / updateReady require explicit true (truthy non-true blocks)', () => {
  assert.strictEqual(isSafeToAutoInstall({ ...ALL_CLEAR, enabled: 1 }), false);
  assert.strictEqual(isSafeToAutoInstall({ ...ALL_CLEAR, updateReady: 'yes' }), false);
});

// Defensive: a missing/garbled state object must never green-light an install.
test('empty / missing args -> false', () => {
  assert.strictEqual(isSafeToAutoInstall(), false);
  assert.strictEqual(isSafeToAutoInstall({}), false);
});

test('non-numeric idle values -> false', () => {
  assert.strictEqual(
    isSafeToAutoInstall({ ...ALL_CLEAR, idleSeconds: undefined }),
    false,
  );
  assert.strictEqual(
    isSafeToAutoInstall({ ...ALL_CLEAR, idleThresholdSeconds: null }),
    false,
  );
});

// The parts of main.js that feed the gate and follow up on an install.
const mainFile = ts.createSourceFile('main.js', fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8'),
  ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
function runFromMain(matches, sandbox) {
  const find = (match) => {
    const search = (node) => (match(node) ? node : ts.forEachChild(node, search));
    return search(mainFile).getText(mainFile);
  };
  vm.runInNewContext(matches.map(find).join(';'), sandbox);
  return sandbox;
}
const functionNamed = (name) => (node) => ts.isFunctionDeclaration(node) && node.name?.text === name;

test('main.js reports a recording as in flight until it is handed over', () => {
  const gather = (state) => runFromMain(
    [functionNamed('gatherIdleInstallState')],
    {
      loadAutoInstallWhenIdleEnabled: () => true,
      installAsksForPassword: () => false,
      updateDownloadedReady: true,
      currentRecordingProcess: null,
      systemAudioRecordingActive: false,
      pendingCaptureStop: null,
      sysAudioHandoff: null,
      isProcessing: false,
      processingQueue: [],
      liveTranscribeProcess: null,
      activeQueryProcs: new Map(),
      contextQueries: new Map(),
      activeReprocessJobs: new Map(),
      meetingTransfer: null,
      transferJobs: new Set(),
      powerMonitor: { getSystemIdleTime: () => 700 },
      IDLE_AUTO_INSTALL_THRESHOLD_SECONDS: 600,
      ...state,
    },
  ).gatherIdleInstallState();
  assert.strictEqual(isSafeToAutoInstall(gather({})), true);
  for (const state of [
    { systemAudioRecordingActive: true },
    { pendingCaptureStop: { promise: Promise.resolve() } },
    { sysAudioHandoff: Promise.resolve() },
    { meetingTransfer: { isWriting: () => true } },
    { transferJobs: new Set([1]) },
    { systemAudioRecordingActive: undefined }, // unknown is not "no"
    { installAsksForPassword: () => true },
  ]) {
    assert.strictEqual(isSafeToAutoInstall(gather(state)), false, JSON.stringify(state));
  }
});

// setupAutoUpdater with both updaters replaced by plain emitters.
function updaterOn(platform, state = {}) {
  const sent = [];
  const main = {
    ...updateErrorCopy,
    process: { platform },
    IS_E2E: false,
    app: { isPackaged: true },
    isFlatpakInstall: () => false,
    installAsksForPassword: () => false,
    linuxPackageType: () => null,
    setUpLinuxUpdater() {},
    autoUpdateOSEligible: () => true,
    autoUpdater: new EventEmitter(),
    nativeUpdater: new EventEmitter(),
    mainWindow: { webContents: { send: (...args) => sent.push(args) } },
    isQuitting: false,
    installingUpdate: false,
    updateHoldsQueue: false,
    backendJobs: { quitting: false },
    queueRuns: 0,
    processNextInQueue() { main.queueRuns += 1; },
    updateDownloadedReady: false,
    updateAtSquirrel: null,
    updaterCheckRunning: false,
    pendingUpdateVersion: null,
    pendingDownloadPercent: null,
    pendingUpdateError: null,
    pendingUpdateErrorSticky: false,
    startIdleAutoInstallChecker() {},
    maybeAutoInstallWhenIdle: async () => {},
    sendDebugLog() {},
    setTimeout() {},
    setInterval() {},
    ...state,
  };
  runFromMain([
    functionNamed('setupAutoUpdater'),
    functionNamed('runUpdaterCheck'),
    (node) => ts.isExpressionStatement(node) && node.getText(mainFile).startsWith("nativeUpdater.on('before-quit-for-update'"),
  ], main);
  main.setupAutoUpdater();
  return { main, offered: () => sent.filter(([channel]) => channel === 'update-downloaded'), sent };
}

test('an update is offered once it can be installed, on macOS when Squirrel has it', () => {
  for (const platform of ['darwin', 'win32', 'linux']) {
    const { main, offered } = updaterOn(platform);
    main.autoUpdater.emit('update-available', { version: '9.9.9' });
    main.autoUpdater.emit('update-downloaded', { version: '9.9.9' });
    if (platform === 'darwin') {
      assert.deepStrictEqual(offered(), []);
      assert.strictEqual(main.updateDownloadedReady, false, 'nor installed while idle');
      assert.strictEqual(main.pendingUpdateVersion, null);
      main.nativeUpdater.emit('update-downloaded', {}, '', 'Steno');
    }
    assert.strictEqual(offered().length, 1, platform);
    assert.strictEqual(offered()[0][1].version, '9.9.9');
    assert.strictEqual(main.updateDownloadedReady, true);
    assert.strictEqual(main.pendingDownloadPercent, null);
  }
});

test('an update that asks for a password is offered, but not installed on the way out', () => {
  for (const asks of [true, false]) {
    const { main, offered } = updaterOn('linux', { installAsksForPassword: () => asks });
    main.autoUpdater.emit('update-downloaded', { version: '9.9.9' });
    assert.strictEqual(offered().length, 1);
    assert.strictEqual(main.autoUpdater.autoInstallOnAppQuit, !asks);
  }
});

test('an update that Squirrel rejects is not offered, and is reported once as a failed download', () => {
  const { main, offered, sent } = updaterOn('darwin');
  main.autoUpdater.emit('update-available', { version: '9.9.9' });
  main.autoUpdater.emit('update-downloaded', { version: '9.9.9' });
  const err = new Error('The network connection was lost.');
  main.autoUpdater.emit('error', err);
  main.autoUpdater.emit('error', err);
  assert.deepStrictEqual(offered(), []);
  const errors = sent.filter(([channel]) => channel === 'update-error').map(([, { message }]) => message);
  assert.deepStrictEqual(errors, [
    updateErrorCopy.describeUpdateError(err.message, { phase: updateErrorCopy.PHASE_DOWNLOAD }).message,
  ]);
  // The next check may fail the same way and is reported again.
  main.autoUpdater.emit('error', new Error(err.message));
  assert.strictEqual(sent.filter(([channel]) => channel === 'update-error').length, 2);
});

test('an update that is ready, or with Squirrel on macOS, is not fetched again', async () => {
  for (const platform of ['darwin', 'win32', 'linux']) {
    let checks = 0;
    const { main } = updaterOn(platform);
    main.autoUpdater.checkForUpdates = async () => { checks += 1; return null; };
    const checksAfter = async (emitter, ...event) => {
      emitter.emit(...event);
      checks = 0;
      await main.runUpdaterCheck();
      return checks;
    };
    const info = { version: '9.9.9' };
    assert.strictEqual(await checksAfter(main.autoUpdater, 'update-downloaded', info), 0, platform);
    if (platform === 'darwin') {
      assert.strictEqual(await checksAfter(main.autoUpdater, 'error', new Error('lost')), 1);
      assert.strictEqual(await checksAfter(main.autoUpdater, 'update-downloaded', info), 0);
      assert.strictEqual(await checksAfter(main.nativeUpdater, 'update-downloaded'), 0);
    }
    main.installingUpdate = true;
    assert.strictEqual(await checksAfter(main.autoUpdater, 'error', new Error('EACCES')), 1);
  }
});

test('a second check waits for the first one and its download', async () => {
  for (const platform of ['darwin', 'win32', 'linux']) {
    const { main, offered } = updaterOn(platform);
    const { promise: downloadPromise, resolve: downloaded } = Promise.withResolvers();
    let checks = 0;
    main.autoUpdater.checkForUpdates = async () => { checks += 1; return { downloadPromise }; };
    const first = main.runUpdaterCheck();
    await main.runUpdaterCheck();
    assert.strictEqual(checks, 1, platform);
    main.autoUpdater.emit('update-downloaded', { version: '9.9.9' });
    downloaded();
    await first;
    await main.runUpdaterCheck();
    assert.strictEqual(checks, 1);

    // Squirrel is done after all with an update that was reported as failed.
    if (platform !== 'darwin') continue;
    main.autoUpdater.emit('error', new Error('lost'));
    main.nativeUpdater.emit('update-downloaded');
    assert.deepStrictEqual(offered(), []);
    await main.runUpdaterCheck();
    assert.strictEqual(checks, 2);
  }
});

test('the app counts as quitting once the updater closes it, and no longer when that fails', () => {
  const { main, sent } = updaterOn('darwin', {
    installingUpdate: true, updateDownloadedReady: true, pendingUpdateVersion: '9.9.9',
  });
  assert.strictEqual(main.isQuitting, false);
  main.nativeUpdater.emit('before-quit-for-update');
  assert.strictEqual(main.isQuitting, true);
  main.autoUpdater.emit('error', new Error('EACCES: permission denied'));
  assert.strictEqual(main.isQuitting, false);
  assert.strictEqual(main.installingUpdate, false);
  assert.strictEqual(main.updateDownloadedReady, false, 'the next check fetches it again');
  assert.strictEqual(main.pendingUpdateVersion, null, 'and offers the restart again');
  assert.strictEqual(sent.at(-1)[1].installFailed, true);

  // A failed check while the app is quitting for another reason.
  main.isQuitting = true;
  main.pendingUpdateVersion = '9.9.9';
  main.autoUpdater.emit('error', new Error('net::ERR_INTERNET_DISCONNECTED'));
  assert.strictEqual(main.isQuitting, true);
  assert.strictEqual(main.pendingUpdateVersion, '9.9.9');
  assert.strictEqual(sent.at(-1)[1].installFailed, false);
});

test('an install whose password prompt was cancelled can be tried again right away, while its package is there', () => {
  for (const there of [true, false]) {
    const { main, sent } = updaterOn('linux', {
      installAsksForPassword: () => true, installingUpdate: true, updateDownloadedReady: true, pendingUpdateVersion: '9.9.9',
      fs: { existsSync: (file) => there && file === '/cache/steno.rpm' },
    });
    main.autoUpdater.downloadedUpdateHelper = { file: '/cache/steno.rpm' };
    main.autoUpdater.emit('error', new Error('Command pkexec exited with code 126'));
    assert.strictEqual(main.installingUpdate, false);
    assert.strictEqual(main.updateDownloadedReady, there);
    assert.strictEqual(main.pendingUpdateVersion, there ? '9.9.9' : null);
    assert.strictEqual(sent.at(-1)[1].installFailed, true);
    assert.strictEqual(sent.at(-1)[1].canRetry, there);
  }
});

test('a failed restart into an update gives the queue back that the restart held', () => {
  const { main } = updaterOn('win32', {
    installingUpdate: true, updateHoldsQueue: true, backendJobs: { quitting: true },
  });
  main.autoUpdater.emit('error', new Error('EPERM: operation not permitted'));
  assert.strictEqual(main.backendJobs.quitting, false);
  assert.strictEqual(main.updateHoldsQueue, false);
  assert.strictEqual(main.queueRuns, 1, 'work queued meanwhile runs now');
});

test('an idle install is put off while a window is being constructed', async () => {
  for (const busy of [true, false]) {
    const installs = [];
    let rearmed = 0;
    const main = {
      autoInstallFired: false,
      idleAutoInstallInterval: null,
      windowBuilds: { busy },
      isSafeToAutoInstall: () => true,
      gatherIdleInstallState: () => ({}),
      startIdleAutoInstallChecker() { rearmed += 1; },
      installUpdateNow: (...args) => installs.push(args),
      trackEvent() {},
      powerMonitor: { getSystemIdleTime: () => 0 },
      pendingUpdateVersion: null,
      installingUpdate: false,
      sendDebugLog() {},
      setTimeout: (fn) => fn(),
      Promise,
    };
    runFromMain([functionNamed('maybeAutoInstallWhenIdle')], main);
    await main.maybeAutoInstallWhenIdle();
    assert.deepStrictEqual(installs, busy ? [] : [[true, true]]);
    assert.strictEqual(rearmed, busy ? 1 : 0);
    assert.strictEqual(main.autoInstallFired, !busy);
  }
});
