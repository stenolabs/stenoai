import { execFileSync, spawn } from 'child_process';
import path from 'path';
import { descendantPids, pidsMentioning } from './electron';

/** The bundled backend that `pyinstaller stenoai.spec` writes to dist/. */
export const BACKEND = path.resolve(
  __dirname,
  '..',
  '..',
  'dist',
  'stenoai',
  process.platform === 'win32' ? 'stenoai.exe' : 'stenoai',
);

export type SpawnResult = { code: number | null; stdout: string; stderr: string };

export type RunBackendOptions = {
  /**
   * Stop the backend and fail after this long. Keep it under the test's own
   * timeout so the failure names the command and shows its output, instead of
   * a bare "Test timeout exceeded" with no step in the trace (12-18 nightly,
   * auto-summarize.t2 on Windows).
   */
  timeoutMs?: number;
};

const DEFAULT_TIMEOUT_MS = 90_000;
// After the backend exits, wait this long for its pipes to close. Past that,
// something it started (ffmpeg, a sidecar) inherited stdout/stderr and is still
// running: that is a leak, and the call fails instead of passing.
const CLOSE_GRACE_MS = 2_000;
const TAIL_CHARS = 4_000;
// Each cleanup command (taskkill, the PowerShell sweep) gets at most this long.
const CLEANUP_TIMEOUT_MS = 5_000;

function tail(text: string): string {
  return text.length > TAIL_CHARS ? `…${text.slice(-TAIL_CHARS)}` : text;
}

function isGone(err: unknown): boolean {
  return (err as NodeJS.ErrnoException).code === 'ESRCH';
}

// Run a cleanup command with its own time limit, so a hung taskkill cannot
// stall the failure it is cleaning up for. Returns the failure, if any.
function runBounded(command: string, args: string[]): string | undefined {
  try {
    execFileSync(command, args, {
      stdio: ['ignore', 'ignore', 'pipe'],
      windowsHide: true,
      timeout: CLEANUP_TIMEOUT_MS,
    });
    return undefined;
  } catch (err) {
    const e = err as NodeJS.ErrnoException & { stderr?: Buffer };
    const detail =
      e.code === 'ETIMEDOUT'
        ? `timed out after ${CLEANUP_TIMEOUT_MS / 1000}s`
        : e.stderr?.toString().trim() || e.message;
    return `${command} ${args[0]}…: ${detail}`;
  }
}

// Stop the backend and everything it started; returns what could not be done.
//
// Windows: taskkill /T walks the tree by parent PID while the backend is alive.
// POSIX: the backend leads its own process group, and its live descendants are
// collected by parent PID as well, since helpers that start their own session
// (Ollama, the diarize sidecar) leave that group. Once the backend has exited
// its children are reparented and the parent-PID walk finds nothing, so on
// POSIX every process whose command line mentions the test's user-data dir is
// stopped too: backend helpers are handed paths below it, and the directory is
// unique per test. Windows: see below.
function killTree(pid: number, userDataDir: string, alive: boolean): string[] {
  const problems: string[] = [];
  if (process.platform === 'win32') {
    if (alive) {
      const failed = runBounded('taskkill', ['/F', '/T', '/PID', String(pid)]);
      if (failed) {
        problems.push(failed);
        // At least stop the backend itself.
        try {
          process.kill(pid);
        } catch (err) {
          if (!isGone(err)) problems.push(`kill ${pid}: ${(err as Error).message}`);
        }
      }
    }
    // Windows does not reparent: children of an exited backend still carry
    // its PID as their parent, which taskkill /T cannot start from once the
    // backend is gone. Find them, and anything handed the user-data dir.
    const dir = path.basename(userDataDir).replace(/'/g, "''");
    // Stop makes a failed query exit non-zero; a taskkill on a process that
    // died meanwhile only writes to stderr, so the script still ends with 0.
    const sweep =
      `$ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and ` +
      `($_.ParentProcessId -eq ${pid} -or ($_.CommandLine -and $_.CommandLine.Contains('${dir}'))) } | ` +
      `ForEach-Object { taskkill /F /T /PID $_.ProcessId | Out-Null }; exit 0`;
    const failed = runBounded('powershell', ['-NoProfile', '-NonInteractive', '-Command', sweep]);
    if (failed) problems.push(failed);
    return problems;
  }
  const targets = new Set([pid, ...descendantPids(pid), ...pidsMentioning(userDataDir)]);
  try {
    process.kill(-pid, 'SIGKILL');
  } catch (err) {
    if (!isGone(err)) problems.push(`kill process group ${pid}: ${(err as Error).message}`);
  }
  for (const target of targets) {
    try {
      process.kill(target, 'SIGKILL');
    } catch (err) {
      if (!isGone(err)) problems.push(`kill ${target}: ${(err as Error).message}`);
    }
  }
  return problems;
}

/**
 * Run one backend command against the test's user-data dir and collect its
 * output. Resolves once the backend has exited and its pipes have closed.
 * Rejects on a spawn error, on a timeout, and when the backend exits but
 * something it started keeps its pipes open; the last two kill the whole tree
 * first and name the command with the tail of its output.
 */
export function runBackend(
  args: string[],
  userDataDir: string,
  opts: RunBackendOptions = {},
): Promise<SpawnResult> {
  return runChild(BACKEND, args, userDataDir, opts);
}

/** runBackend with any executable; the helper's own tests use a fake backend. */
export function runChild(
  command: string,
  args: string[],
  userDataDir: string,
  opts: RunBackendOptions = {},
): Promise<SpawnResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const label = `\`${path.basename(command)} ${args.join(' ')}\``;
  return new Promise((resolve, reject) => {
    const proc = spawn(command, args, {
      env: { ...process.env, STENOAI_USER_DATA_DIR: userDataDir },
      // POSIX: its own process group, so a timeout can stop the whole group.
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let exited = false;
    let graceTimer: NodeJS.Timeout | undefined;
    proc.stdout.on('data', (d) => (stdout += d.toString()));
    proc.stderr.on('data', (d) => (stderr += d.toString()));

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      fn();
    };

    // Kill the tree, stop reading, and reject with the command and its output.
    const fail = (what: string) => {
      const problems = proc.pid ? killTree(proc.pid, userDataDir, !exited) : [];
      proc.stdout.destroy();
      proc.stderr.destroy();
      const cleanup = problems.length
        ? `cleanup incomplete:\n  ${problems.join('\n  ')}`
        : 'killed its process tree.';
      finish(() =>
        reject(
          new Error(
            `backend ${label} ${what}; ${cleanup}\n` +
              `--- stdout (tail) ---\n${tail(stdout)}\n--- stderr (tail) ---\n${tail(stderr)}`,
          ),
        ),
      );
    };

    const timer = setTimeout(() => fail(`did not exit within ${timeoutMs / 1000}s`), timeoutMs);

    proc.on('error', (err) => finish(() => reject(err)));
    proc.on('close', (code) => finish(() => resolve({ code, stdout, stderr })));
    proc.on('exit', (code, signal) => {
      exited = true;
      if (settled) return;
      // The backend is done; from here only the grace below decides how long
      // its pipes may take to drain. Left armed, the run timeout could fire
      // inside that grace and report a backend that exited in time as hung.
      clearTimeout(timer);
      graceTimer = setTimeout(
        () =>
          fail(
            `exited (${signal ?? `code ${code}`}) but something it started kept its ` +
              `stdout/stderr open for ${CLOSE_GRACE_MS / 1000}s`,
          ),
        CLOSE_GRACE_MS,
      );
    });
  });
}
