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
for (const process of ['ms-teams.exe', 'teams.exe', 'zoom.exe', 'webex.exe', 'webexmta.exe', 'ciscocollabhost.exe', 'slack.exe', 'hdxrtcengine.exe', 'hdxrtcmediaengine.exe', 'hdxteams.exe', 'msteamsvdi.exe']) {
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
for (const process of ['chrome.exe', 'msedge.exe', 'firefox.exe', 'brave.exe', 'vivaldi.exe', 'opera.exe', 'wfica32.exe']) {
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

test('native replacement requires an independently established same-application meeting', () => {
  const h = harness();
  h.send(0, [...duplex('ms-teams.exe', 100), ...duplex('ms-teams.exe', 200).slice(1)]);
  h.send(4000, [...duplex('ms-teams.exe', 100), ...duplex('ms-teams.exe', 200).slice(1)]);
  assert.equal(h.engine.replacementFor('ms-teams.exe:100', h.events[0].app_id), null);
  h.send(6000, [...duplex('ms-teams.exe', 200), ...duplex('zoom.exe', 300)]);
  assert.equal(h.engine.replacementFor('ms-teams.exe:100', h.events[0].app_id), null);
  h.send(10000, [...duplex('ms-teams.exe', 200), ...duplex('zoom.exe', 300)]);
  assert.equal(h.engine.replacementFor('ms-teams.exe:100', h.events[0].app_id).pid, 200);
  assert.equal(h.engine.replacementFor('ms-teams.exe:200', h.events[1].app_id), null);
  for (const process of ['chrome.exe', 'wfica32.exe']) {
    const ambiguous = harness(), original = duplex(process, 100);
    ambiguous.send(0, original); ambiguous.send(4000, original);
    const both = [...original, ...duplex(process, 200)];
    ambiguous.send(6000, both); ambiguous.send(10000, both);
    const event = ambiguous.events[0];
    assert.equal(event.confidence, 'medium');
    assert.equal(ambiguous.engine.replacementFor(event.meetingKey, event.app_id), null);
  }
});

test('replacement selection uses the complete current snapshot when a peer resumes or disappears', () => {
  for (const restored of [true, false]) {
    let at = 0, replacement;
    const engine = new WindowsMeetingDetector({ now: () => at, onEvent: evt => {
      if (evt.event === 'stop' && evt.pid === 100) replacement = engine.replacementFor(evt.meetingKey, evt.app_id);
    } });
    const send = (time, rows) => { at = time; engine.accept(snapshot(rows)); };
    const a = duplex('ms-teams.exe', 100), b = duplex('ms-teams.exe', 200);
    send(0, a); send(4000, a); send(6000, b); send(10000, b);
    for (let time = 12000; time <= 62000; time += 2000) send(time, b);
    send(64000, restored ? [] : b); send(66000, restored ? b : []);
    assert.equal(replacement?.pid ?? null, restored ? 200 : null);
  }
});

test('native handoff does not select among multiple established replacements', () => {
  const h = harness(), rows = [100, 200, 300].flatMap(pid => duplex('ms-teams.exe', pid));
  h.send(0, rows); h.send(4000, rows);
  assert.equal(h.engine.replacementFor('ms-teams.exe:100', h.events[0].app_id), null);
});
test('native output allowlist is the generated list, which covers every classified process', () => {
  const fs = require('fs'), path = require('path');
  const { APPS } = require('./windows-meeting-detect');
  const { render } = require('../scripts/generate-windows-meeting-apps');
  const header = path.join(__dirname, '../mic-monitor/windows/allowed_apps.generated.h');
  // A Windows checkout may turn LF into CRLF; the compiler does not care.
  assert.equal(fs.readFileSync(header, 'utf8').replace(/\r\n/g, '\n'), render(require('./windows-meeting-apps.json')),
    'run node scripts/generate-windows-meeting-apps.js');
  const names = section => [...section.matchAll(/L"([^"]+)"/g)].map(m => m[1]);
  const [release, testOnly] = fs.readFileSync(header, 'utf8').split('#ifdef STENOAI_MONITOR_TEST');
  assert.deepEqual(new Set(names(release)), new Set(['ms-teams.exe', 'teams.exe', 'zoom.exe', 'webex.exe', 'webexmta.exe',
    'ciscocollabhost.exe', 'slack.exe', 'msteamsvdi.exe', 'hdxrtcengine.exe', 'hdxrtcmediaengine.exe', 'hdxteams.exe',
    'wfica32.exe', 'selfservice.exe', 'receiver.exe',
    'chrome.exe', 'msedge.exe', 'firefox.exe', 'brave.exe', 'vivaldi.exe', 'opera.exe']));
  assert.deepEqual(names(testOnly), ['powershell.exe', 'pwsh.exe', 'wmplayer.exe', 'soundrecorder.exe']);
  for (const process of Object.keys(APPS)) assert.ok(names(release).includes(process), process);
  const cpp = fs.readFileSync(path.join(__dirname, '../mic-monitor/windows/mic_monitor.cpp'), 'utf8');
  assert.ok(cpp.includes('#include "allowed_apps.generated.h"'));
  assert.equal(/L"[a-z0-9-]+\.exe"/.test(cpp.slice(cpp.indexOf('static std::string allowedName'), cpp.indexOf('static std::string processName'))), false,
    'allowedName keeps no list of its own');
});
test('the app list generator refuses names that are not plain executable names', () => {
  const { render } = require('../scripts/generate-windows-meeting-apps');
  for (const process of ['Zoom.exe', 'a"b.exe', 'zoom', '../x.exe', 'x.exe\\', '']) {
    assert.throws(() => render({ apps: [{ process, kind: 'native', name: 'X' }], testOnly: [] }), process);
  }
});
test('exactly the Windows browsers are treated as browsers', () => {
  // meeting-detect.js keeps its own list of them for the calendar check.
  const { APPS } = require('./windows-meeting-detect');
  const { isBrowserApp } = require('./meeting-detect');
  for (const [process, [, kind]] of Object.entries(APPS)) {
    const evt = { app_id: `windows:${process}:family:1`, windowsMeeting: true, detectionKind: kind };
    assert.equal(isBrowserApp(evt), kind === 'browser', process);
  }
});

test('APPS keeps exactly the entries it had before the app list moved to JSON', () => {
  const { APPS } = require('./windows-meeting-detect');
  assert.ok(Object.isFrozen(APPS));
  assert.deepEqual(APPS, {
    'ms-teams.exe': ['Microsoft Teams', 'native'], 'teams.exe': ['Microsoft Teams', 'native'],
    'zoom.exe': ['Zoom', 'native'], 'webex.exe': ['Webex', 'native'], 'webexmta.exe': ['Webex', 'native'],
    'ciscocollabhost.exe': ['Webex', 'native'], 'slack.exe': ['Slack', 'native'],
    'msteamsvdi.exe': ['Teams VDI', 'vdi'], 'hdxrtcengine.exe': ['Citrix conferencing', 'vdi'],
    'hdxrtcmediaengine.exe': ['Citrix conferencing', 'vdi'], 'hdxteams.exe': ['Citrix conferencing', 'vdi'],
    'wfica32.exe': ['Possible Citrix meeting', 'citrix'],
    'chrome.exe': ['Possible browser meeting (Chrome)', 'browser'], 'msedge.exe': ['Possible browser meeting (Edge)', 'browser'],
    'firefox.exe': ['Possible browser meeting (Firefox)', 'browser'], 'brave.exe': ['Possible browser meeting (Brave)', 'browser'],
    'vivaldi.exe': ['Possible browser meeting (Vivaldi)', 'browser'], 'opera.exe': ['Possible browser meeting (Opera)', 'browser'],
  });
});

test('the Windows browser check accepts only well-formed browser family IDs', () => {
  const { isBrowserApp } = require('./meeting-detect');
  const browser = app_id => isBrowserApp({ app_id, windowsMeeting: true, detectionKind: 'browser' });
  assert.equal(browser('windows:chrome.exe:family:1'), true);
  assert.equal(browser('windows:opera.exe:family:12'), true);
  for (const id of ['windows:chrome.exe:family:0', 'windows:chrome.exe:family:01', 'windows:chromeXexe:family:1',
    'windows:chrome.exe:family:1x', 'xwindows:chrome.exe:family:1', 'windows:chrome.exe:42:1',
    'windows:zoom.exe:family:1', 'windows:selfservice.exe:family:1', 'windows:wfica32.exe:family:1']) {
    assert.equal(browser(id), false, id);
  }
  assert.equal(isBrowserApp({ app_id: 'windows:chrome.exe:family:1', detectionKind: 'browser' }), false);
  assert.equal(isBrowserApp({ app_id: 'windows:chrome.exe:family:1', windowsMeeting: true, detectionKind: 'native' }), false);
});

test('a stop by hand holds the call apps with the microphone open until they have closed it for 10 s', () => {
  const { snapshot, duplex } = require('../dev/windows-meeting/windows-meeting-simulator');
  const render = (process, pid) => duplex(process, pid).filter(s => s.direction === 'render');
  let at = 0; const events = [];
  const d = new WindowsMeetingDetector({ now: () => at, onEvent: evt => events.push(evt) });
  const send = (time, rows) => { at = time; d.accept(snapshot(rows)); };
  // Teams and Chrome in a call, Slack only plays a sound.
  send(0, [...duplex('ms-teams.exe', 100), ...duplex('chrome.exe', 7), ...render('slack.exe', 9)]);
  d.hold();
  assert.equal(d.isHeld('ms-teams.exe:200'), true);
  assert.equal(d.isHeld('chrome.exe:family'), false, 'one browser is one group whatever its PIDs');
  assert.equal(d.isHeld('slack.exe:9'), false, 'playing a sound is not a call');
  send(4000, [...duplex('ms-teams.exe', 100), ...duplex('chrome.exe', 7)]);
  assert.deepEqual(events.map(evt => [evt.app_name, evt.held === true]),
    [['Microsoft Teams', true], ['Possible browser meeting (Chrome)', false]]);
  // A ringtone or chime does not keep the hold; an outage or a gap is not silence.
  send(6000, render('ms-teams.exe', 100)); d.suspend(); send(14000, []); send(20000, []);
  assert.equal(d.isHeld('ms-teams.exe:300'), true);
  send(24000, render('ms-teams.exe', 100));
  assert.equal(d.isHeld('ms-teams.exe:300'), false);
  // Turning detection off ends a hold.
  send(26000, duplex('zoom.exe', 400)); d.hold(); d.unhold();
  assert.equal(d.isHeld('zoom.exe:500'), false);
});

test('a meeting waiting to be offered again is on, waiting or gone', () => {
  const { snapshot, duplex } = require('../dev/windows-meeting/windows-meeting-simulator');
  let at = 0;
  const d = new WindowsMeetingDetector({ now: () => at });
  const send = (time, rows) => { at = time; d.accept(snapshot(rows)); };
  const tab = duplex('chrome.exe', 7), zoom = duplex('zoom.exe', 200);
  send(0, [...zoom, ...tab]); send(4000, [...zoom, ...tab]);
  const state = (key, id) => d.ongoing(key, id).state;
  assert.equal(state('zoom.exe:200', 'windows:zoom.exe:200:1'), 'on');
  assert.equal(state('zoom.exe:200', 'windows:zoom.exe:200:9'), 'gone', 'another occurrence');
  d.suspend();
  assert.equal(state('zoom.exe:200', 'windows:zoom.exe:200:1'), 'waiting', 'an outage shows nothing');
  // Zoom drops out for a moment; Chrome only plays audio now.
  send(6000, tab.filter(s => s.direction === 'render'));
  assert.equal(state('zoom.exe:200', 'windows:zoom.exe:200:1'), 'waiting');
  assert.equal(state('chrome.exe:family', 'windows:chrome.exe:family:2'), 'gone');
  send(8000, zoom);
  assert.equal(state('zoom.exe:200', 'windows:zoom.exe:200:1'), 'on');
});

test('after a stop by hand, the next call in the same process or browser is a new meeting', () => {
  const { snapshot, duplex } = require('../dev/windows-meeting/windows-meeting-simulator');
  for (const [process, key] of [['ms-teams.exe', 'ms-teams.exe:200'], ['chrome.exe', 'chrome.exe:family']]) {
    let at = 0; const events = [];
    const d = new WindowsMeetingDetector({ now: () => at, onEvent: evt => events.push(evt) });
    const send = (time, rows) => { at = time; d.accept(snapshot(rows)); };
    const call = process === 'chrome.exe' ? duplex(process, 100) : duplex(process, 200).map(s => ({ ...s, pid: 200 }));
    send(0, call); send(4000, call);
    d.hold();
    send(6000, call);
    for (at = 8000; at <= 20000; at += 2000) send(at, []);
    send(26000, call); send(30000, call);
    assert.deepEqual(events.map(e => [e.event, e.app_id, e.held === true]), [
      ['start', `windows:${key}:1`, false], ['stop', `windows:${key}:1`, false], ['start', `windows:${key}:2`, false],
    ]);
  }
});

test('the call whose recording was stopped by hand starts nothing while it goes on', () => {
  const { snapshot, duplex } = require('../dev/windows-meeting/windows-meeting-simulator');
  let at = 0; const events = [];
  const d = new WindowsMeetingDetector({ now: () => at, onEvent: evt => events.push(evt) });
  const send = (time, rows, healthy = true) => { at = time; d.accept(snapshot(rows, healthy)); };
  const call = duplex('ms-teams.exe', 200).map(s => ({ ...s, pid: 200 }));
  const muted = call.filter(s => s.direction === 'render');
  send(0, call); send(4000, call); d.hold();
  // A dropout shorter than the hold.
  send(6000, []); send(12000, []); send(14000, call); send(20000, call);
  // Microphone closed for much longer than the hold, the others still audible.
  for (let t = 22000; t <= 90000; t += 2000) send(t, muted);
  send(92000, call); send(98000, call);
  // The helper is gone for two minutes, then reports a dropout.
  send(100000, []); d.suspend(); send(220000, []); send(226000, call); send(232000, call);
  // Unhealthy snapshots are no evidence of an end either.
  for (let t = 234000; t <= 260000; t += 2000) send(t, [], false);
  send(262000, call); send(268000, call);
  assert.deepEqual(events.map(e => e.event), ['start']);
});

test('a meeting still takes the full time to end without a stop by hand, or with a recording of its own', () => {
  const { snapshot, duplex } = require('../dev/windows-meeting/windows-meeting-simulator');
  const call = duplex('ms-teams.exe', 200).map(s => ({ ...s, pid: 200 }));
  for (const stopped of [false, true]) {
    let at = 0; const events = [];
    const session = { windowsMeeting: true, meetingKey: 'ms-teams.exe:200' };
    const { WindowsMeetingSession } = require('./windows-meeting-session');
    const w = new WindowsMeetingSession({
      platform: () => 'win32', now: () => at, getSession: () => stopped ? session : null, onEvent: evt => events.push(evt),
    });
    const send = (time, rows) => { at = time; w.accept(snapshot(rows)); };
    send(0, call); send(4000, call);
    if (stopped) w.hold();
    for (let t = 6000; t < 66000; t += 2000) send(t, []);
    assert.deepEqual(events.map(e => e.event), ['start']);
    send(66000, []);
    assert.deepEqual(events.map(e => e.event), ['start', 'stop']);
  }
});
