import { execFileSync, spawn } from 'child_process';
import path from 'path';
import { descendantPids } from './electron';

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
// After the backend exits, wait this long for its pipes to close. A helper it
// started (ffmpeg, a sidecar) can inherit stdout/stderr and keep 'close' from
// ever firing; the backend's own exit is what the test waits for.
const CLOSE_GRACE_MS = 2_000;
const TAIL_CHARS = 4_000;

function tail(text: string): string {
  return text.length > TAIL_CHARS ? `…${text.slice(-TAIL_CHARS)}` : text;
}

// Stop the backend and everything it started. Windows: taskkill /T walks the
// tree by parent PID. POSIX: the backend leads its own process group; helpers
// that started their own session (Ollama, the diarize sidecar) are left out of
// that group, so they are collected by parent PID first and killed as well.
function killTree(pid: number): void {
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true });
    } catch {
      /* already gone */
    }
    return;
  }
  const descendants = descendantPids(pid);
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    /* group already gone */
  }
  for (const child of [pid, ...descendants]) {
    try {
      process.kill(child, 'SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

/**
 * Run one backend command against the test's user-data dir and collect its
 * output. Resolves once the backend has exited (its pipes get a short grace to
 * drain); rejects on a spawn error or a timeout, after killing the whole tree.
 */
export function runBackend(
  args: string[],
  userDataDir: string,
  opts: RunBackendOptions = {},
): Promise<SpawnResult> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const proc = spawn(BACKEND, args, {
      env: { ...process.env, STENOAI_USER_DATA_DIR: userDataDir },
      // POSIX: its own process group, so a timeout can stop the whole group.
      detached: process.platform !== 'win32',
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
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

    const timer = setTimeout(() => {
      if (proc.pid) killTree(proc.pid);
      proc.stdout.destroy();
      proc.stderr.destroy();
      finish(() =>
        reject(
          new Error(
            `backend \`stenoai ${args.join(' ')}\` did not exit within ${timeoutMs / 1000}s; ` +
              `killed its process tree.\n--- stdout (tail) ---\n${tail(stdout)}\n--- stderr (tail) ---\n${tail(stderr)}`,
          ),
        ),
      );
    }, timeoutMs);

    proc.on('error', (err) => finish(() => reject(err)));
    proc.on('close', (code) => finish(() => resolve({ code, stdout, stderr })));
    proc.on('exit', (code) => {
      if (settled) return;
      // The backend is done; from here only the grace below decides how long
      // its pipes may take to drain. Left armed, the run timeout could fire
      // inside that grace and report a backend that exited in time as hung.
      clearTimeout(timer);
      graceTimer = setTimeout(() => {
        // Exited, but something it started still holds the pipes open. On
        // POSIX, stop what is left in its process group (Ollama starts its own
        // session and is not part of it) and say so, so the leak stays visible.
        console.warn(`[e2e] backend \`stenoai ${args.join(' ')}\` exited but its pipes stayed open; not waiting for them`);
        if (process.platform !== 'win32' && proc.pid) {
          try {
            process.kill(-proc.pid, 'SIGKILL');
          } catch {
            /* group already gone */
          }
        }
        proc.stdout.destroy();
        proc.stderr.destroy();
        finish(() => resolve({ code, stdout, stderr }));
      }, CLOSE_GRACE_MS);
    });
  });
}
