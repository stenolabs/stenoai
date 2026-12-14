'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const source = fs.readFileSync(require('node:path').join(__dirname, 'main.js'), 'utf8');
function section(start, end) { return source.slice(source.indexOf(start), source.indexOf(end, source.indexOf(start))); }
function harness() {
  const context = {
    process: { platform: 'win32' }, autoStartedSession: { windowsMeeting: true, meetingToken: 'call-a', app_id: 'a', recordingId: '1' },
    recordingRuntimeState: { startedAtMs: 1 }, recordingRequestVersion: 0, pendingRecordingStarts: 0,
    pendingCaptureStop: null, currentRecordingProcess: null, systemAudioRecordingActive: false,
    currentRecordingAppendTarget: null, micActiveApps: new Set(['a']), loadAutoDetectMeetingsEnabled: () => true,
    autoStarts: { startFailed() {} }, clearTimeout() {}, setTimeout() { throw new Error('An unrelated recording must not be paused'); },
  };
  vm.createContext(context);
  vm.runInContext(section('function windowsMeetingStillActive(', '\n\n\nfunction humanizeAppName') +
    section('function clearAutoStartedSession()', '// Opt-in dev tool:') +
    section('async function handleMicEvent(', '// E2E: a spec plays') +
    section('function handleMicStop(', 'function showMeetingDetectedNotification('), context);
  // Execute the real start handler through its last awaited validation and
  // ownership gate, stopping before recording side effects.
  const prefix = section("ipcMain.handle('start-recording-ui'", '    const actualSessionName = sessionName');
  context.ipcMain = { handle(_name, callback) { context.start = callback; } };
  vm.runInContext(prefix + "return { success: true }; } catch (e) { throw e; } });", context);
  return context;
}
test('a Windows queued request expires while waiting for previous capture to close', async () => {
  const h = harness(); let finish;
  h.pendingCaptureStop = { promise: new Promise(resolve => { finish = resolve; }) };
  const started = h.start(null, 'Note', 'notification_click', undefined, 'call-a');
  h.micActiveApps.clear(); h.clearWindowsMeetingRecording(); h.pendingCaptureStop = null; finish();
  assert.equal((await started).cancelled, true);
});
test('a stale token cannot record a later occurrence of the same process', async () => {
  const h = harness(); h.autoStartedSession.meetingToken = 'call-b';
  assert.equal((await h.start(null, 'Note', 'auto_record', undefined, 'call-a')).cancelled, true);
});
test('manual start clears the old Windows association; its end cannot pause the new recording', async () => {
  const h = harness();
  assert.equal((await h.start(null, 'Manual note', 'manual')).success, true);
  assert.equal(h.autoStartedSession, null);
  h.systemAudioRecordingActive = true; h.recordingRuntimeState.startedAtMs = 2;
  h.handleMicStop({ app_id: 'a', pid: 42 });
});
test('an old call end cannot cancel a newer pending Windows request', () => {
  const h = harness(); h.autoStartedSession = { windowsMeeting: true, meetingToken: 'call-b', app_id: 'b' };
  h.handleMicStop({ app_id: 'a', pid: 42 });
  assert.equal(h.autoStartedSession.meetingToken, 'call-b');
});
test('a call end cannot stop a recording with a different runtime identity', () => {
  const h = harness(); h.systemAudioRecordingActive = true; h.recordingRuntimeState.startedAtMs = 2;
  h.handleMicStop({ app_id: 'a', pid: 42 });
  assert.equal(h.autoStartedSession, null);
});
test('macOS and ordinary recording requests preserve the existing start path', async () => {
  const h = harness(); h.process.platform = 'darwin';
  assert.equal((await h.start(null, 'Note', 'auto_record')).success, true);
  assert.equal(h.autoStartedSession.meetingToken, 'call-a');
});

test('the same Windows process resumes during the grace window with a new occurrence ID', async () => {
  const h = harness(), sent = [], cancelled = [];
  h.STENO_BUNDLE_ID = 'steno'; h.callerId = null; h.sendDebugLog = () => {};
  h.lastNotifiedAt = new Map(); h.clearTimeout = timer => cancelled.push(timer);
  h.mainWindow = { isDestroyed: () => false, webContents: { send: channel => sent.push(channel) } };
  h.autoStartedSession = { windowsMeeting: true, app_id: 'old', meetingKey: 'teams:42', recordingId: '1',
    paused: true, pauseTimer: 'pause', autoStopTimer: 'stop' };
  await h.handleMicEvent(JSON.stringify({ event: 'start', windowsMeeting: true, app_id: 'new', meetingKey: 'teams:42', pid: 42 }), true);
  assert.equal(h.autoStartedSession.app_id, 'new');
  assert.equal(h.autoStartedSession.paused, false);
  assert.deepEqual(cancelled, ['pause', 'stop']);
  assert.deepEqual(sent, ['auto-resume-requested']);
});
