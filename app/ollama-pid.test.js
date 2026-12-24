'use strict';

const test = require('node:test');
const { after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const {
  ollamaPidFile,
  writeOllamaPid,
  readOllamaPid,
  isOllamaServeOf,
  takeOwnedOllamaPid,
  processCommandLine,
} = require('./ollama-pid');

const BINARY = '/Applications/Steno.app/Contents/Resources/stenoai/ollama/ollama';

const tempDirs = [];
after(() => {
  for (const dir of tempDirs) fs.rmSync(dir, { recursive: true, force: true });
});

function tempUserData() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'steno-ollama-pid-'));
  tempDirs.push(dir);
  return dir;
}

// A stand-in for execFileSync/procfs. Each PID maps to a command line, or to
// { cmd, start } when the test cares about the start time.
function fakeProcesses(table) {
  const info = (pid) => {
    const entry = table[pid];
    return typeof entry === 'string' ? { cmd: entry, start: 'START' } : entry;
  };
  return {
    fs: {
      ...fs,
      readFileSync(file, enc) {
        const cmdline = /^\/proc\/(\d+)\/cmdline$/.exec(String(file));
        const stat = /^\/proc\/(\d+)\/stat$/.exec(String(file));
        const m = cmdline || stat;
        if (m) {
          if (!(m[1] in table)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          const { cmd, start } = info(m[1]);
          if (cmdline) return cmd.split(' ').join('\0');
          const after = Array.from({ length: 19 }, (_, i) => String(i)).join(' ');
          return `${m[1]} (ollama serve) ${after} ${start} 0 0\n`;
        }
        return fs.readFileSync(file, enc);
      },
    },
    execFileSync(_cmd, args) {
      const joined = args.join(' ');
      const pid = args.find((a) => /^\d+$/.test(a)) || /ProcessId=(\d+)/.exec(joined)?.[1];
      if (!(pid in table)) throw new Error('no such process');
      const { cmd, start } = info(pid);
      if (/CreationDate/.test(joined) && /CommandLine/.test(joined)) return `${start}\r\n${cmd}\r\n`;
      return /lstart|CreationDate/.test(joined) ? `${start}\n` : `${cmd}\n`;
    },
  };
}

function write(dir, pid, procs, platform = 'darwin') {
  writeOllamaPid({ ...procs, path, userDataDir: dir, pid, binaryPath: BINARY, platform });
}

test('the PID file lives in the user-data directory', () => {
  const dir = tempUserData();
  assert.equal(ollamaPidFile(path, dir), path.join(dir, 'ollama.pid'));
});

test('writeOllamaPid records the PID, the binary and the start time, and readOllamaPid reads them back', () => {
  const dir = path.join(tempUserData(), 'not-yet-created');
  write(dir, 4242, fakeProcesses({ 4242: { cmd: `${BINARY} serve`, start: 'Fri Dec 18 07:00:00 2026' } }));
  assert.deepEqual(readOllamaPid(fs, ollamaPidFile(path, dir)), {
    pid: 4242,
    binaryPath: BINARY,
    startTime: 'Fri Dec 18 07:00:00 2026',
  });
});

test('readOllamaPid returns null for a missing or unreadable file', () => {
  const dir = tempUserData();
  assert.equal(readOllamaPid(fs, ollamaPidFile(path, dir)), null);
  for (const bad of ['not a pid\n', '1234garbage\n', '-5\n', '0\n', '12.5\n']) {
    fs.writeFileSync(ollamaPidFile(path, dir), bad);
    assert.equal(readOllamaPid(fs, ollamaPidFile(path, dir)), null, JSON.stringify(bad));
  }
});

test('isOllamaServeOf needs exactly the recorded binary with serve as its first argument', () => {
  assert.equal(isOllamaServeOf(`${BINARY} serve`, BINARY, 'darwin'), true);
  assert.equal(isOllamaServeOf(`${BINARY} serve --verbose`, BINARY, 'darwin'), true);
  assert.equal(isOllamaServeOf(`/usr/local/bin/ollama serve`, BINARY, 'darwin'), false);
  assert.equal(isOllamaServeOf(`${BINARY} run llama3`, BINARY, 'darwin'), false);
  assert.equal(isOllamaServeOf(`${BINARY} run serve`, BINARY, 'darwin'), false);
  assert.equal(isOllamaServeOf(`/usr/bin/python3 ${BINARY} serve`, BINARY, 'darwin'), false);
  assert.equal(isOllamaServeOf(`${BINARY}-old serve`, BINARY, 'darwin'), false);
  assert.equal(isOllamaServeOf(`${BINARY} served`, BINARY, 'darwin'), false);
  assert.equal(isOllamaServeOf(`${BINARY} serve`, '', 'darwin'), false);
  assert.equal(isOllamaServeOf(null, BINARY, 'darwin'), false);
});

test('isOllamaServeOf ignores case and quotes on Windows only', () => {
  const win = 'C:\\Program Files\\Steno\\resources\\stenoai\\ollama\\ollama.exe';
  assert.equal(isOllamaServeOf(`"${win.toLowerCase()}" serve`, win, 'win32'), true);
  assert.equal(isOllamaServeOf(`${BINARY.toUpperCase()} serve`, BINARY, 'darwin'), false);
});

for (const platform of ['linux', 'darwin', 'win32']) {
  test(`takeOwnedOllamaPid returns the PID of our own ollama serve (${platform})`, () => {
    const dir = tempUserData();
    const procs = fakeProcesses({ 1234: `${BINARY} serve` });
    write(dir, 1234, procs, platform);
    const pid = takeOwnedOllamaPid({ ...procs, path, userDataDir: dir, platform });
    assert.equal(pid, 1234);
    assert.equal(fs.existsSync(ollamaPidFile(path, dir)), false, 'the file is removed');
  });

  test(`takeOwnedOllamaPid spares a reused PID and removes the stale file (${platform})`, () => {
    const dir = tempUserData();
    write(dir, 1234, fakeProcesses({ 1234: `${BINARY} serve` }), platform);
    const procs = fakeProcesses({ 1234: '/usr/bin/vim notes.txt' });
    assert.equal(takeOwnedOllamaPid({ ...procs, path, userDataDir: dir, platform }), null);
    assert.equal(fs.existsSync(ollamaPidFile(path, dir)), false);
  });

  test(`takeOwnedOllamaPid returns null when the process is gone (${platform})`, () => {
    const dir = tempUserData();
    write(dir, 1234, fakeProcesses({ 1234: `${BINARY} serve` }), platform);
    const procs = fakeProcesses({});
    assert.equal(takeOwnedOllamaPid({ ...procs, path, userDataDir: dir, platform }), null);
  });

  test(`takeOwnedOllamaPid spares a reused PID that is another Steno's ollama serve (${platform})`, () => {
    const dir = tempUserData();
    write(dir, 1234, fakeProcesses({ 1234: { cmd: `${BINARY} serve`, start: 'T1' } }), platform);
    const procs = fakeProcesses({ 1234: { cmd: `${BINARY} serve`, start: 'T2' } });
    assert.equal(takeOwnedOllamaPid({ ...procs, path, userDataDir: dir, platform }), null);
  });
}

test('takeOwnedOllamaPid stops nothing when the file names no binary', () => {
  const dir = tempUserData();
  fs.writeFileSync(ollamaPidFile(path, dir), '1234\n');
  const procs = fakeProcesses({ 1234: `${BINARY} serve` });
  assert.equal(takeOwnedOllamaPid({ ...procs, path, userDataDir: dir, platform: 'darwin' }), null);
});

test('takeOwnedOllamaPid stops nothing when no start time was recorded', () => {
  const dir = tempUserData();
  fs.writeFileSync(ollamaPidFile(path, dir), `1234\n${BINARY}\n\n`);
  const procs = fakeProcesses({ 1234: `${BINARY} serve` });
  assert.equal(takeOwnedOllamaPid({ ...procs, path, userDataDir: dir, platform: 'darwin' }), null);
});

test('on Windows the quit check is one powershell.exe call with UTF-8 output', () => {
  const dir = tempUserData();
  const win = 'C:\\Users\\Zoë\\AppData\\Local\\Programs\\Steno\\resources\\stenoai\\ollama\\ollama.exe';
  const procs = fakeProcesses({ 1234: { cmd: `"${win}" serve`, start: '134000000000000000' } });
  writeOllamaPid({ ...procs, path, userDataDir: dir, pid: 1234, binaryPath: win, platform: 'win32' });
  const calls = [];
  const execFileSync = (cmd, args, opts) => {
    calls.push(args.join(' '));
    return procs.execFileSync(cmd, args, opts);
  };
  assert.equal(takeOwnedOllamaPid({ ...procs, execFileSync, path, userDataDir: dir, platform: 'win32' }), 1234);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /\[Console\]::OutputEncoding = \[System\.Text\.UTF8Encoding\]::new\(\$false\)/);
});

