'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WindowsMeetingDetector } = require('../../app/windows-meeting-detect');
const executable = process.env.STENOAI_MIC_MONITOR_PATH || path.resolve(__dirname, '../../bin/mic-monitor.exe');
const supported = process.platform === 'win32' && fs.existsSync(executable);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function audioAvailable(t) {
  const result = spawnSync(executable, ['--once'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  assert.equal(result.status, 0); const snapshot = JSON.parse(result.stdout.trim());
  if (!snapshot.endpoints || !snapshot.healthy) { t.skip('Duplex audio endpoints unavailable or enumeration unhealthy'); return false; }
  return true;
}
function observe(t, observerPath = executable) {
  const child = spawn(observerPath, [], { windowsHide: true });
  const snapshots = []; let buffer = '';
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\n')) >= 0) { snapshots.push(JSON.parse(buffer.slice(0, end))); buffer = buffer.slice(end + 1); }
  });
  t.after(() => child.kill());
  return snapshots;
}
function assertNoMeeting(rows) {
  const events = []; let clock = 0;
  const engine = new WindowsMeetingDetector({ now: () => clock, onEvent: e => events.push(e) });
  for (clock = 0; clock <= 10000; clock += 2000) engine.accept({ schemaVersion: 1, type: 'snapshot', healthy: true, endpoints: 2, sessions: rows });
  assert.deepEqual(events, []);
}
test('Windows PowerShell SoundPlayer has actual render attribution and is rejected as a meeting', { skip: !supported && 'Requires compiled Windows helper', timeout: 25000 }, async t => {
  const testObserver = path.resolve(__dirname, '../../build/mic-monitor-windows/x64/mic-monitor-test.exe');
  if (!fs.existsSync(testObserver)) { t.skip('Requires compiled Windows test helper'); return; }
  if (!audioAvailable(t)) return;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'steno-audio-attribution-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const wav = path.join(directory, 'generated-silence.wav');
  const bytes = Buffer.alloc(44 + 16000);
  bytes.write('RIFF', 0); bytes.writeUInt32LE(bytes.length - 8, 4); bytes.write('WAVEfmt ', 8); bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22); bytes.writeUInt32LE(8000, 24); bytes.writeUInt32LE(16000, 28);
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(16000, 40); fs.writeFileSync(wav, bytes);
  const snapshots = observe(t, testObserver);
  const productionSnapshots = observe(t);
  const powershell = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32/WindowsPowerShell/v1.0/powershell.exe');
  const command = "$ErrorActionPreference='Stop'; $player=New-Object System.Media.SoundPlayer($env:STENOAI_TEST_WAV); $player.Load(); $player.PlayLooping(); Start-Sleep -Seconds 10; $player.Stop()";
  const child = spawn(powershell, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command],
    { windowsHide: true, env: { ...process.env, STENOAI_TEST_WAV: wav } });
  t.after(() => child.kill());
  let error = ''; child.stderr.on('data', b => { error += b; });
  const result = await new Promise((resolve, reject) => { child.on('error', reject); child.on('close', resolve); });
  assert.equal(result, 0, error);
  const rows = snapshots.flatMap(s => s.sessions).filter(s => s.pid === child.pid);
  assert.ok(rows.some(s => s.direction === 'render' && s.process === 'powershell.exe'), 'SoundPlayer stream must be attributed to its actual Windows PowerShell PID');
  const productionRows = productionSnapshots.flatMap(s => s.sessions).filter(s => s.pid === child.pid);
  assert.ok(productionRows.some(s => s.direction === 'render'), 'Production observer must see the session');
  assert.ok(productionRows.every(s => s.process === 'unknown'), 'Test-only process names must not leave the production helper');
  assertNoMeeting(rows);
});
test('installed Edge/Chrome local playback reaches WASAPI with genuine browser process attribution and no meeting', { skip: !supported && 'Requires Windows', timeout: 30000 }, async t => {
  if (!audioAvailable(t)) return;
  const roots = [process.env.LOCALAPPDATA, process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramW6432].filter(Boolean);
  const browsers = [process.env.STENOAI_TEST_BROWSER_PATH, ...roots.flatMap(root => [
    path.join(root, 'Microsoft/Edge/Application/msedge.exe'), path.join(root, 'Google/Chrome/Application/chrome.exe'),
  ])].filter(Boolean);
  const browserPath = browsers.find(p => fs.existsSync(p));
  if (!browserPath) { t.skip('No installed supported Windows browser'); return; }
  const { chromium } = require('../../app/node_modules/playwright');
  const snapshots = observe(t);
  const browser = await chromium.launch({ executablePath: browserPath, headless: true, ignoreDefaultArgs: ['--mute-audio'], args: ['--autoplay-policy=no-user-gesture-required'] });
  t.after(() => browser.close());
  const page = await browser.newPage(); await page.setContent('<html><body>Local synthetic audio validation</body></html>');
  await page.evaluate(async () => {
    const audio = new AudioContext(); const buffer = audio.createBuffer(1, audio.sampleRate, audio.sampleRate);
    const source = audio.createBufferSource(); source.buffer = buffer; source.loop = true; source.connect(audio.destination); source.start();
    await audio.resume(); (window).testAudio = { audio, source };
  });
  const cdp = await browser.newBrowserCDPSession();
  let matching = [];
  for (let attempt = 0; attempt < 12 && !matching.length; attempt++) {
    await sleep(1000);
    const processes = await cdp.send('SystemInfo.getProcessInfo');
    const pids = new Set(processes.processInfo.map(p => p.id));
    matching = snapshots.flatMap(s => s.sessions).filter(s => pids.has(s.pid) && ['msedge.exe', 'chrome.exe'].includes(s.process));
  }
  assert.ok(matching.some(s => s.direction === 'render'), 'Installed browser playback must expose an attributed WASAPI render session');
  assertNoMeeting(matching);
});
