'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { existsSync } = require('node:fs');
const path = require('node:path');
const { validateSnapshot } = require('../../app/windows-meeting-detect');
const executable = process.env.STENOAI_MIC_MONITOR_PATH || path.resolve(__dirname, '../../bin/mic-monitor.exe');
const supported = process.platform === 'win32' && existsSync(executable);
test('native helper initializes COM, enumerates endpoints, and emits the versioned protocol', { skip: !supported && 'Requires Windows and compiled mic-monitor.exe' }, () => {
  const child = spawnSync(executable, ['--once'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  assert.equal(child.error, undefined); assert.equal(child.status, 0, child.stderr);
  const message = JSON.parse(child.stdout.trim());
  assert.equal(validateSnapshot(message), true);
  console.log(`Native endpoints available: ${message.endpoints}`);
});
test('native helper observes synthetic OS audio sessions without attributing them to Teams/Citrix', { skip: !supported && 'Requires Windows and compiled helper', timeout: 20000 }, async t => {
  const baseline = spawnSync(executable, ['--once'], { encoding: 'utf8', timeout: 15000, windowsHide: true });
  assert.equal(baseline.status, 0);
  const initial = JSON.parse(baseline.stdout.trim());
  if (!initial.endpoints || !initial.healthy) { t.skip('Duplex audio endpoints unavailable or enumeration unhealthy'); return; }
  const observer = spawn(executable, [], { windowsHide: true });
  let buf = ''; const messages = [];
  observer.stdout.on('data', data => {
    buf += data;
    let at;
    while ((at = buf.indexOf('\n')) >= 0) { messages.push(JSON.parse(buf.slice(0, at))); buf = buf.slice(at + 1); }
  });
  const simulator = spawn(path.resolve(__dirname, '../../build/mic-monitor-windows/x64/mic-monitor-test.exe'), ['--simulate-audio'], { windowsHide: true });
  t.after(() => { observer.kill(); simulator.kill(); });
  const code = await new Promise((resolve, reject) => { simulator.on('error', reject); simulator.on('close', resolve); });
  if (code === 3) { t.skip('Default communications capture or render endpoint unavailable'); return; }
  assert.equal(code, 0, 'WASAPI synthetic session initialization/start failed');
  const own = messages.flatMap(m => m.sessions).filter(s => s.pid === simulator.pid);
  assert.ok(own.some(s => s.direction === 'capture'), 'Observer missed actual synthetic capture session');
  assert.ok(own.some(s => s.direction === 'render'), 'Observer missed actual synthetic render session');
  assert.ok(own.every(s => s.process === 'unknown'), 'Simulator must never masquerade as a conference app');
});
test('helper exits when its parent process exits', { skip: !supported && 'Requires Windows and compiled helper', timeout: 10000 }, async t => {
  const parent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { windowsHide: true });
  const helper = spawn(executable, ['--parent', String(parent.pid)], { windowsHide: true });
  t.after(() => { parent.kill(); helper.kill(); });
  const closed = new Promise((resolve, reject) => { helper.on('error', reject); helper.on('close', resolve); });
  // Readiness can reject before the shutdown promise is awaited below.
  void closed.catch(() => {});
  await new Promise((resolve, reject) => {
    let buffer = '';
    helper.once('error', reject);
    helper.once('close', () => reject(new Error('Helper exited before its first snapshot')));
    helper.stdout.on('data', chunk => {
      buffer += chunk;
      const end = buffer.indexOf('\n');
      if (end < 0) return;
      try { assert.equal(validateSnapshot(JSON.parse(buffer.slice(0, end))), true); resolve(); }
      catch (error) { reject(error); }
    });
  });
  parent.kill();
  assert.equal(await closed, 0);
});
test('helper accepts graceful shutdown over stdin', { skip: !supported && 'Requires Windows and compiled helper', timeout: 10000 }, async t => {
  const helper = spawn(executable, [], { windowsHide: true });
  t.after(() => helper.kill());
  const closed = new Promise((resolve, reject) => { helper.on('error', reject); helper.on('close', resolve); });
  helper.stdin.end('stop\n');
  assert.equal(await closed, 0);
});

test('production helper rejects development switches', { skip: !supported }, () => {
  for (const flag of ['--simulate-audio', '--diagnostic']) {
    assert.equal(spawnSync(executable, [flag], { windowsHide: true }).status, 6);
  }
});
