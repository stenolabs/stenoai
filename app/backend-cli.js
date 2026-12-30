'use strict';

/**
 * Backend CLI seam — the spawn wrapper, process-tree kill, bundled-backend
 * path resolution, and the `runPythonScript` invoker that ~90 call sites in
 * main.js depend on. Carved out of app/main.js (RFC #327, Phase 0) with ZERO
 * behavior change: the code is a verbatim move; only the cross-cutting seams
 * (logging + diagnostics forwarding, and electron's `app`) are injected via
 * `createBackendCli(deps)` so main.js stays the one place that wires them.
 *
 * `spawn` and `killProcessTree` are pure (child_process + process only) and
 * exported directly for unit coverage. `getBackendPath`/`getBackendCwd`/
 * `runPythonScript` need electron's `app` and the logging seams, so they come
 * out of the factory. Importing this module does NOT require electron — `app`
 * is only touched when getBackendPath/getBackendCwd are actually called — so
 * the pure exports stay testable under `node --test`.
 */

const path = require('path');
const { spawn: _spawnRaw } = require('child_process');

// Credentials main.js injects into one backend job: the cloud ASR key and
// endpoint, the cloud summariser key and the org adapter token. Nothing may
// inherit them from the ambient environment, ollama serve included; a job
// that needs one gets it through its explicit env. Same set as
// src/subprocess_env.py.
const BACKEND_CREDENTIAL_ENV_NAMES = [
  'STENOAI_OAI_API_KEY',
  'STENOAI_OAI_API_ORIGIN',
  'STENOAI_OAI_API_URL',
  'STENOAI_CLOUD_API_KEY',
  'STENOAI_CLOUD_API_KEY_PROVIDER',
  'STENOAI_CLOUD_API_KEY_URL',
  'STENOAI_ADAPTER_TOKEN',
];

// Names compare case-insensitively, as Windows treats them.
function withoutBackendCredentials(env) {
  return Object.fromEntries(
    Object.entries(env || {}).filter(
      ([name]) => !BACKEND_CREDENTIAL_ENV_NAMES.includes(name.toUpperCase()),
    ),
  );
}

// How long a backend process that was killed after its limit may take to go.
const KILL_WAIT_MS = 2000;

// Wrap spawn so every backend / ollama launch defaults to windowsHide:true
// AND PYTHONUNBUFFERED:1.
// The PyInstaller backend (stenoai.exe) and bundled ollama.exe are console
// subsystem binaries; without windowsHide, Electron pops a visible console
// window on Windows for every recording, live-transcribe, query, and the
// long-lived `ollama serve` keeps one open for the whole session. No-op on
// macOS/Linux.
// PYTHONUNBUFFERED matters because stdout/stderr are piped (not a TTY) here,
// so Python defaults to block-buffering them -- a logger.info() call can sit
// unflushed for many minutes on a long operation (a multi-hour recording's
// ffmpeg preprocessing/diarization/transcription), making the pipeline look
// hung even while it's genuinely working, and starving the inactivity
// watchdog (TRANSCRIBE_INACTIVITY_MS) of the HEARTBEAT:/log lines it needs to
// tell real silence from buffered-but-alive. Harmless for non-Python
// binaries (ollama/ffmpeg) -- just an unused env var.
// Callers can still override either by passing an explicit windowsHide/env.
function spawn(command, args, options) {
  const unbufferedEnv = (existingEnv) => ({
    // Never inherit an ambient credential into arbitrary backend jobs or
    // ollama serve. A job that needs one passes it in its explicit env.
    ...withoutBackendCredentials(require('process').env),
    PYTHONUNBUFFERED: '1',
    ...(existingEnv || {}),
  });
  if (Array.isArray(args) || args === undefined || args === null) {
    const opts = options || {};
    return _spawnRaw(command, args, {
      windowsHide: true,
      ...opts,
      env: unbufferedEnv(opts.env),
    });
  }
  // 2-arg form: spawn(command, options) -- `args` IS the options object here.
  return _spawnRaw(command, {
    windowsHide: true,
    ...args,
    env: unbufferedEnv(args.env),
  });
}

