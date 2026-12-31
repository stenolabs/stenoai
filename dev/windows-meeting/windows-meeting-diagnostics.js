'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { validateSnapshot } = require('../../app/windows-meeting-detect');
const { MeetingTrace, replayTrace, LIMITS } = require('./windows-meeting-trace');

function helperPath() { return path.resolve(__dirname, '../../build/mic-monitor-windows/x64/mic-monitor-test.exe'); }
function createObserver({ helper = helperPath(), onSnapshot, onUnavailable = () => {}, onChild = () => {} }) {
  if (process.platform !== 'win32') throw new Error('windows-required');
  let child = null, stopped = false, restart = null, watchdog = null, healthy = null, backoff = 1000;
  const status = { launches: 0, restarts: 0, invalidMessages: 0 };
  function start() {
    if (stopped || child) return;
    const proc = spawn(helper, ['--diagnostic', '--parent', String(process.pid)], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    child = proc; status.launches++; onChild(proc);
    // After a protocol error nothing more from this helper is parsed, also
    // chunks that arrive before it has closed.
    let lastLine = performance.now(), buffer = '', failed = false;
    const fail = () => { failed = true; status.invalidMessages++; onUnavailable('invalid-protocol'); buffer = ''; kill(); };
    // As in the app: a helper that cannot be killed is let go and replaced.
    const kill = () => {
      let sent = false;
      try { sent = proc.kill(); } catch (_) { /* treated as not sent */ }
      if (!sent && proc.exitCode === null) {
        // Its pipes would keep the diagnostics run alive after it is done.
        for (const stream of [proc.stdin, proc.stdout, proc.stderr]) stream?.destroy();
        proc.unref();
        released();
      }
    };
    proc.stdin.on('error', () => {});
    // Fixed error enums only. stderr can never become trace content.
    proc.stderr.resume();
    proc.on('error', () => onUnavailable('helper-start-failed'));
    healthy = setTimeout(() => { backoff = 1000; }, 30000);
    watchdog = setInterval(() => {
      if (performance.now() - lastLine > 15000) { onUnavailable('helper-heartbeat-timeout'); kill(); }
    }, 5000);
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', chunk => {
      if (child !== proc || failed) return;
      buffer += chunk;
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        if (line.length > 128 * 1024) { fail(); return; }
        try {
          const snapshot = JSON.parse(line);
          if (!validateSnapshot(snapshot)) throw new Error('invalid-protocol');
          onSnapshot(snapshot); lastLine = performance.now();
        } catch (_) { fail(); return; }
      }
      if (buffer.length > 128 * 1024) fail();
    });
    function released() {
      if (child !== proc) return;
      child = null; clearTimeout(healthy); clearInterval(watchdog);
      if (!stopped) {
        onUnavailable('helper-exited'); status.restarts++;
        restart = setTimeout(start, backoff); backoff = Math.min(backoff * 2, 30000);
      }
    }
    proc.on('close', released);
  }
  start();
  return { status, crash() { if (child) child.kill(); },
    async stop() {
      stopped = true; clearTimeout(restart); clearTimeout(healthy); clearInterval(watchdog);
      const proc = child;
      if (!proc) return;
      await new Promise(resolve => {
        const force = setTimeout(() => proc.kill(), 3000);
        const deadline = setTimeout(resolve, 5000);
        proc.once('close', () => { clearTimeout(force); clearTimeout(deadline); resolve(); });
        try { proc.stdin.end('stop\n'); } catch (_) { proc.kill(); }
      });
    } };
}

