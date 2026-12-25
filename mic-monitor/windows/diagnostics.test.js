'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { captureTrace, createObserver, helperPath, main } = require('../../dev/windows-meeting/windows-meeting-diagnostics');
const { replayTrace } = require('../../dev/windows-meeting/windows-meeting-trace');
const supported = process.platform === 'win32' && fs.existsSync(helperPath());
test('standalone live diagnostics discover idle processes, sanitize identities and replay without recordings',
  { skip: !supported && 'Requires Windows helper', timeout: 15000 }, async t => {
    const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
    const idle = spawn(powershell, ['-NoProfile', '-NonInteractive', '-Command', "[Console]::Out.WriteLine('ready'); Start-Sleep -Seconds 20"], { windowsHide: true });
    t.after(() => idle.kill());
    await new Promise((resolve, reject) => { idle.once('error', reject); idle.stdout.once('data', resolve); idle.once('close', () => reject(new Error('Idle process exited before capture'))); });
    const result = await captureTrace({ seconds: 5 });
    assert.equal(idle.exitCode, null);
    assert.ok(result.trace.frames.some(f => f.type === 'snapshot' && f.snapshot.processes?.some(p =>
      p.process === 'powershell.exe' && !f.snapshot.sessions.some(s => s.pid === p.pid && s.active))), 'Must discover an allowlisted idle process');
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

test('invalid capture durations never reserve a destination or remove an existing file', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'steno-capture-options-')), output = path.join(root, 'trace.json');
  try {
    for (const seconds of ['0', '-1', '1.5', 'NaN', '7201']) {
      await assert.rejects(main(['capture', '--out', output, '--seconds', seconds]), /invalid-duration/);
      assert.equal(fs.existsSync(output), false);
    }
    fs.writeFileSync(output, 'preserve');
    await assert.rejects(main(['capture', '--out', output, '--seconds', '0']), /invalid-duration/);
    assert.equal(fs.readFileSync(output, 'utf8'), 'preserve');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('failed capture write removes its reservation and allows retry without overwriting existing data',
  { skip: !supported && 'Requires Windows helper', timeout: 10000 }, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'steno-capture-failure-')), output = path.join(root, 'trace.json');
    try {
      const script = path.resolve(__dirname, '../../dev/windows-meeting/windows-meeting-diagnostics.js');
      const code = `const fs = require('node:fs'); const { main } = require(${JSON.stringify(script)});
        fs.fsyncSync = () => { throw new Error('synthetic disk failure'); };
        main(['capture', '--out', ${JSON.stringify(output)}, '--seconds', '1']).then(() => { process.exitCode=2; }).catch(() => { process.exitCode=1; });`;
      const result = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
      assert.equal(result.status, 1, result.stderr); assert.equal(fs.existsSync(output), false);
      fs.writeFileSync(output, 'preserve');
      await assert.rejects(main(['capture', '--out', output, '--seconds', '1']), { code: 'EEXIST' });
      assert.equal(fs.readFileSync(output, 'utf8'), 'preserve');
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
