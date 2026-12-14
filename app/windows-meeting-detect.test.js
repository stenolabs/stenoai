'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { WindowsMeetingDetector, validateSnapshot } = require('./windows-meeting-detect');
const { report } = require('../dev/windows-meeting/report');
const { snapshot, duplex, simulateScenario } = require('../dev/windows-meeting/windows-meeting-simulator');
function harness() {
  let at = 0; const events = [];
  const engine = new WindowsMeetingDetector({ now: () => at, onEvent: e => events.push(e) });
  return { engine, events, send(t, sessions, healthy = true, endpoints = 2) { at = t; engine.accept(snapshot(sessions, healthy, endpoints)); } };
}
for (const process of ['ms-teams.exe', 'teams.exe', 'zoom.exe', 'webex.exe', 'ciscocollabhost.exe', 'slack.exe', 'hdxrtcengine.exe', 'hdxrtcmediaengine.exe', 'hdxteams.exe', 'msteamsvdi.exe']) {
  test(`${process}: sustained duplex detects once; mute/render keeps meeting; both absent ends`, () => {
    const h = harness(), rows = duplex(process);
    h.send(0, rows); h.send(2000, rows); assert.equal(h.events.length, 0);
    h.send(4000, rows); h.send(4000, rows);
    assert.deepEqual(h.events.map(e => e.event), ['start']); assert.equal(h.events[0].confidence, 'high');
    for (let t = 6000; t < 80000; t += 2000) h.send(t, rows.filter(s => s.direction === 'render'));
    assert.equal(h.events.length, 1);
    for (let t = 80000; t <= 140000; t += 2000) h.send(t, []);
    assert.deepEqual(h.events.map(e => e.event), ['start', 'stop']);
    h.send(142000, rows); h.send(146000, rows);
    assert.deepEqual(h.events.map(e => e.event), ['start', 'stop', 'start']);
  });
}
for (const process of ['chrome.exe', 'msedge.exe', 'firefox.exe', 'brave.exe', 'wfica32.exe']) {
  test(`${process}: playback/idle does not detect; duplex requires confirmation`, () => {
    const h = harness(); const rows = duplex(process);
    h.send(0, rows.filter(s => s.direction === 'render')); h.send(4000, rows.filter(s => s.direction === 'render'));
    assert.equal(h.events.length, 0);
    h.send(6000, rows); h.send(10000, rows);
    assert.equal(h.events[0].confidence, 'medium');
  });
}
test('unknown microphone, recorder, Steno, idle Citrix and capture alone never detect', () => {
  for (const rows of [[], duplex('stenoai.exe'), duplex('SoundRecorder.exe'), duplex('unknown'), duplex('constructor'), duplex('__proto__'), duplex('ms-teams.exe').slice(0, 1), duplex('wfica32.exe').slice(0, 1)]) {
    const h = harness(); h.send(0, rows); h.send(4000, rows); assert.equal(h.events.length, 0);
  }
});
test('brief capture does not notify; device outage, helper failure and sleep do not end a call', () => {
  const h = harness(); const rows = duplex('ms-teams.exe');
  h.send(0, rows); h.send(2000, []); h.send(4000, rows); h.send(8000, rows);
  h.send(10000, [], true, 0); h.send(80000, [], false); h.send(160000, rows);
  assert.deepEqual(h.events.map(e => e.event), ['start']);
  h.send(162000, []); h.send(240000, []); // gap is monitoring outage, not end evidence
  assert.equal(h.events.length, 1);
});
test('invalid protocol is rejected atomically, never retaining arbitrary metadata', () => {
  const h = harness();
  for (const e of [null, {}, snapshot([{ pid: 1, process: 'x', direction: 'bad', active: true }]), { ...snapshot(), schemaVersion: 2 }, snapshot(Array(513).fill(duplex('zoom.exe')[0]))]) {
    assert.equal(validateSnapshot(e) || false, false); assert.equal(h.engine.accept(e), false);
  }
  assert.deepEqual(report(h.engine).groups, []);
});
test('safe simulations cannot record; silence/playback and mute expectations hold', () => {
  assert.deepEqual(simulateScenario('browser-playback').events, []);
  for (const s of ['teams', 'citrix', 'mute', 'device-switch', 'helper-crash']) {
    const r = simulateScenario(s); assert.deepEqual(r.events, ['start']); assert.equal(r.recordingPossible, false);
  }
  assert.deepEqual(simulateScenario('end').events, ['start', 'stop']);
});
test('a muted established group survives explicit helper restart without duplicate start', () => {
  const h = harness(), rows = duplex('msteamsvdi.exe');
  h.send(0, rows); h.send(4000, rows); h.engine.suspend();
  h.send(100000, rows.filter(s => s.direction === 'render'));
  assert.deepEqual(h.events.map(e => e.event), ['start']);
  assert.equal(report(h.engine).groups[0].state, 'detected');
});

test('partial endpoint loss suspends end confirmation even when render endpoints remain', () => {
  const h = harness(), rows = duplex('msteamsvdi.exe');
  h.send(0, rows); h.send(4000, rows);
  for (let at = 6000; at <= 90000; at += 2000) h.send(at, [], false, 1);
  assert.deepEqual(h.events.map(e => e.event), ['start']);
  for (let at = 92000; at <= 152000; at += 2000) h.send(at, []);
  assert.deepEqual(h.events.map(e => e.event), ['start', 'stop']);
});

test('ambiguous browser playback keeps established presence until correlated audio stops', () => {
  const h = harness(), rows = duplex('msedge.exe');
  h.send(0, rows); h.send(4000, rows);
  for (let at = 6000; at <= 90000; at += 2000) h.send(at, duplex('msedge.exe', 200).slice(1));
  assert.deepEqual(h.events.map(e => e.event), ['start']);
  assert.equal(h.events[0].confidence, 'medium');
  for (let at = 92000; at <= 152000; at += 2000) h.send(at, []);
  assert.deepEqual(h.events.map(e => e.event), ['start', 'stop']);
});
test('native output allowlist covers every process recognized by the classifier', () => {
  const { APPS } = require('./windows-meeting-detect');
  const native = require('fs').readFileSync(require('path').join(__dirname, '../mic-monitor/windows/mic_monitor.cpp'), 'utf8');
  for (const process of Object.keys(APPS)) assert.ok(native.includes(`L"${process}"`), process);
});
