'use strict';

const { test, mock, afterEach } = require('node:test');
const assert = require('node:assert');
const path = require('path');

// backend-cli.js destructures child_process.spawn at load time, so stub it
// BEFORE the first require. killProcessTree reads child_process.execFileSync at
// call time, so that can be stubbed per-test.
const cp = require('child_process');
const realSpawn = cp.spawn;
let spawnCalls = [];
let stubChild = { fake: true };
cp.spawn = (...args) => { spawnCalls.push(args); return stubChild; };

const {
  spawn,
  killProcessTree,
  createBackendCli,
  withoutBackendCredentials,
  readProcessTable,
} = require('./backend-cli');

afterEach(() => {
  spawnCalls = [];
  stubChild = { fake: true };
  mock.restoreAll();
  mock.timers.reset();
});

// A controllable child-process double: runPythonScript registers stdout/stderr/
// process handlers synchronously, so a test can drive them after the call.
function fakeChild() {
  const bags = { stdout: {}, stderr: {}, proc: {} };
  const sink = (bag) => ({ on: (evt, cb) => { bag[evt] = cb; } });
  return {
    stdout: sink(bags.stdout),
    stderr: sink(bags.stderr),
    on: (evt, cb) => { bags.proc[evt] = cb; },
    emit: (which, evt, arg) => { const h = bags[which][evt]; if (h) h(arg); },
  };
}

function recordingDeps(extra = {}) {
  const rec = { debug: [], forwarded: [], attached: [] };
  const deps = {
    app: { isPackaged: false },
    sendDebugLog: (m) => rec.debug.push(m),
    sanitizeArgsForLog: () => 'SANITIZED',
    attachProcessingStderr: (proc, label) => rec.attached.push({ proc, label }),
    forwardDiagnosticStdout: (line, source) => rec.forwarded.push({ line, source }),
    ...extra,
  };
  return { rec, run: createBackendCli(deps).runPythonScript };
}

// ---- spawn wrapper -------------------------------------------------------

test('spawn defaults windowsHide:true and PYTHONUNBUFFERED:1 for the (command, args[]) form', () => {
  spawn('backend', ['a', 'b']);
  assert.deepStrictEqual(spawnCalls[0][0], 'backend');
  assert.deepStrictEqual(spawnCalls[0][1], ['a', 'b']);
  assert.strictEqual(spawnCalls[0][2].windowsHide, true);
  assert.strictEqual(spawnCalls[0][2].env.PYTHONUNBUFFERED, '1');
});

test('spawn lets a caller override windowsHide, and merges (not replaces) env', () => {
  spawn('backend', ['a'], { windowsHide: false, cwd: '/x', env: { FOO: 'bar' } });
  const opts = spawnCalls[0][2];
  assert.strictEqual(opts.windowsHide, false);
  assert.strictEqual(opts.cwd, '/x');
  assert.strictEqual(opts.env.FOO, 'bar');
  assert.strictEqual(opts.env.PYTHONUNBUFFERED, '1');
});

test('spawn lets a caller override PYTHONUNBUFFERED itself', () => {
  spawn('backend', ['a'], { env: { PYTHONUNBUFFERED: '0' } });
  assert.strictEqual(spawnCalls[0][2].env.PYTHONUNBUFFERED, '0');
});

test('case-insensitive stripping matches Windows environment semantics', () => {
  const variants = [
    'STENOAI_OAI_API_KEY',
    'STENOAI_OAI_API_ORIGIN',
    'STENOAI_OAI_API_URL',
    'stenoai_oai_api_key',
    'StEnOaI_OaI_ApI_KeY',
  ];
  const prior = Object.fromEntries(variants.map((name) => [name, process.env[name]]));
  try {
    for (const name of variants) process.env[name] = `ambient-secret-${name}`;

    spawn('backend', ['status']);
    const inherited = spawnCalls[0][2].env;
    assert.strictEqual(
      Object.keys(inherited).some((name) => name.toUpperCase() === 'STENOAI_OAI_API_KEY'),
      false,
    );
    assert.strictEqual(
      Object.keys(inherited).some((name) => name.toUpperCase() === 'STENOAI_OAI_API_URL'),
      false,
    );

    spawn('backend', ['process-streaming'], { env: { STENOAI_OAI_API_KEY: 'explicit-secret' } });
    assert.strictEqual(spawnCalls[1][2].env.STENOAI_OAI_API_KEY, 'explicit-secret');
  } finally {
    for (const name of variants) {
      if (prior[name] === undefined) delete process.env[name];
      else process.env[name] = prior[name];
    }
  }
});

