'use strict';

// The PID file of the `ollama serve` that this app started (#658).
//
// Electron and the Python backend both write it when they start Ollama, and the
// quit handler stops that process. It lives in the user-data directory, not in
// the backend bundle: every instance that runs from one bundle (the user's own
// Steno and an e2e run against the installed app) used to share one file, so
// quitting one could stop the other's Ollama.
//
// The file holds the PID on its first line and the binary that was started on
// the second. The quit handler stops the PID only while it is still a process
// of that binary, so a file left by a crash, whose PID the OS has since given to
// another program, stops nothing.

const PID_FILE_NAME = 'ollama.pid';

function ollamaPidFile(path, userDataDir) {
  return path.join(userDataDir, PID_FILE_NAME);
}

function writeOllamaPid({ fs, path, userDataDir, pid, binaryPath }) {
  try {
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(ollamaPidFile(path, userDataDir), `${pid}\n${binaryPath}\n`);
  } catch (_) {}
}

function readOllamaPid(fs, file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (_) {
    return null;
  }
  const [pidLine = '', binaryLine = ''] = text.split(/\r?\n/);
  const pid = parseInt(pidLine.trim(), 10);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  return { pid, binaryPath: binaryLine.trim() };
}

// The command line of a running process, or null when it is not running or
// cannot be read.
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
        { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 },
      );
      return out.trim() || null;
    }
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'command='], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    });
    return out.trim() || null;
  } catch (_) {
    return null;
  }
}

function isOllamaServeOf(commandLine, binaryPath, platform) {
  if (!commandLine || !binaryPath) return false;
  const fold = (text) => (platform === 'win32' ? text.toLowerCase() : text);
  const command = fold(commandLine);
  return command.includes(fold(binaryPath)) && /(^|\s|")serve(\s|"|$)/.test(command);
}

// Read and remove the PID file, and return the PID to stop, or null when the
// file is missing or no longer names an `ollama serve` of the binary it records.
function takeOwnedOllamaPid({ fs, path, userDataDir, platform, execFileSync }) {
  const file = ollamaPidFile(path, userDataDir);
  const entry = readOllamaPid(fs, file);
  try {
    fs.unlinkSync(file);
  } catch (_) {}
  if (!entry) return null;
  const commandLine = processCommandLine(entry.pid, { platform, fs, execFileSync });
  return isOllamaServeOf(commandLine, entry.binaryPath, platform) ? entry.pid : null;
}

module.exports = {
  ollamaPidFile,
  writeOllamaPid,
  readOllamaPid,
  processCommandLine,
  isOllamaServeOf,
  takeOwnedOllamaPid,
};