test('two instances with their own user-data directories never read each other\'s file', () => {
  const mine = tempUserData();
  const e2eRun = tempUserData();
  const procs = fakeProcesses({ 1111: `${BINARY} serve`, 2222: `${BINARY} serve` });
  write(mine, 1111, procs);
  write(e2eRun, 2222, procs);
  assert.equal(takeOwnedOllamaPid({ ...procs, path, userDataDir: e2eRun, platform: 'darwin' }), 2222);
  assert.equal(readOllamaPid(fs, ollamaPidFile(path, mine)).pid, 1111);
});

test('the real process reader finds a running process by its command line', { skip: process.platform === 'win32' }, async () => {
  const { processCommandLine } = require('./ollama-pid');
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)', 'serve'], { stdio: 'ignore' });
  try {
    const line = processCommandLine(child.pid, {
      platform: process.platform,
      fs,
      execFileSync: require('child_process').execFileSync,
    });
    assert.ok(line && line.includes(process.execPath), `got ${line}`);
    const { processStartTime } = require('./ollama-pid');
    const probe = { platform: process.platform, fs, execFileSync: require('child_process').execFileSync };
    const start = processStartTime(child.pid, probe);
    assert.ok(start, 'a start time is read');
    assert.equal(processStartTime(child.pid, probe), start, 'and it is stable');
  } finally {
    child.kill();
  }
});