test('environment helper strips lower and mixed-case keys without mutating input', () => {
  const input = {
    PATH: '/bin',
    stenoai_oai_api_key: 'lower-secret',
    StEnOaI_OaI_ApI_KeY: 'mixed-secret',
    stenoai_oai_api_origin: 'https://provider.example',
    StEnOaI_OaI_ApI_Url: 'https://provider.example/v1',
  };
  assert.deepStrictEqual(withoutBackendCredentials(input), { PATH: '/bin' });
  assert.strictEqual(input.stenoai_oai_api_key, 'lower-secret');
  assert.strictEqual(input.stenoai_oai_api_origin, 'https://provider.example');
  assert.strictEqual(input.StEnOaI_OaI_ApI_Url, 'https://provider.example/v1');
});

test('the cloud summariser key and the org adapter token are stripped too', () => {
  const input = {
    PATH: '/bin',
    STENOAI_CLOUD_API_KEY: 'cloud-secret',
    stenoai_adapter_token: 'adapter-jwt',
    STENOAI_ADAPTER_URL: 'https://adapter.example',
  };
  assert.deepStrictEqual(withoutBackendCredentials(input), {
    PATH: '/bin',
    STENOAI_ADAPTER_URL: 'https://adapter.example',
  });
});

test('spawn never passes an ambient cloud key or adapter token to a child', () => {
  const names = ['STENOAI_CLOUD_API_KEY', 'StEnOaI_AdApTeR_ToKeN'];
  const prior = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    for (const name of names) process.env[name] = `ambient-secret-${name}`;
    // ollama serve is started through this wrapper with its own env.
    spawn('ollama', ['serve'], { detached: true, env: { LD_LIBRARY_PATH: '/x' } });
    const inherited = spawnCalls[0][2].env;
    const leaked = Object.keys(inherited).filter((name) =>
      ['STENOAI_CLOUD_API_KEY', 'STENOAI_ADAPTER_TOKEN'].includes(name.toUpperCase()));
    assert.deepStrictEqual(leaked, []);
    assert.strictEqual(inherited.LD_LIBRARY_PATH, '/x');

    spawn('backend', ['summarize'], { env: { STENOAI_CLOUD_API_KEY: 'explicit-secret' } });
    assert.strictEqual(spawnCalls[1][2].env.STENOAI_CLOUD_API_KEY, 'explicit-secret');
  } finally {
    for (const name of names) {
      if (prior[name] === undefined) delete process.env[name];
      else process.env[name] = prior[name];
    }
  }
});

test('spawn handles the 2-arg (command, options) form', () => {
  spawn('backend', { cwd: '/y' });
  // Collapsed to the options-object overload; windowsHide defaulted in.
  const opts = spawnCalls[0][1];
  assert.strictEqual(opts.windowsHide, true);
  assert.strictEqual(opts.cwd, '/y');
  assert.strictEqual(opts.env.PYTHONUNBUFFERED, '1');
});

test('spawn defaults options when args is null/undefined', () => {
  spawn('backend');
  assert.deepStrictEqual(spawnCalls[0][1], undefined);
  assert.strictEqual(spawnCalls[0][2].windowsHide, true);
  assert.strictEqual(spawnCalls[0][2].env.PYTHONUNBUFFERED, '1');
});

// ---- killProcessTree -----------------------------------------------------

test('killProcessTree is a no-op for a falsy pid', () => {
  const killMock = mock.method(process, 'kill', () => {});
  killProcessTree(0);
  killProcessTree(null);
  killProcessTree(undefined);
  assert.strictEqual(killMock.mock.callCount(), 0);
});

