'use strict';
const assert = require('node:assert/strict');
const { WindowsMeetingDetector } = require('../app/windows-meeting-detect');
const { snapshot, duplex } = require('../dev/windows-meeting/windows-meeting-simulator');
if (!global.gc) throw new Error('Run with node --expose-gc');
let now = 0, starts = 0, stops = 0;
const engine = new WindowsMeetingDetector({ now: () => now,
  onEvent: e => { if (e.event === 'start') starts++; else stops++; } });
function day() {
  const until = now + 86400000;
  while (now < until) {
    const rows = duplex('msteamsvdi.exe', 1 + Math.floor(now / 70000) % 10000);
    engine.accept(snapshot(rows)); now += 4000; engine.accept(snapshot(rows));
    for (let i = 0; i < 31; i++) { now += 2000; engine.accept(snapshot()); }
    assert.equal(engine.groups.size, 0);
  }
}
day(); global.gc(); const baseline = process.memoryUsage().heapUsed;
const costs = [], started = performance.now();
for (let i = 0; i < 30; i++) {
  const start = performance.now(); day(); costs.push(performance.now() - start);
}
global.gc(); const growth = process.memoryUsage().heapUsed - baseline;
const first = costs.slice(0, 5).reduce((a, b) => a + b, 0) / 5;
const last = costs.slice(-5).reduce((a, b) => a + b, 0) / 5;
const passed = starts > 0 && starts === stops && growth < 8 * 1024 * 1024 && last < Math.max(100, first * 5);
const result = { virtualDays: 30, warmupDays: 1, actualElapsedSeconds: (performance.now() - started) / 1000,
  retainedHeapGrowthBytes: growth, firstFiveDaysMeanMs: first, lastFiveDaysMeanMs: last,
  starts, stops, groupsRetained: engine.groups.size, passed };
process.stdout.write(JSON.stringify(result, null, 2) + '\n'); process.exitCode = passed ? 0 : 1;