async function captureTrace({ seconds = 180, helper, settings, signal, onSnapshot = () => {}, onObserver = () => {} } = {}) {
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 7200) throw new Error('invalid-duration');
  const trace = new MeetingTrace({ settings });
  const start = performance.now(), at = () => Math.floor(performance.now() - start);
  let finish;
  const done = new Promise(resolve => { finish = resolve; });
  const observer = createObserver({ helper,
    onSnapshot: snapshot => { trace.accept(snapshot, at()); onSnapshot(snapshot, at()); if (trace.truncated) finish(); },
    onUnavailable: reason => trace.unavailable(reason, at()) });
  onObserver(observer);
  const timer = setTimeout(finish, seconds * 1000);
  const abort = () => finish();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) finish();
  await done;
  clearTimeout(timer); signal?.removeEventListener('abort', abort);
  await observer.stop();
  trace.unavailable('capture-stopped', at());
  return { trace: { ...trace.export(), environment: { platform: process.platform,
    osVersion: require('node:os').release(), appVersion: require('../../app/package.json').version,
    monitorProtocolVersion: 1 } }, monitor: observer.status };
}
function readTrace(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > LIMITS.bytes) throw new Error('trace-too-large');
    const buffer = Buffer.alloc(Math.min(stat.size + 1, LIMITS.bytes + 1));
    let used = 0, count;
    while (used < buffer.length && (count = fs.readSync(fd, buffer, used, buffer.length - used, null)) > 0) used += count;
    if (used > LIMITS.bytes || (used === buffer.length && fs.readSync(fd, Buffer.alloc(1), 0, 1, null) > 0)) throw new Error('trace-too-large-or-changing');
    return JSON.parse(buffer.subarray(0, used).toString('utf8'));
  } finally { fs.closeSync(fd); }
}
function encoded(value) {
  const output = JSON.stringify(value) + '\n';
  if (Buffer.byteLength(output) > LIMITS.bytes) throw new Error('trace-too-large');
  return output;
}
function writeNew(file, value) {
  fs.writeFileSync(path.resolve(file), encoded(value), { flag: 'wx', mode: 0o600 });
}
async function main(args = process.argv.slice(2)) {
  const [command, ...rest] = args;
  const options = {};
  for (let i = 0; i < rest.length; i += 2) {
    if (!['--out', '--input', '--seconds', '--helper'].includes(rest[i]) || !rest[i + 1] || Object.hasOwn(options, rest[i])) throw new Error('invalid-options');
    options[rest[i]] = rest[i + 1];
  }
  if (command === 'capture' && options['--out'] && !options['--input']) {
    const seconds = options['--seconds'] === undefined ? 180 : Number(options['--seconds']);
    if (!Number.isInteger(seconds) || seconds < 1 || seconds > 7200) throw new Error('invalid-duration');
    const helper = options['--helper'] || helperPath();
    if (process.platform !== 'win32' || !fs.statSync(helper).isFile()) throw new Error('windows-helper-required');
    // Check destination permissions/collisions BEFORE a user starts a call.
    const outputPath = path.resolve(options['--out']);
    const destination = fs.openSync(outputPath, 'wx', 0o600);
    let written = false;
    const controller = new AbortController(), stop = () => controller.abort();
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
    try {
      let announced = false;
      const result = await captureTrace({ seconds, helper, signal: controller.signal,
        onSnapshot: () => { if (!announced) { announced = true; process.stdout.write('{"capturing":true,"recordingPossible":false}\n'); } } });
      fs.writeFileSync(destination, encoded(result.trace)); fs.fsyncSync(destination);
      written = true;
      process.stdout.write(JSON.stringify({ saved: true, frames: result.trace.frames.length, truncated: result.trace.truncated,
        recordingPossible: false, monitor: result.monitor }) + '\n');
      return result.trace.truncated || !result.trace.frames.some(f => f.type === 'snapshot' && f.snapshot.healthy) ? 2 : 0;
    } finally {
      fs.closeSync(destination);
      if (!written) fs.unlinkSync(outputPath);
      process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop);
    }
  }
  if (command === 'replay' && options['--input'] && !options['--helper'] && !options['--seconds']) {
    const result = replayTrace(readTrace(options['--input']));
    if (options['--out']) writeNew(options['--out'], result);
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return result.matchesRecordedDecisions ? 0 : 2;
  }
  throw new Error('Usage: capture --out new-trace.json [--seconds 180] | replay --input trace.json [--out new-result.json]');
}
if (require.main === module) main().then(code => { process.exitCode = code; }).catch(() => {
  process.stderr.write('Diagnostic operation failed: check options, file availability, trace integrity and Windows helper availability.\n'); process.exitCode = 1;
});
module.exports = { createObserver, captureTrace, readTrace, writeNew, helperPath, main };