test('taskkill and the ps process-table read never pass on an ambient credential', () => {
  const origPlatform = process.platform;
  const prior = process.env.STENOAI_ADAPTER_TOKEN;
  try {
    process.env.STENOAI_ADAPTER_TOKEN = 'ambient-secret';
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const execMock = mock.method(cp, 'execFileSync', () => {});
    killProcessTree(777);
    const killEnv = execMock.mock.calls[0].arguments[2].env;
    assert.ok(killEnv, 'taskkill inherits the whole environment');
    assert.strictEqual(killEnv.STENOAI_ADAPTER_TOKEN, undefined);

    let psOpts = null;
    readProcessTable({
      platform: 'darwin',
      exec: (_cmd, _args, opts) => { psOpts = opts; return '1 0 S\n'; },
    });
    assert.ok(psOpts.env, 'ps inherits the whole environment');
    assert.strictEqual(psOpts.env.STENOAI_ADAPTER_TOKEN, undefined);
  } finally {
    Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true });
    if (prior === undefined) delete process.env.STENOAI_ADAPTER_TOKEN;
    else process.env.STENOAI_ADAPTER_TOKEN = prior;
  }
});

test('killProcessTree escalates SIGTERM -> SIGKILL on POSIX', () => {
  if (process.platform === 'win32') return; // POSIX-only branch
  const killMock = mock.method(process, 'kill', () => {});
  mock.timers.enable({ apis: ['setTimeout'] });
  killProcessTree(4242);
  // Immediate SIGTERM.
  assert.strictEqual(killMock.mock.callCount(), 1);
  assert.deepStrictEqual(killMock.mock.calls[0].arguments, [4242, 'SIGTERM']);
  // SIGKILL only after the 1s escalation timer.
  mock.timers.tick(1000);
  assert.strictEqual(killMock.mock.callCount(), 2);
  assert.deepStrictEqual(killMock.mock.calls[1].arguments, [4242, 'SIGKILL']);
});

test('killProcessTree tree-kills via taskkill on win32', () => {
  const origPlatform = process.platform;
  try {
    // Inside the try so any throw during setup still hits the finally restore.
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const execMock = mock.method(cp, 'execFileSync', () => {});
    killProcessTree(777);
    assert.strictEqual(execMock.mock.callCount(), 1);
    const [bin, argv, opts] = execMock.mock.calls[0].arguments;
    assert.strictEqual(bin, 'taskkill');
    assert.deepStrictEqual(argv, ['/PID', '777', '/T', '/F']);
    assert.strictEqual(opts.windowsHide, true);
  } finally {
    Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true });
  }
});

// ---- createBackendCli: packaging-aware paths -----------------------------

test('getBackendPath/getBackendCwd resolve the dev build via injected app', () => {
  const { getBackendPath, getBackendCwd } = createBackendCli({ app: { isPackaged: false } });
  const exe = process.platform === 'win32' ? 'stenoai.exe' : 'stenoai';
  // __dirname is app/, so dev paths point at <repo>/dist/stenoai/*.
  assert.strictEqual(getBackendPath(), path.join(__dirname, '..', 'dist', 'stenoai', exe));
  assert.strictEqual(getBackendCwd(), path.join(__dirname, '..', 'dist', 'stenoai'));
});

test('getBackendPath/getBackendCwd resolve the packaged resources dir', () => {
  const origRes = process.resourcesPath;
  try {
    // Inside the try so any throw during setup still hits the finally restore.
    Object.defineProperty(process, 'resourcesPath', { value: '/Apps/Steno.app/Contents/Resources', configurable: true });
    const exe = process.platform === 'win32' ? 'stenoai.exe' : 'stenoai';
    const { getBackendPath, getBackendCwd } = createBackendCli({ app: { isPackaged: true } });
    assert.strictEqual(getBackendPath(), path.join('/Apps/Steno.app/Contents/Resources', 'stenoai', exe));
    assert.strictEqual(getBackendCwd(), path.join('/Apps/Steno.app/Contents/Resources', 'stenoai'));
  } finally {
    Object.defineProperty(process, 'resourcesPath', { value: origRes, configurable: true });
  }
});

// ---- createBackendCli: runPythonScript behavior -------------------------

