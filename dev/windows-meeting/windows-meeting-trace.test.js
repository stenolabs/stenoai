'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { MeetingTrace, replayTrace, LIMITS } = require('./windows-meeting-trace');
const { snapshot, duplex } = require('./windows-meeting-simulator');

function fixture(process) {
  const trace = new MeetingTrace({ startedAt: '2026-01-01T00:00:00.000Z' });
  const sessions = duplex(process, 987654);
  const send = (at, rows, extras = {}) => trace.accept({ ...snapshot(rows), ...extras }, at);
  send(0, [], { processes: [{ pid: 987654, process }] });
  send(2000, sessions); send(6000, sessions);
  for (let at = 8000; at <= 80000; at += 2000) send(at, sessions.filter(s => s.direction === 'render'));
  trace.unavailable('helper-exited', 82000); send(84000, sessions);
  for (let at = 86000; at <= 148000; at += 2000) send(at, []);
  return trace.export();
}
for (const process of ['hdxrtcengine.exe', 'hdxrtcmediaengine.exe', 'msteamsvdi.exe']) {
  test(`${process}: exported lifecycle replays decisions and preserves mute/outage/end timing`, () => {
    const trace = fixture(process), replay = replayTrace(trace);
    assert.equal(replay.matchesRecordedDecisions, true); assert.equal(replay.recordingPossible, false);
    assert.deepEqual(replay.decisions.map(d => d.event), ['start', 'stop']);
    assert.equal(replay.decisions[0].atMs, 6000); assert.equal(replay.decisions[1].atMs, 146000);
    assert.ok(trace.frames[0].candidates.some(c => c.reason === 'idle-process-no-audio'));
    assert.equal(trace.frames[0].indicators.optimizationMode, 'not-determined');
  });
}
test('trace IDs preserve correlations but remove raw IDs, private names and injected fields', () => {
  const trace = new MeetingTrace({ startedAt: '2026-01-01T00:00:00Z' });
  trace.accept({ ...snapshot([...duplex('ms-teams.exe', 987654), ...duplex('CorporatePrivateTool.exe', 555555)]),
    credentials: 'NEVER_EXPORT', processes: [{ pid: 987654, process: 'ms-teams.exe', commandLine: 'NEVER_EXPORT' }] }, 0);
  const text = JSON.stringify(trace.export());
  for (const privateValue of ['987654', '555555', 'CorporatePrivateTool', 'NEVER_EXPORT', 'commandLine']) assert.ok(!text.includes(privateValue));
  assert.equal(trace.export().frames[0].snapshot.sessions[0].pid, trace.export().frames[0].snapshot.processes[0].pid);
  assert.equal(replayTrace(trace.export()).matchesRecordedDecisions, true);
});
test('ordinary browser playback, unknown microphone and idle Citrix produce rejected candidates, no meeting', () => {
  const trace = new MeetingTrace();
  for (const at of [0, 4000, 8000]) trace.accept({ ...snapshot([
    ...duplex('msedge.exe').filter(s => s.direction === 'render'), ...duplex('unknown', 42).filter(s => s.direction === 'capture')]),
    processes: [{ pid: 12, process: 'wfica32.exe' }, { pid: 13, process: 'receiver.exe' }] }, at);
  assert.deepEqual(replayTrace(trace.export()).decisions, []);
  const reasons = trace.export().frames[0].candidates.map(c => c.reason);
  assert.ok(reasons.includes('render-without-capture')); assert.ok(reasons.includes('not-a-meeting-application'));
  assert.ok(reasons.includes('unattributed-audio-not-classified'));
  assert.ok(reasons.includes('idle-process-no-audio')); assert.equal(trace.export().frames[0].indicators.workspaceProcessPresent, true);
});
test('invalid, oversized, truncated, out-of-order or forged traces cannot be replayed as successful', () => {
  for (const mutate of [t => { t.schemaVersion = 2; }, t => { t.truncated = true; },
    t => { t.frames[1].atMs = -1; }, t => { t.frames[1].timestamp = 'bad'; },
    t => { t.frames[1].snapshot.sessions[0].direction = 'private'; },
    t => { t.frames = Array(LIMITS.frames + 1).fill(t.frames[0]); }]) {
    const trace = fixture('msteamsvdi.exe'); mutate(trace); assert.throws(() => replayTrace(trace));
  }
  const forged = fixture('hdxrtcengine.exe'); forged.decisions = [];
  assert.equal(replayTrace(forged).matchesRecordedDecisions, false);
});
test('capture bounds both snapshots and pseudonymous identity retention', () => {
  const small = new MeetingTrace({ limits: { frames: 2 } });
  small.accept(snapshot(), 0); small.accept(snapshot(), 2000); small.accept(snapshot(), 4000);
  assert.equal(small.export().frames.length, 2); assert.equal(small.export().truncated, true);
  assert.throws(() => replayTrace(small.export()), /incomplete/);
  const ids = new MeetingTrace({ limits: { identities: 1 } });
  ids.accept(snapshot(duplex('zoom.exe', 1)), 0); ids.accept(snapshot(duplex('zoom.exe', 2)), 2000);
  assert.equal(ids.export().truncated, true); assert.equal(ids.ids.size, 1);
});
test('a week of virtual lifecycle traffic keeps group and history retention bounded', () => {
  const { WindowsMeetingDetector } = require('../../app/windows-meeting-detect');
  let at = 0, starts = 0, stops = 0;
  const engine = new WindowsMeetingDetector({ now: () => at,
    onEvent: e => { if (e.event === 'start') starts++; else stops++; } });
  const end = 7 * 24 * 60 * 60 * 1000;
  while (at < end) {
    const rows = duplex('msteamsvdi.exe', 1 + Math.floor(at / 70000) % 10000);
    engine.accept(snapshot(rows)); at += 4000; engine.accept(snapshot(rows));
    for (let i = 0; i < 31; i++) { at += 2000; engine.accept(snapshot([])); }
    assert.equal(engine.groups.size, 0);
  }
  assert.equal(starts, stops); assert.ok(starts > 8000);
});
test('committed HDX and SlimCore captures retain their recorded decision contract', () => {
  const fs = require('node:fs'), path = require('node:path');
  for (const name of ['hdx-lifecycle', 'slimcore-lifecycle']) {
    const input = JSON.parse(fs.readFileSync(path.join(__dirname, '../../tests/fixtures/windows-meeting', name + '.json'), 'utf8'));
    const result = replayTrace(input);
    assert.equal(result.matchesRecordedDecisions, true, name);
    assert.deepEqual(result.decisions.map(d => d.event), ['start', 'stop']);
  }
});
module.exports = { fixture };

test('checked-in fixtures reproduce exactly without obsolete settings metadata', () => {
  const path = require('node:path');
  const child = require('node:child_process').spawnSync(process.execPath,
    [path.resolve(__dirname, '../../scripts/generate-windows-meeting-fixtures.js'), '--check'], { encoding: 'utf8' });
  assert.equal(child.status, 0, child.stderr);
});

test('zero endpoints reject candidates before and after a meeting is established', () => {
  const trace = new MeetingTrace(), rows = duplex('ms-teams.exe');
  trace.accept(snapshot(rows, true, 0), 0);
  trace.accept(snapshot(rows), 2000); trace.accept(snapshot(rows), 6000);
  trace.accept(snapshot(rows, true, 0), 8000);
  for (const frame of [trace.frames[0], trace.frames.at(-1)]) {
    assert.ok(frame.candidates.every(c => c.disposition === 'rejected' && c.reason === 'monitor-unavailable'));
  }
  assert.equal(replayTrace(trace.export()).matchesRecordedDecisions, true);
});
