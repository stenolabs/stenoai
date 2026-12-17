'use strict';

const test = require('node:test');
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
} = require('./ollama-pid');

const BINARY = '/Applications/Steno.app/Contents/Resources/stenoai/ollama/ollama';

function tempUserData() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'steno-ollama-pid-'));
}

// A stand-in for execFileSync/procfs that reports one command line per PID.
function fakeProcesses(table) {
  return {
    fs: {
      ...fs,
      readFileSync(file, enc) {
        const m = /^\/proc\/(\d+)\/cmdline$/.exec(String(file));
        if (m) {
          if (!(m[1] in table)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          return table[m[1]].split(' ').join('\0');
        }
        return fs.readFileSync(file, enc);
      },
    },
    execFileSync(_cmd, args) {
      const pid = args.find((a) => /^\d+$/.test(a)) || /ProcessId=(\d+)/.exec(args.join(' '))?.[1];
      if (!(pid in table)) throw new Error('no such process');
      return `${table[pid]}\n`;
    },
  };
}

test('the PID file lives in the user-data directory', () => {
  const dir = tempUserData();
  assert.equal(ollamaPidFile(path, dir), path.join(dir, 'ollama.pid'));
});

test('writeOllamaPid records the PID and the binary, and readOllamaPid reads both back', () => {
  const dir = path.join(tempUserData(), 'not-yet-created');
  writeOllamaPid({ fs, path, userDataDir: dir, pid: 4242, binaryPath: BINARY });
  assert.deepEqual(readOllamaPid(fs, ollamaPidFile(path, dir)), { pid: 4242, binaryPath: BINARY });
});

test('readOllamaPid returns null for a missing or unreadable file', () => {
  const dir = tempUserData();
  assert.equal(readOllamaPid(fs, ollamaPidFile(path, dir)), null);
  fs.writeFileSync(ollamaPidFile(path, dir), 'not a pid\n');
  assert.equal(readOllamaPid(fs, ollamaPidFile(path, dir)), null);
});

test('isOllamaServeOf needs the recorded binary and the serve argument', () => {
  assert.equal(isOllamaServeOf(`${BINARY} serve`, BINARY, 'darwin'), true);
  assert.equal(isOllamaServeOf(`/usr/local/bin/ollama serve`, BINARY, 'darwin'), false);
  assert.equal(isOllamaServeOf(`${BINARY} run llama3`, BINARY, 'darwin'), false);
  assert.equal(isOllamaServeOf(`/usr/bin/python3 server.py`, BINARY, 'darwin'), false);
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
    writeOllamaPid({ fs, path, userDataDir: dir, pid: 1234, binaryPath: BINARY });
    const procs = fakeProcesses({ 1234: `${BINARY} serve` });
    const pid = takeOwnedOllamaPid({ ...procs, path, userDataDir: dir, platform });
    assert.equal(pid, 1234);
    assert.equal(fs.existsSync(ollamaPidFile(path, dir)), false, 'the file is removed');
  });

  test(`takeOwnedOllamaPid spares a reused PID and removes the stale file (${platform})`, () => {
    const dir = tempUserData();
    writeOllamaPid({ fs, path, userDataDir: dir, pid: 1234, binaryPath: BINARY });
    const procs = fakeProcesses({ 1234: '/usr/bin/vim notes.txt' });
    assert.equal(takeOwnedOllamaPid({ ...procs, path, userDataDir: dir, platform }), null);
    assert.equal(fs.existsSync(ollamaPidFile(path, dir)), false);
  });

  test(`takeOwnedOllamaPid returns null when the process is gone (${platform})`, () => {
    const dir = tempUserData();
    writeOllamaPid({ fs, path, userDataDir: dir, pid: 1234, binaryPath: BINARY });
    const procs = fakeProcesses({});
    assert.equal(takeOwnedOllamaPid({ ...procs, path, userDataDir: dir, platform }), null);
  });
}

test('takeOwnedOllamaPid stops nothing when the file names no binary', () => {
  const dir = tempUserData();
  fs.writeFileSync(ollamaPidFile(path, dir), '1234\n');
  const procs = fakeProcesses({ 1234: `${BINARY} serve` });
  assert.equal(takeOwnedOllamaPid({ ...procs, path, userDataDir: dir, platform: 'darwin' }), null);
});

test('two instances with their own user-data directories never read each other\'s file', () => {
  const mine = tempUserData();
  const e2eRun = tempUserData();
  writeOllamaPid({ fs, path, userDataDir: mine, pid: 1111, binaryPath: BINARY });
  writeOllamaPid({ fs, path, userDataDir: e2eRun, pid: 2222, binaryPath: BINARY });
  const procs = fakeProcesses({ 1111: `${BINARY} serve`, 2222: `${BINARY} serve` });
  assert.equal(takeOwnedOllamaPid({ ...procs, path, userDataDir: e2eRun, platform: 'darwin' }), 2222);
  assert.deepEqual(readOllamaPid(fs, ollamaPidFile(path, mine)), { pid: 1111, binaryPath: BINARY });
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
    assert.equal(isOllamaServeOf(line, process.execPath, process.platform), true);
  } finally {
    child.kill();
  }
});
