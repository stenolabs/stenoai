'use strict';
// Reviewed, content-free protocol fixtures. Regenerate intentionally when the
// detector contract changes; replay tests consume the committed expected output.
const fs = require('node:fs');
const path = require('node:path');
const { MeetingTrace } = require('../dev/windows-meeting/windows-meeting-trace');
const { snapshot, duplex } = require('../dev/windows-meeting/windows-meeting-simulator');
const destination = path.resolve(__dirname, '../tests/fixtures/windows-meeting');
const check = process.argv.includes('--check');
fs.mkdirSync(destination, { recursive: true });
for (const [name, process] of [['hdx-lifecycle', 'hdxrtcengine.exe'], ['slimcore-lifecycle', 'msteamsvdi.exe']]) {
  const trace = new MeetingTrace({ startedAt: '2026-01-01T00:00:00.000Z' });
  const rows = duplex(process, 1000);
  trace.accept({ ...snapshot(), processes: [{ pid: 1000, process }] }, 0);
  trace.accept(snapshot(rows), 2000); trace.accept(snapshot(rows), 6000);
  for (let at = 8000; at <= 80000; at += 2000) trace.accept(snapshot(rows.filter(s => s.direction === 'render')), at);
  trace.unavailable('helper-exited', 82000); trace.accept(snapshot(rows), 84000);
  for (let at = 86000; at <= 146000; at += 2000) trace.accept(snapshot(), at);
  const file = path.join(destination, name + '.json'), content = JSON.stringify(trace.export()) + '\n';
  if (check) {
    if (fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n') !== content) throw new Error(`Regenerate ${name} with node scripts/generate-windows-meeting-fixtures.js`);
  } else fs.writeFileSync(file, content);
}