test('runPythonScript (non-silent) sanitizes the echoed argv and streams output', async () => {
  stubChild = fakeChild();
  const { rec, run } = recordingDeps();
  const consoleLog = mock.method(console, 'log', () => {});
  const secretUrl = 'https://provider.example/v1?sig=secret-value';
  const p = run('simple_recorder.py', ['create-folder', secretUrl], false);
  // The spawned argv is untouched; only the LOGGED echo is sanitized.
  assert.deepStrictEqual(spawnCalls[0][1], ['create-folder', secretUrl]);
  assert.ok(rec.debug.includes('$ stenoai SANITIZED'));
  assert.strictEqual(consoleLog.mock.callCount(), 1);
  const consoleOutput = consoleLog.mock.calls[0].arguments.join(' ');
  assert.match(consoleOutput, /SANITIZED/);
  assert.doesNotMatch(consoleOutput, /secret-value|provider\.example/);
  // No extraEnv -> spawn()'s own PYTHONUNBUFFERED default is all that's set.
  assert.strictEqual(spawnCalls[0][2].env.PYTHONUNBUFFERED, '1');

  stubChild.emit('stdout', 'data', Buffer.from('one\ntwo'));
  assert.deepStrictEqual(rec.forwarded, [
    { line: 'one', source: 'backend' },
    { line: 'two', source: 'backend' },
  ]);
  stubChild.emit('stderr', 'data', Buffer.from('bad\n'));
  assert.ok(rec.debug.includes('STDERR: bad'));

  stubChild.emit('proc', 'close', 0);
  assert.ok(rec.debug.includes('Command completed with exit code: 0'));
  assert.strictEqual(await p, 'one\ntwo');
});

test('a packaged app keeps backend stdout (note lists, answers) off the console', async (t) => {
  const resourcesPath = process.resourcesPath;
  Object.defineProperty(process, 'resourcesPath', { value: '/opt/steno/resources', configurable: true });
  t.after(() => Object.defineProperty(process, 'resourcesPath', { value: resourcesPath, configurable: true }));
  for (const isPackaged of [true, false]) {
    stubChild = fakeChild();
    const { run } = recordingDeps({ app: { isPackaged } });
    const consoleLog = mock.method(console, 'log', () => {});
    const p = run('simple_recorder.py', ['list-meetings'], false);
    stubChild.emit('stdout', 'data', Buffer.from('{"meetings":[{"title":"Salary talk"}]}'));
    stubChild.emit('proc', 'close', 0);
    await p;
    const logged = consoleLog.mock.calls.map((c) => c.arguments.join(' ')).join('\n');
    if (isPackaged) assert.doesNotMatch(logged, /Salary talk/);
    else assert.match(logged, /Salary talk/, 'a development build still echoes it');
    consoleLog.mock.restore();
  }
});

test('runPythonScript (silent) suppresses all debug-panel logging', async () => {
  stubChild = fakeChild();
  const { rec, run } = recordingDeps();
  const p = run('simple_recorder.py', ['status'], true);
  stubChild.emit('stdout', 'data', Buffer.from('quiet'));
  stubChild.emit('stderr', 'data', Buffer.from('noise\n'));
  stubChild.emit('proc', 'close', 0);
  assert.deepStrictEqual(rec.debug, []);
  assert.deepStrictEqual(rec.forwarded, []);
  assert.strictEqual(await p, 'quiet');
});

test('runPythonScript merges extraEnv over the parent environment', async () => {
  stubChild = fakeChild();
  const { run } = recordingDeps();
  const p = run('simple_recorder.py', ['x'], true, { STENO_TEST_FLAG: 'on' });
  const env = spawnCalls[0][2].env;
  assert.strictEqual(env.STENO_TEST_FLAG, 'on');
  assert.strictEqual(env.PATH, process.env.PATH); // parent env preserved
  stubChild.emit('proc', 'close', 0);
  await p;
});

test('runPythonScript attaches persistent stderr capture only when a logLabel is given', async () => {
  stubChild = fakeChild();
  const withLabel = recordingDeps();
  const p1 = withLabel.run('simple_recorder.py', ['x'], true, {}, 'process-streaming');
  assert.strictEqual(withLabel.rec.attached.length, 1);
  assert.strictEqual(withLabel.rec.attached[0].label, 'process-streaming');
  stubChild.emit('proc', 'close', 0);
  await p1;

  stubChild = fakeChild();
  const noLabel = recordingDeps();
  const p2 = noLabel.run('simple_recorder.py', ['x'], true);
  assert.strictEqual(noLabel.rec.attached.length, 0);
  stubChild.emit('proc', 'close', 0);
  await p2;
});