// Terminate a process AND its child processes. On Windows `process.kill(pid)`
// only kills the named process, orphaning its children — `ollama serve` spawns
// per-model "runner" subprocesses that would leak after quit. `taskkill /T`
// walks the whole tree. On POSIX we keep the existing SIGTERM -> SIGKILL
// escalation (ollama tears its runners down on SIGTERM there). Synchronous on
// Windows (execFileSync) so it completes during the app's will-quit handler.
function killProcessTree(pid) {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      require('child_process').execFileSync(
        'taskkill',
        ['/PID', String(pid), '/T', '/F'],
        { windowsHide: true, stdio: 'ignore', env: withoutBackendCredentials(process.env) },
      );
    } catch (_) {}
    return;
  }
  try { process.kill(pid, 'SIGTERM'); } catch (_) {}
  setTimeout(() => {
    try { process.kill(pid, 'SIGKILL'); } catch (_) {}
  }, 1000);
}

// The process table as pid -> { ppid, state } (state: the first letter of
// ps/proc's state, T = stopped), or null when it cannot be read.
// Linux reads /proc, which needs no helper binary (a Flatpak sandbox has no
// pgrep or ps); elsewhere, or if /proc is unreadable, `ps -A -o pid=,ppid=`,
// bounded so a hung ps cannot hold up the quit. Without a table the caller
// can stop only the named process; that is said once, not on every quit.
const PS_TIMEOUT_MS = 2000;
const tableReadState = { warned: false };

function readProcTable(procRoot) {
  const fs = require('fs');
  const table = new Map();
  for (const entry of fs.readdirSync(procRoot)) {
    if (!/^\d+$/.test(entry)) continue;
    let stat;
    try {
      stat = fs.readFileSync(path.join(procRoot, entry, 'stat'), 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT' || err.code === 'ESRCH') continue; // gone since the listing
      throw err; // unreadable: let ps try
    }
    // "pid (comm) state ppid ...": comm may hold spaces and parentheses.
    const [state, ppid] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (Number.isInteger(Number(ppid))) table.set(Number(entry), { ppid: Number(ppid), state: state || '' });
  }
  return table;
}

function readProcessTable({
  platform = process.platform,
  procRoot = '/proc',
  exec = (cmd, args, opts) => require('child_process').execFileSync(cmd, args, opts),
  warn = (msg) => console.warn(msg),
  state = tableReadState,
} = {}) {
  const errors = [];
  if (platform === 'linux') {
    try {
      return readProcTable(procRoot);
    } catch (err) {
      errors.push(`${procRoot}: ${err.code || err.message}`);
    }
  }
  try {
    const out = exec('ps', ['-A', '-o', 'pid=,ppid=,stat='], {
      encoding: 'utf8',
      env: withoutBackendCredentials(process.env),
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: PS_TIMEOUT_MS,
      killSignal: 'SIGKILL',
      maxBuffer: 16 * 1024 * 1024,
    });
    const table = new Map();
    for (const line of String(out).split('\n')) {
      const [pid, ppid, state] = line.trim().split(/\s+/);
      if (Number(pid) > 0 && Number.isInteger(Number(ppid))) {
        table.set(Number(pid), { ppid: Number(ppid), state: (state || '').charAt(0) });
      }
    }
    return table;
  } catch (err) {
    errors.push(`ps: ${err.code || err.message}`);
  }
  if (!state.warned) {
    state.warned = true;
    warn(`[quit] cannot read the process table (${errors.join('; ')}); stopping backend jobs without their helpers`);
  }
  return null;
}

// Stop a process and everything it started, synchronously, for the quit
// path. killProcessTree's POSIX escalation (SIGTERM, SIGKILL a second later)
// never reaches its second step once the app has exited, and it signals only
// the named process: a backend job's own helpers (ffmpeg, the diarize
// sidecar) would run on. Windows: taskkill /T already walks the tree.
//
// The tree is frozen before it is killed: the root is stopped (SIGSTOP),
// then each child found under a stopped parent, until a pass finds nothing
// new and every process found has really stopped (SIGSTOP is delivered
// asynchronously: a fork under way still completes), confirmed by one more
// pass. A stopped process cannot start another, so a helper started while
// the tree is read is still found, and nothing is killed before the whole
// tree is known (a killed parent's children would be reparented and lost to
// the walk). Parents are found by pid, not process group, so a helper in its
// own session (the diarize sidecar) is included. Then everything gets
// SIGKILL, which also ends a stopped process. Bounded: after 50 passes it
// kills what it has. A child that could not be stopped (already gone) is
// left out, so a reused pid is never killed. Not covered: a helper whose
// parent exited before it was found (a double fork) has left the tree.
const pauseBriefly = () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2);