test('the ps and powershell.exe probes never pass on an ambient credential', () => {
  const names = [
    'STENOAI_CLOUD_API_KEY',
    'stenoai_adapter_token',
    'STENOAI_OAI_API_KEY',
    'STENOAI_OAI_API_ORIGIN',
    'STENOAI_OAI_API_URL',
  ];
  const prior = Object.fromEntries(names.map((name) => [name, process.env[name]]));
  try {
    for (const name of names) process.env[name] = `ambient-secret-${name}`;
    for (const platform of ['darwin', 'win32']) {
      const dir = tempUserData();
      const procs = fakeProcesses({ 1234: { cmd: `${BINARY} serve`, start: 'START' } });
      const envs = [];
      const execFileSync = (cmd, args, opts) => {
        envs.push([cmd, opts && opts.env]);
        return procs.execFileSync(cmd, args, opts);
      };
      writeOllamaPid({ ...procs, execFileSync, path, userDataDir: dir, pid: 1234, binaryPath: BINARY, platform });
      takeOwnedOllamaPid({ ...procs, execFileSync, path, userDataDir: dir, platform });
      // On Windows the quit check reads both values in one call, so the
      // separate command-line probe is called directly.
      processCommandLine(1234, { ...procs, execFileSync, platform });
      assert.ok(envs.length > 0);
      for (const [cmd, env] of envs) {
        assert.ok(env, `${platform} ${cmd} inherits the whole environment`);
        const leaked = Object.keys(env).filter((name) =>
          names.map((n) => n.toUpperCase()).includes(name.toUpperCase()));
        assert.deepEqual(leaked, [], `${platform} ${cmd}`);
      }
    }
  } finally {
    for (const name of names) {
      if (prior[name] === undefined) delete process.env[name];
      else process.env[name] = prior[name];
    }
  }
});