test('runPythonScript rejects with the stderr text on a non-zero exit', async () => {
  stubChild = fakeChild();
  const { run } = recordingDeps();
  const p = run('simple_recorder.py', ['x'], true);
  stubChild.emit('stderr', 'data', Buffer.from('boom happened'));
  stubChild.emit('proc', 'close', 3);
  await assert.rejects(p, /code 3: boom happened/);
});

test('runPythonScript rejects and logs on a spawn error event', async () => {
  stubChild = fakeChild();
  const { rec, run } = recordingDeps();
  const p = run('simple_recorder.py', ['x'], false);
  stubChild.emit('proc', 'error', new Error('ENOENT'));
  await assert.rejects(p, /ENOENT/);
  assert.ok(rec.debug.includes('Command error: ENOENT'));
});

// Restore the real child_process.spawn once this file's tests are done.
test('the live transcribe-stream sidecar gets no cloud key or adapter token', () => {
  // transcribe-stream is local Parakeet + VAD only (main.js spawns it only for
  // the parakeet engine), yet it runs for the whole recording. A source check,
  // because spawnLiveTranscribe lives inside the Electron main process.
  const fs = require('fs');
  const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
  const start = source.indexOf('function spawnLiveTranscribe(');
  const call = source.indexOf("spawn(getBackendPath(), ['transcribe-stream']", start);
  // Through the end of the spawn call, so its options object is checked too.
  const end = source.indexOf('liveTranscribeSessionName = sessionName;', call);
  assert.ok(start >= 0 && call > start && end > call, 'spawnLiveTranscribe or its spawn call moved');
  const setup = source.slice(start, end);
  assert.doesNotMatch(setup, /getAiEnv\(/);
  assert.doesNotMatch(setup, /getTranscriptionEnv\(/);
  assert.doesNotMatch(setup, /process\.env/);
  assert.match(setup, /const env = getBackendEnv\(\);/);
  assert.match(source.slice(call, end), /^\s*env,$/m);
});

test('the Linux tray probe runs gdbus without the backend credentials', () => {
  // Source check, as above: linuxTrayCanShowSteno lives in the main process.
  const fs = require('fs');
  const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
  const start = source.indexOf('function linuxTrayCanShowSteno(');
  const call = source.indexOf("spawnSync('gdbus'", start);
  const end = source.indexOf('});', call);
  assert.ok(start >= 0 && call > start && end > call, 'linuxTrayCanShowSteno or its gdbus call moved');
  assert.match(source.slice(call, end), /env: withoutBackendCredentials\(process\.env\),/);
});

test('teardown: restore child_process.spawn', () => {
  cp.spawn = realSpawn;
});

test('runPythonScript ends a command that does not answer within its limit', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const signals = [];
  stubChild = Object.assign(fakeChild(), { kill: (signal) => signals.push(signal) });
  const { run } = recordingDeps();
  const result = run('x', ['get-system-audio'], true, {}, null, 15_000);
  mock.timers.tick(14_999);
  assert.deepStrictEqual(signals, []);
  mock.timers.tick(1);
  assert.deepStrictEqual(signals, ['SIGKILL']);
  // The caller goes on once the process is gone, not before.
  let settled = false;
  result.catch(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.strictEqual(settled, false);
  stubChild.emit('proc', 'close', null);
  // Marked, so callers can tell a timeout from a failure (connection tests).
  await assert.rejects(result, (e) => /did not answer within 15000 ms/.test(e.message) && e.timedOut === true);
});

test('runPythonScript does not wait for ever for a killed command that does not go', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  stubChild = Object.assign(fakeChild(), { kill() {} });
  const { run } = recordingDeps();
  const result = run('x', [], true, {}, null, 15_000);
  mock.timers.tick(15_000);
  mock.timers.tick(2_000);
  await assert.rejects(result, /did not answer within 15000 ms/);
});

test('runPythonScript leaves a command alone that answered in time', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const signals = [];
  stubChild = Object.assign(fakeChild(), { kill: (signal) => signals.push(signal) });
  const { run } = recordingDeps();
  const result = run('x', [], true, {}, null, 15_000);
  stubChild.emit('stdout', 'data', '{}');
  stubChild.emit('proc', 'close', 0);
  assert.strictEqual(await result, '{}');
  mock.timers.tick(20_000);
  assert.deepStrictEqual(signals, []);
});
