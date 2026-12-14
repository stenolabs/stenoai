'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { captureTrace, createObserver, helperPath } = require('../../dev/windows-meeting/windows-meeting-diagnostics');
const { replayTrace } = require('../../dev/windows-meeting/windows-meeting-trace');
const supported = process.platform === 'win32' && fs.existsSync(helperPath());
test('standalone live diagnostics discover idle processes, sanitize identities and replay without recordings',
  { skip: !supported && 'Requires Windows helper', timeout: 15000 }, async () => {
    const result = await captureTrace({ seconds: 5 });
    assert.ok(result.trace.frames.some(f => f.type === 'snapshot' && Array.isArray(f.snapshot.processes)));
    assert.ok(result.trace.frames.some(f => f.type === 'snapshot' && f.statistics.privateBytes > 0));
    assert.equal(result.monitor.invalidMessages, 0);
    assert.equal(replayTrace(result.trace).matchesRecordedDecisions, true);
    assert.equal(replayTrace(result.trace).recordingPossible, false);
    const text = JSON.stringify(result.trace);
    assert.ok(!text.includes('commandLine')); assert.ok(!text.includes('windowTitle'));
  });
test('actual standalone helper crash recovers once and stops cleanly',
  { skip: !supported && 'Requires Windows helper', timeout: 15000 }, async t => {
    let first, second; let snapshots = 0;
    const ready = new Promise(resolve => { first = resolve; });
    const recovered = new Promise(resolve => { second = resolve; });
    const observer = createObserver({ onSnapshot: () => { snapshots++; if (snapshots === 1) first(); else if (observer.status.launches === 2) second(); } });
    t.after(() => observer.stop());
    await ready; observer.crash(); await recovered;
    assert.equal(observer.status.restarts, 1); assert.equal(observer.status.launches, 2);
    await observer.stop();
  });
test('standalone CLI replays checked-in trace and does not overwrite an existing export', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'steno-replay-'));
  try {
    const script = path.resolve(__dirname, '../../dev/windows-meeting/windows-meeting-diagnostics.js');
    const input = path.resolve(__dirname, '../../tests/fixtures/windows-meeting/hdx-lifecycle.json');
    const output = path.join(root, 'result.json');
    const first = spawnSync(process.execPath, [script, 'replay', '--input', input, '--out', output], { encoding: 'utf8', timeout: 10000, windowsHide: true });
    assert.equal(first.status, 0, first.stderr); assert.equal(JSON.parse(fs.readFileSync(output, 'utf8')).matchesRecordedDecisions, true);
    const before = fs.readFileSync(output, 'utf8');
    const again = spawnSync(process.execPath, [script, 'replay', '--input', input, '--out', output], { encoding: 'utf8', timeout: 10000, windowsHide: true });
    assert.equal(again.status, 1); assert.equal(fs.readFileSync(output, 'utf8'), before);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
