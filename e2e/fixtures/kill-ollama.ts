import { execFileSync, execSync } from 'child_process';
import { readlinkSync } from 'fs';
import path from 'path';

/**
 * Stop a stray Ollama so a test's mock can own the hardcoded port 11434 (the
 * app probes /api/tags and skips its own `ollama serve` on a 200).
 *
 * In CI (or with STENOAI_E2E_KILL_OLLAMA=1) every Ollama goes: runners are
 * reused and nothing on them belongs to anyone.
 *
 * On a developer machine the user may run their own Ollama, as an app or a
 * service, so a local run only stops an Ollama that is provably the test's:
 * its executable lies inside the app under test (this checkout's `bin/` or
 * `dist/`, or the packaged app in STENOAI_E2E_APP_PATH), and it was not
 * already running when the run started (the global setup records those PIDs,
 * which spares the user's own Steno when the packaged app under test is the
 * installed one). Whatever cannot be identified is left alone. A user's Ollama
 * that holds 11434 then makes the mock's bind fail with a message that says
 * so, instead of the test silently stopping it.
 */
const PREEXISTING_ENV = 'STENOAI_E2E_PREEXISTING_OLLAMA_PIDS';
const REPO_ROOT = path.resolve(__dirname, '..', '..');

export function killsEverything(): boolean {
  return !!process.env.CI || process.env.STENOAI_E2E_KILL_OLLAMA === '1';
}

interface OllamaProcess {
  pid: number;
  /** Absolute executable path, or null when the OS would not say. */
  exe: string | null;
}

/**
 * Running Ollama processes, by process name. Null when the lookup itself
 * failed, as opposed to finding none, so callers can refuse to act on it.
 */
export function listOllamaProcesses(): OllamaProcess[] | null {
  if (process.platform === 'win32') {
    try {
      const out = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          'Get-Process -Name ollama -ErrorAction SilentlyContinue | ForEach-Object { "$($_.Id)|$($_.Path)" }',
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
      );
      return out
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const [pid, exe] = line.split('|');
          return { pid: Number(pid), exe: exe ? exe : null };
        })
        .filter((p) => Number.isInteger(p.pid) && p.pid > 0);
    } catch {
      return null;
    }
  }
  let pids: number[];
  try {
    pids = execFileSync('pgrep', ['-x', 'ollama'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    })
      .split(/\s+/)
      .map(Number)
      .filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch (err) {
    // pgrep exits 1 when nothing matched; anything else is a failed lookup.
    return (err as { status?: number }).status === 1 ? [] : null;
  }
  return pids.map((pid) => ({ pid, exe: executableOf(pid) }));
}

function executableOf(pid: number): string | null {
  try {
    if (process.platform === 'linux') return readlinkSync(`/proc/${pid}/exe`);
    // macOS ps prints the full path of an exec'd binary in `comm`.
    const out = execFileSync('ps', ['-o', 'comm=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return path.isAbsolute(out) ? out : null;
  } catch {
    return null;
  }
}

/** Directories an Ollama of the app under test runs from. */
function testBundleRoots(): string[] {
  const roots = [path.join(REPO_ROOT, 'bin'), path.join(REPO_ROOT, 'dist')];
  const packaged = process.env.STENOAI_E2E_APP_PATH;
  if (packaged) {
    // macOS: .../StenoAI.app/Contents/MacOS/StenoAI -> .../Contents;
    // Windows/Linux: the install dir that holds the executable.
    const exeDir = path.dirname(path.resolve(packaged));
    roots.push(process.platform === 'darwin' ? path.dirname(exeDir) : exeDir);
  }
  return roots;
}

function isInside(file: string, dir: string): boolean {
  const rel = path.relative(dir, file);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}

/** Global setup, local runs: remember the Ollama that was up before the run. */
export function rememberPreexistingOllama(): void {
  if (killsEverything()) return;
  const procs = listOllamaProcesses();
  // A failed lookup records nothing, and killOllama() then stops nothing.
  if (procs) process.env[PREEXISTING_ENV] = procs.map((p) => p.pid).join(',');
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Stop one Ollama and the runners it started. The bundled server is spawned
 * in its own process group (start_new_session / detached), so signal the
 * group, and give it a moment to shut its runners down before forcing it.
 */
function stopTree(pid: number): void {
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/F', '/T', '/PID', String(pid)], { stdio: 'ignore', windowsHide: true });
    } catch {
      /* already gone */
    }
    return;
  }
  const signal = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pid, sig);
    } catch {
      try {
        process.kill(pid, sig);
      } catch {
        /* already gone */
      }
    }
  };
  signal('SIGTERM');
  for (let i = 0; i < 20 && isAlive(pid); i++) sleepSync(100);
  if (isAlive(pid)) signal('SIGKILL');
}

export function killOllama(): void {
  if (killsEverything()) {
    const cmd =
      process.platform === 'win32' ? 'taskkill /F /IM ollama.exe' : 'pkill -f ollama';
    try {
      execSync(cmd, { stdio: 'ignore' });
    } catch {
      /* nothing matched — fine */
    }
    return;
  }
  // Without the global setup's record we cannot tell the user's Ollama from
  // ours, so leave everything alone.
  const recorded = process.env[PREEXISTING_ENV];
  if (recorded === undefined) return;
  const spare = new Set(recorded.split(',').filter(Boolean).map(Number));
  const procs = listOllamaProcesses();
  if (!procs) return;
  const roots = testBundleRoots();
  for (const { pid, exe } of procs) {
    if (spare.has(pid) || !exe) continue;
    if (roots.some((root) => isInside(exe, root))) stopTree(pid);
  }
}