function killProcessTreeNow(pid, {
  readTable = readProcessTable,
  kill = (target, sig) => process.kill(target, sig),
  pause = pauseBriefly,
} = {}) {
  if (!pid) return;
  if (process.platform === 'win32') {
    killProcessTree(pid);
    return;
  }
  const signal = (target, sig) => {
    try { kill(target, sig); return true; } catch (_) { return false; }
  };
  const tree = [pid];
  if (signal(pid, 'SIGSTOP')) {
    const known = new Set(tree);
    let settled = false;
    for (let pass = 0; pass < 50; pass++) {
      const table = readTable();
      if (!table) break;
      let grew = false;
      for (const [child, { ppid }] of table) {
        if (known.has(ppid) && !known.has(child) && signal(child, 'SIGSTOP')) {
          known.add(child);
          tree.push(child);
          grew = true;
        }
      }
      // Gone (no entry) and zombies count as stopped.
      const running = tree.some((p) => table.has(p) && !'TtZX'.includes(table.get(p).state || 'R'));
      // A table is read process by process, so a fork can land between
      // reading a parent's children and seeing it stopped: the walk ends on
      // the second quiet pass with everything stopped, not the first.
      if (!grew && !running) {
        if (settled) break;
        settled = true;
        continue;
      }
      settled = false;
      if (!grew) pause();
    }
  }
  for (const target of tree.reverse()) signal(target, 'SIGKILL');
}

/**
 * @param {object} deps
 * @param {import('electron').App} deps.app            electron app (isPackaged / resourcesPath)
 * @param {(msg: string) => void} deps.sendDebugLog    renderer debug-panel logger
 * @param {(args: string[]) => string} deps.sanitizeArgsForLog  PII-scrub for the echoed argv
 * @param {(proc, label) => void} deps.attachProcessingStderr   persistent stderr capture (opt-in)
 * @param {(line: string, source: string) => void} deps.forwardDiagnosticStdout  structural stdout markers
 */
