'use strict';

// The PID file of the `ollama serve` that this app started (#658).
//
// Electron and the Python backend both write it when they start Ollama, and the
// quit handler stops that process. It lives in the user-data directory, not in
// the backend bundle: every instance that runs from one bundle (the user's own
// Steno and an e2e run against the installed app) used to share one file, so
// quitting one could stop the other's Ollama.
//
// The file holds three lines: the PID, the binary that was started, and the
// process start time as the OS reports it (empty when it could not be read).
// The quit handler stops the PID only while it is still `<binary> serve` with
// the recorded start time; a file without a start time stops nothing. A file
// left by a crash, whose PID the OS has since given to another program, or to
// another Steno's Ollama from the same bundle, stops nothing.
//
// src/ollama_manager.py writes the same format and reads the start time from
// the same OS source per platform, so the two strings compare equal.

const { withoutBackendCredentials } = require('./backend-cli');

const PID_FILE_NAME = 'ollama.pid';

// ps and powershell.exe get the environment without the backend credentials.
function probeEnv(extra = {}) {
  return { ...withoutBackendCredentials(process.env), ...extra };
}

function ollamaPidFile(path, userDataDir) {
  return path.join(userDataDir, PID_FILE_NAME);
}

function readFirstLine(text) {
  return String(text || '').split(/\r?\n/)[0].trim();
}

// The start time of a process as a string that only compares by equality, or
// '' when it cannot be read. Linux: field 22 of /proc/<pid>/stat (clock ticks
// since boot). macOS: `ps -o lstart=`. Windows: CreationDate as a FILETIME.
function processStartTime(pid, { platform, fs, execFileSync }) {
  try {
    if (platform === 'linux') {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      // The command name (field 2) is in parentheses and may contain spaces.
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      return fields[19] || '';
    }
    if (platform === 'win32') {
      return readFirstLine(
        execFileSync(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CreationDate.ToFileTimeUtc()`,
          ],
          { encoding: 'utf8', env: probeEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 },
        ),
      );
    }
    return readFirstLine(
      execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
        encoding: 'utf8',
        env: probeEnv({ LC_ALL: 'C', TZ: 'UTC' }),
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 5000,
      }),
    );
  } catch (_) {
    return '';
  }
}

// The command line of a running process, or null when it is not running or
// cannot be read. On Linux the arguments are joined with single spaces.
function processCommandLine(pid, { platform, fs, execFileSync }) {
  try {
    if (platform === 'linux') {
      return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').join(' ').trim() || null;
    }
    if (platform === 'win32') {
      const out = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`,
        ],
        { encoding: 'utf8', env: probeEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 },
      );
      return out.trim() || null;
    }
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      env: probeEnv(),
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    });
    return out.trim() || null;
  } catch (_) {
    return null;
  }
}

function writeOllamaPid({ fs, path, userDataDir, pid, binaryPath, platform, execFileSync }) {
  if (!pid) return;
  try {
    const startTime = processStartTime(pid, { platform, fs, execFileSync });
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(ollamaPidFile(path, userDataDir), `${pid}\n${binaryPath}\n${startTime}\n`, 'utf8');
  } catch (_) {}
}

function readOllamaPid(fs, file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (_) {
    return null;
  }
  const [pidLine = '', binaryLine = '', startLine = ''] = text.split(/\r?\n/);
  const pidText = pidLine.trim();
  if (!/^\d+$/.test(pidText)) return null;
  const pid = Number(pidText);
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  return { pid, binaryPath: binaryLine.trim(), startTime: startLine.trim() };
}

// True when the command line is exactly the recorded binary with `serve` as its
// first argument. The binary may be quoted on Windows, where paths are compared
// without case.
function isOllamaServeOf(commandLine, binaryPath, platform) {
  if (!commandLine || !binaryPath) return false;
  const fold = (text) => (platform === 'win32' ? text.toLowerCase() : text);
  const command = fold(commandLine.trim());
  const binary = fold(binaryPath);
  let rest;
  if (command.startsWith(`"${binary}"`)) {
    rest = command.slice(binary.length + 2);
  } else if (command.startsWith(binary)) {
    rest = command.slice(binary.length);
  } else {
    return false;
  }
  if (!/^\s/.test(rest)) return false;
  return /^serve(\s|$)/.test(rest.trimStart());
}

// The command line and start time of a running process. On Windows both come
// from one powershell.exe call, since each start costs about a second at quit,
// and the output is forced to UTF-8: Windows PowerShell otherwise writes the
// OEM code page, so a path such as C:\Users\Zoë\... would never match.
function processIdentity(pid, probe) {
  if (probe.platform !== 'win32') {
    return { commandLine: processCommandLine(pid, probe), startTime: processStartTime(pid, probe) };
  }
  try {
    const out = probe.execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); ' +
          `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}"; ` +
          'if ($p) { $p.CreationDate.ToFileTimeUtc(); $p.CommandLine }',
      ],
      { encoding: 'utf8', env: probeEnv(), windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 },
    );
    const [startLine = '', ...rest] = out.split(/\r?\n/);
    return { commandLine: rest.join(' ').trim() || null, startTime: startLine.trim() };
  } catch (_) {
    return { commandLine: null, startTime: '' };
  }
}

// Read and remove the PID file, and return the PID to stop, or null when the
// file is missing, has no start time, or no longer names the `ollama serve`
// that it recorded.
function takeOwnedOllamaPid({ fs, path, userDataDir, platform, execFileSync }) {
  const file = ollamaPidFile(path, userDataDir);
  const entry = readOllamaPid(fs, file);
  try {
    fs.unlinkSync(file);
  } catch (_) {}
  // Without a recorded start time the command line alone cannot tell our
  // Ollama from another Steno's at a reused PID: stop nothing.
  if (!entry || !entry.startTime) return null;
  const { commandLine, startTime } = processIdentity(entry.pid, { platform, fs, execFileSync });
  if (!isOllamaServeOf(commandLine, entry.binaryPath, platform)) return null;
  if (startTime !== entry.startTime) return null;
  return entry.pid;
}

module.exports = {
  ollamaPidFile,
  writeOllamaPid,
  readOllamaPid,
  processCommandLine,
  processStartTime,
  isOllamaServeOf,
  takeOwnedOllamaPid,
};
