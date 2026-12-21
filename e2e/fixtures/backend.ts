import { test } from '@playwright/test';
import { execFileSync, spawn } from 'child_process';
import path from 'path';
import { descendantPids, pidsMentioning, testStartedAt } from './electron';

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
   * Stop the backend and fail after this long (default 90 s). Each call is
   * also capped at what is left of the test's own timeout, minus room for the
   * cleanup, so the failure names the command and shows its output instead of
   * a bare "Test timeout exceeded" with no step in the trace (12-18 nightly,
   * auto-summarize.t2 on Windows), and the tree is killed before Playwright
   * tears the test down.
   */
  timeoutMs?: number;
  /** Written to the backend's stdin, which is then closed. */
  stdin?: Buffer;
};

const DEFAULT_TIMEOUT_MS = 90_000;
// After the backend exits, wait this long for its pipes to close. Past that,
// something it started (ffmpeg, a sidecar) inherited stdout/stderr and is still
// running: that is a leak, and the call fails instead of passing.
const CLOSE_GRACE_MS = 2_000;
const TAIL_CHARS = 4_000;
// Each cleanup command (taskkill, the PowerShell sweep) gets at most this long.
const CLEANUP_TIMEOUT_MS = 5_000;
// Left of the test's timeout when a call is cut short: the drain grace, the
// cleanup commands, and the rejection reaching the test.
const BUDGET_MARGIN_MS = 15_000;
const MIN_TIMEOUT_MS = 1_000;

// The requested timeout, capped by the running test's remaining time. Outside
// a test, or in one without a timeout, the request stands.
function budgeted(requestedMs: number): { ms: number; capped: boolean } {
  let info;
  try {
    info = test.info();
  } catch {
    return { ms: requestedMs, capped: false };
  }
  const started = testStartedAt(info);
  if (!info.timeout || started === undefined) return { ms: requestedMs, capped: false };
  const left = info.timeout - (Date.now() - started) - BUDGET_MARGIN_MS;
  if (left >= requestedMs) return { ms: requestedMs, capped: false };
  return { ms: Math.max(0, left), capped: true };
}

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
// unique per test. Best effort: a helper that starts its own session and is
// not handed a path below that dir is not found once the backend has exited.
// Windows: see below.
function killTree(pid: number, startedAt: number, userDataDir: string, alive: boolean): string[] {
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
    // backend is gone. Find them, and anything handed the user-data dir. Only
    // processes created after the backend started: Windows reuses PIDs, so an
    // older process can carry the same parent PID without being its child.
    const dir = path.basename(userDataDir).replace(/'/g, "''");
    // Stop turns a failed query into a non-zero exit. taskkill is native, so
    // its exit code is checked by hand; 128 means it died in between.
    const sweep =
      `$ErrorActionPreference = 'Stop'; $failed = @(); ` +
      `$since = [DateTimeOffset]::FromUnixTimeMilliseconds(${startedAt - 1_000}).LocalDateTime; ` +
      `Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.CreationDate -ge $since -and ` +
      `($_.ParentProcessId -eq ${pid} -or ($_.CommandLine -and $_.CommandLine.Contains('${dir}'))) } | ` +
      `ForEach-Object { taskkill /F /T /PID $_.ProcessId | Out-Null; ` +
      `if ($LASTEXITCODE -ne 0 -and $LASTEXITCODE -ne 128) { ` +
      `$failed += '' + $_.ProcessId + ' ' + $_.Name + ' (taskkill ' + $LASTEXITCODE + ')' } }; ` +
      `if ($failed.Count) { [Console]::Error.WriteLine('could not stop: ' + ($failed -join ', ')); exit 1 }; exit 0`;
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
  const { ms: timeoutMs, capped } = budgeted(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const label = `\`${path.basename(command)} ${args.join(' ')}\``;
  return new Promise((resolve, reject) => {
    if (timeoutMs < MIN_TIMEOUT_MS) {
      // Too little of the test is left to run it and still clean up after.
      reject(new Error(`backend ${label} not started: the test's timeout leaves no room for it`));
      return;
    }
    const startedAt = Date.now();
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
    if (opts.stdin) {
      // A backend that exits before reading all of it must not crash the run.
      proc.stdin.on('error', () => {});
      proc.stdin.end(opts.stdin);
    }

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      fn();
    };

    // Kill the tree, stop reading, and reject with the command and its output.
    const fail = (what: string) => {
      const problems = proc.pid ? killTree(proc.pid, startedAt, userDataDir, !exited) : [];
      proc.stdout.destroy();
      proc.stderr.destroy();
      const cleanup = problems.length
        ? `cleanup incomplete:\n  ${problems.join('\n  ')}`
        : 'killed its process tree (best effort).';
      finish(() =>
        reject(
          new Error(
            `backend ${label} ${what}; ${cleanup}\n` +
              `--- stdout (tail) ---\n${tail(stdout)}\n--- stderr (tail) ---\n${tail(stderr)}`,
          ),
        ),
      );
    };

    const limit = `${(timeoutMs / 1000).toFixed(1)}s${capped ? " (capped to the test's remaining time)" : ''}`;
    const timer = setTimeout(() => fail(`did not exit within ${limit}`), timeoutMs);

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