function createBackendCli({
  app,
  sendDebugLog,
  sanitizeArgsForLog,
  attachProcessingStderr,
  forwardDiagnosticStdout,
}) {
  // Backend executable path - always use bundled stenoai
  function getBackendPath() {
    const exe = process.platform === 'win32' ? 'stenoai.exe' : 'stenoai';
    if (app.isPackaged) {
      // Production: bundled in app resources
      return path.join(process.resourcesPath, 'stenoai', exe);
    } else {
      // Development: use local build
      return path.join(__dirname, '..', 'dist', 'stenoai', exe);
    }
  }

  function getBackendCwd() {
    if (app.isPackaged) {
      return path.join(process.resourcesPath, 'stenoai');
    } else {
      return path.join(__dirname, '..', 'dist', 'stenoai');
    }
  }

  function runPythonScript(script, args = [], silent = false, extraEnv = {}, logLabel = null, timeoutMs = 0) {
    return new Promise((resolve, reject) => {
      const backendPath = getBackendPath();

      // Log the command being executed (unless silent)
      console.log('Running:', `${backendPath} ${sanitizeArgsForLog(args)}`);
      if (!silent) {
        // Sanitize the echoed argv: denylisted commands (query, save-template,
        // set-user-name/storage-path, folder + URL setters) carry content/PII in
        // their args. This rewrites the LOGGED string only; the spawned `args`
        // below are untouched.
        sendDebugLog(`$ stenoai ${sanitizeArgsForLog(args)}`);
      }

      const process = spawn(backendPath, args, {
        cwd: getBackendCwd(),
        // spawn() supplies the sanitized inherited environment; extraEnv is
        // intentionally the only way a caller can add a secret to this job.
        env: Object.keys(extraEnv).length > 0 ? extraEnv : undefined
      });

      // Opt-in persistent capture for the legacy process-recording path only.
      // Default null → generic backend calls (config reads, chat query, …) are
      // NOT persisted, preserving the no-global-tee privacy boundary.
      if (logLabel) attachProcessingStderr(process, logLabel);

      // Opt-in limit for short reads that something waits for. Most commands
      // may run for as long as they need.
      let late = null;
      const timer = timeoutMs > 0
        ? setTimeout(() => {
          late = () => {
            clearTimeout(giveUp);
            reject(Object.assign(new Error(`Python script did not answer within ${timeoutMs} ms`), { timedOut: true }));
          };
          // Only once it is gone (see 'close'), so that it writes nothing after
          // the caller went on. One that hangs in the system may never go.
          const giveUp = setTimeout(late, KILL_WAIT_MS);
          // Through the handle, which never signals a reused pid.
          process.kill('SIGKILL');
        }, timeoutMs)
        : null;

      let stdout = '';
      let stderr = '';

      process.stdout.on('data', (data) => {
        const output = data.toString();
        stdout += output;
        // Stdout carries content (note lists, chat answers, summaries), and a
        // packaged app's console ends up in system logs (journal, Console).
        // Only a development build echoes it.
        if (!app.isPackaged) console.log('Python stdout:', output);
        // Stream stdout to debug panel in real-time (unless silent), but only the
        // structural diagnostic markers — query answers and other content are
        // dropped so they never reach the shareable buffer.
        if (!silent) {
          output.split('\n').forEach(line => {
            forwardDiagnosticStdout(line, 'backend');
          });
        }
      });

      process.stderr.on('data', (data) => {
        const output = data.toString();
        stderr += output;
        console.log('Python stderr:', output);
        // Stream stderr to debug panel in real-time (unless silent)
        if (!silent) {
          output.split('\n').forEach(line => {
            if (line.trim()) sendDebugLog('STDERR: ' + line.trim());
          });
        }
      });

      process.on('close', (code) => {
        clearTimeout(timer);
        if (late) {
          late();
          return;
        }
        if (!silent) {
          sendDebugLog(`Command completed with exit code: ${code}`);
        }
        if (code === 0) {
          resolve(stdout);
        } else {
          const err = new Error(`Python script failed with code ${code}: ${stderr}`);
          // Callers (see parsePythonFailureJson in main.js) recover a graceful
          // {"success": false, "error": ...} a CLI command printed to stdout
          // right before exiting non-zero -- without these, that message is
          // unreachable and every failure looks like a generic crash.
          err.stdout = stdout;
          err.stderr = stderr;
          reject(err);
        }
      });

      process.on('error', (error) => {
        // The kill failed: the wait for its end goes on (see the timer).
        if (late) return;
        clearTimeout(timer);
        sendDebugLog(`Command error: ${error.message}`);
        reject(error);
      });
    });
  }

  return { getBackendPath, getBackendCwd, runPythonScript };
}

module.exports = { spawn, killProcessTree, killProcessTreeNow, readProcessTable, createBackendCli, withoutBackendCredentials };
