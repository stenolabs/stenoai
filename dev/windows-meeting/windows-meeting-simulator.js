'use strict';
const { report } = require('./report');
const { WindowsMeetingDetector } = require('../../app/windows-meeting-detect');
const snapshot = (sessions = [], healthy = true, endpoints = 2) => ({ schemaVersion: 1, type: 'snapshot', healthy, endpoints, sessions });
const duplex = (process, pid = 100) => ['capture', 'render'].map(direction => ({ pid, process, direction, active: true }));
function simulateScenario(scenario) {
  let time = 0;
  const events = [];
  const engine = new WindowsMeetingDetector({ now: () => time,  onEvent: e => events.push(e.event) });
  const process = scenario === 'citrix' ? 'hdxrtcengine.exe' : scenario === 'slimcore' ? 'msteamsvdi.exe' : scenario === 'browser-playback' ? 'chrome.exe' : 'ms-teams.exe';
  const sessions = scenario === 'browser-playback' ? duplex(process).filter(s => s.direction === 'render') : duplex(process);
  const send = (at, rows, healthy = true, endpoints = 2) => { time = at; engine.accept(snapshot(rows, healthy, endpoints)); };
  send(0, sessions); send(4000, sessions);
  if (scenario === 'mute') { for (let t = 6000; t <= 80000; t += 2000) send(t, sessions.filter(s => s.direction === 'render')); }
  if (scenario === 'device-switch') { send(6000, [], true, 0); send(8000, sessions); }
  if (scenario === 'helper-crash') { engine.suspend(); send(8000, sessions); }
  if (scenario === 'end') { for (let t = 6000; t <= 66000; t += 2000) send(t, []); }
  return { simulated: true, recordingPossible: false, events, ...report(engine) };
}
if (require.main === module) {
  const scenarios = ['teams', 'citrix', 'slimcore', 'browser-playback', 'mute', 'device-switch', 'helper-crash', 'end'];
  const scenario = process.argv[2];
  if (!scenarios.includes(scenario)) { process.stderr.write(`Choose: ${scenarios.join(', ')}\n`); process.exitCode = 1; }
  else process.stdout.write(JSON.stringify(simulateScenario(scenario), null, 2) + '\n');
}
module.exports = { simulateScenario, snapshot, duplex };
