import {
  _electron as electron,
  test as base,
  expect,
  type ElectronApplication,
  type Page,
  type TestInfo,
} from '@playwright/test';
import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import path from 'path';
import { execFileSync, execSync } from 'child_process';
import { version } from '../../app/package.json';

// Repo-root/app — the Electron app dir (package.json main: main.js). Resolved
// from this file so the helper works regardless of the cwd Playwright runs in.
const APP_DIR = path.resolve(__dirname, '..', '..', 'app');

type LaunchOptions = {
  /** Start after the current release announcement has been acknowledged. */
  releaseHighlightsSeen?: boolean;
  /** Install the deterministic mock IPC layer (T1, no backend). */
  mockIpc?: boolean;
  /**
   * Hand Chromium a synthetic capture device so `getUserMedia` resolves on a
   * machine with no audio hardware. Required by any spec that starts a
   * recording: a failed renderer-side capture reports
   * `reportSystemAudioState(false)`, which drops the optimistic recording
   * state, clears `useRecording().sessionName`, and makes `useLiveTranscript`
   * discard every `live-transcript-chunk` (it filters strictly on the
   * session name). That looks like "the panel never renders the segment"
   * and only happens where there is no device, i.e. CI, never on a dev Mac.
   */
  fakeAudio?: boolean;
  /** Extra env vars merged over the e2e defaults. */
  env?: Record<string, string>;
};

type LaunchResult = { app: ElectronApplication; page: Page };

// Every live descendant of `pid`, children first collected breadth-first. Read
// before the app goes away: once Electron exits its children are reparented to
// launchd/init and can no longer be traced back to the test that started them.
export function descendantPids(pid: number): number[] {
  const found: number[] = [];
  const queue = [pid];
  while (queue.length) {
    const parent = queue.shift()!;
    let out = '';
    try {
      out = execSync(`pgrep -P ${parent}`, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      continue; // pgrep exits 1 when there are no children
    }
    for (const line of out.split('\n')) {
      const child = Number(line.trim());
      if (child > 0) {
        found.push(child);
        queue.push(child);
      }
    }
  }
  return found;
}

// Backend subcommands that only read a setting or a list and exit. The app
// fires a burst of them at startup, so a test that closes the app quickly
// finds several still running; that is expected and is summed up in one line.
// An explicit list, so anything else - a recording, a transcription, Ollama,
// an unknown process - is always named in full.
const ONE_SHOT_QUERIES = new Set([
  'get-ai-provider',
  'get-auto-summarize',
  'get-launch-on-login',
  'get-microphone',
  'get-notifications',
  'get-obsidian-sync',
  'get-obsidian-vault-path',
  'get-privacy-notice-seen',
  'get-silence-auto-stop',
  'get-system-audio',
  'get-telemetry',
  'get-transcription-engine',
  'get-user-name',
  'list-folders',
  'list-meetings',
  'list-templates',
  'list-whisper-models',
  'parakeet-status',
  'speaker-model-status',
]);

// The subcommand when `cmd` is the bundled backend running a one-shot query.
function oneShotQuery(cmd: string): string | null {
  const [exe, sub] = cmd.split(/\s+/);
  const name = (exe ?? '').split(/[\\/]/).pop();
  return name === 'stenoai' && sub && ONE_SHOT_QUERIES.has(sub) ? sub : null;
}

// Kill a process the app left behind and say so, so a leak stays visible in
// the test output instead of being cleaned up silently (#598). A process that
// is already gone is skipped without a line; a one-shot query is counted in
// `queries` and reported by the caller in one summary line.
function killLeftover(pid: number, why: string, queries: string[]): void {
  let cmd = '';
  try {
    cmd = execFileSync('ps', ['-o', 'args=', '-p', String(pid)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return; // ps exits 1 when the process no longer exists
  }
  if (!cmd) return;
  const query = oneShotQuery(cmd);
  if (query) queries.push(query);
  else console.warn(`[e2e teardown] killing leftover process ${pid} (${why}): ${cmd.slice(0, 200)}`);
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    /* exited in between */
  }
}

// Every live process whose command line mentions this test's user-data dir.
// The backend children are handed paths below it (`process-streaming
// <dir>/recordings/...`), and the directory name is unique per test, so this
// finds them even after Electron has exited and they were reparented - which
// the tree walk above cannot do for an app the spec closed itself.
// execFileSync, not execSync: a shell's own command line would match too.
export function pidsMentioning(dir: string): number[] {
  let out = '';
  try {
    out = execFileSync('pgrep', ['-f', path.basename(dir)], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return []; // pgrep exits 1 when nothing matches
  }
  return out
    .split('\n')
    .map((line) => Number(line.trim()))
    .filter((pid) => pid > 0 && pid !== process.pid);
}

// When each test started, for helpers that must finish inside its timeout
// (runBackend). Playwright does not expose the start time itself.
const testStarts = new WeakMap<TestInfo, number>();

export function testStartedAt(info: TestInfo): number | undefined {
  return testStarts.get(info);
}

// Signals a process dies of when it crashes, as opposed to being killed.
const CRASH_SIGNALS = new Set(['SIGSEGV', 'SIGBUS', 'SIGABRT', 'SIGILL', 'SIGTRAP', 'SIGFPE']);

// Linux keeps a crashed process around until its core dump is written, half a
// minute or more. The teardown would run out of patience and take the crash for a
// hang. So keep memory out of the dump, and where a file or pipe takes it, skip it
// (a limit of 1 byte; 0 does not stop a pipe, see core(5)).
function skipCoreDump(pid: number | undefined): void {
  if (process.platform !== 'linux' || !pid) return;
  const steps = [
    () => writeFileSync(`/proc/${pid}/coredump_filter`, '0'),
    () => execFileSync('prlimit', ['--pid', String(pid), '--core=1:'], { stdio: 'ignore', timeout: 2_000 }),
  ];
  for (const step of steps) {
    try {
      step();
    } catch (err) {
      console.warn(`[e2e] a crash of the app may take long to show: ${(err as Error).message}`);
    }
  }
}

type Fixtures = {
  testClock: void;
  userDataDir: string;
  launchApp: (opts?: LaunchOptions) => Promise<LaunchResult>;
};

export const test = base.extend<Fixtures>({
  testClock: [
    async ({}, use, testInfo) => {
      testStarts.set(testInfo, Date.now());
      await use();
    },
    { auto: true },
  ],

  // Per-test isolated user-data dir. The keystone (STENOAI_USER_DATA_DIR) routes
  // every app + backend write here instead of the real ~/Library/... dir, so a
  // test can never corrupt real user data. Removed after the test.
  userDataDir: async ({}, use) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'stenoai-e2e-'));
    await use(dir);
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best-effort cleanup */
    }
  },

  // Factory so each spec decides when/how to launch (T1 passes mockIpc:true).
  // Every app launched through it is closed at teardown.
  launchApp: async ({ userDataDir }, use) => {
    const launched: { app: ElectronApplication; proc: ReturnType<ElectronApplication['process']> }[] = [];

    const launch = async (opts: LaunchOptions = {}): Promise<LaunchResult> => {
      const env: Record<string, string> = {
        ...(process.env as Record<string, string>),
        STENOAI_E2E: '1',
        // A hidden BrowserWindow still renders and remains fully controllable
        // through Playwright, without repeatedly taking over the host desktop.
        // A specific focus/visibility test can override this with "0".
        STENOAI_E2E_HEADLESS: '1',
        STENOAI_USER_DATA_DIR: userDataDir,
        // Pin the interface language for the whole suite. 25 of the specs assert on
        // English copy (`getByRole('button', { name: 'Delete' })` and friends) — that is
        // deliberate: those assertions double as the English-baseline oracle that caught
        // a silent copy rewrite during an i18n change. They are only trustworthy while
        // the app is guaranteed to render in English regardless of the host's OS locale,
        // a stored preference, or a leftover localStorage value. A spec that needs another
        // language sets STENOAI_UI_LANGUAGE itself via `opts.env`.
        //
        // Until the i18n foundation reads this variable it is inert — written down here
        // first so the contract exists before anything depends on it.
        STENOAI_UI_LANGUAGE: 'en',
        // A Mac with enough memory for the NVFP4 builds, whatever the runner has
        // (GitHub's macOS runners have 7 GB, which would read as a low-memory
        // Mac). A spec for the low-memory case sets 8 via `opts.env`.
        STENOAI_E2E_TOTAL_MEMORY_GB: '16',
        ...(opts.mockIpc ? { STENOAI_E2E_MOCK_IPC: '1' } : {}),
        ...(opts.env ?? {}),
      };

      // Electron occasionally fails its very first launch on a cold CI runner;
      // retry once before surfacing the error (test-level retries are the
      // second line of defence, configured in playwright.config.ts).
      let app: ElectronApplication | undefined;
      let lastErr: unknown;
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const executablePath = process.env.STENOAI_E2E_APP_PATH;
          app = await electron.launch({
            ...(executablePath ? { executablePath } : {}),
            args: [
              ...(executablePath ? [] : ['.']),
              ...(opts.fakeAudio
                ? ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream']
                : []),
            ],
            cwd: APP_DIR,
            env,
          });
          break;
        } catch (e) {
          lastErr = e;
        }
      }
      if (!app) throw lastErr;
      // Capture before a restart spec closes the app; Playwright releases the
      // process handle on close, so app.process() is unavailable afterward.
      launched.push({ app, proc: app.process() });
      skipCoreDump(app.process().pid);

      const page = await app.firstWindow();
      // Deterministic launch gate — set in App.tsx's readiness effect. No
      // fixed timeouts anywhere in the suite.
      await page.waitForSelector('[data-app-ready]', { timeout: 30_000 });
      if (opts.releaseHighlightsSeen) {
        // Seed persisted user state, leaving the production announcement path
        // intact. Release-specific specs omit this option to exercise that path.
        await page.evaluate((currentVersion) => {
          localStorage.setItem('steno-last-seen-release', currentVersion);
        }, version);
        await page.reload();
        await page.waitForSelector('[data-app-ready]', { timeout: 30_000 });
      }
      return { app, page };
    };

    await use(launch);

    const queries: string[] = [];
    const crashes: string[] = [];
    for (const { app, proc } of launched) {
      // app.close() can hang on Windows: the app spawns children (the backend
      // pipeline subprocess, a stray `ollama serve`) that keep the Electron main
      // process alive, so a graceful close never returns and Playwright's worker
      // teardown times out. Race the close with a grace window, then force-kill
      // the whole process tree.
      //
      // macOS and Linux close well within the window, but a stopped recording
      // leaves its `stenoai process-streaming` child running: it outlives the
      // app and keeps transcribing on the CPU (1-2 GB, most of a core each).
      // Several of those stacked up across specs and starved the macOS runner
      // until most later specs timed out (#598). Snapshot the tree now and kill
      // whatever is left once the app is gone.
      // A non-zero exit is an app that ended without quitting (a main-process
      // crash ends through process.exit(1), skipping its own teardown); say
      // so, since leftovers are then expected and the crash is the finding.
      // A death by signal is reported too, unless it is this fixture's own
      // kill below (already reported as such). A crash fails the test, once
      // everything is cleaned up.
      let killedHere = false;
      const reportExit = () => {
        if (killedHere) return;
        if (proc.exitCode !== null && proc.exitCode !== 0) {
          console.warn(`[e2e teardown] the app exited with code ${proc.exitCode} instead of quitting`);
        } else if (proc.signalCode !== null) {
          console.warn(`[e2e teardown] the app was killed by ${proc.signalCode} instead of quitting`);
          if (CRASH_SIGNALS.has(proc.signalCode)) crashes.push(proc.signalCode);
        }
      };
      if (proc.exitCode !== null || proc.signalCode !== null) {
        reportExit();
        continue;
      }
      const children = process.platform !== 'win32' && proc.pid ? descendantPids(proc.pid) : [];
      // Answer the in-app quit dialog with "quit". A test that ends while a
      // recording runs or its processing is queued gets that dialog from
      // app.close(); unanswered, it keeps waiting, the app stays open and
      // is killed below, and the app's own quit teardown (which stops its
      // backend jobs) never runs. Answered, every close goes
      // the way a user's confirmed quit does, so a process still listed below
      // is a real leak. Installed only now, so a spec about the dialog itself
      // is unaffected.
      // Bounded: a wedged renderer must not keep teardown from reaching the
      // close timeout and force-kill below, so each registration gets 2 s.
      for (const win of app.windows()) {
        const registered = win
          .evaluate(() => {
            const steno = (window as unknown as {
              stenoai?: {
                on?: { showQuitDialog?: (cb: (question: { id: number }) => void) => unknown };
                dialog?: { respondQuit?: (id: number, confirmed: boolean) => void };
              };
            }).stenoai;
            steno?.on?.showQuitDialog?.(({ id }) => steno.dialog?.respondQuit?.(id, true));
          })
          .catch(() => {
            /* window gone or no bridge (mock IPC): nothing to answer */
          });
        await Promise.race([registered, new Promise((resolve) => setTimeout(resolve, 2_000))]);
      }
      try {
        await Promise.race([
          app.close(),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('close-timeout')), 10_000),
          ),
        ]);
      } catch (err) {
        console.warn(
          (err as Error)?.message === 'close-timeout'
            ? '[e2e teardown] the app did not close within 10 s; killing it'
            : `[e2e teardown] closing the app failed (${(err as Error)?.message}); killing it`,
        );
        try {
          const pid = proc?.pid;
          if (pid) {
            // Only a kill of a running app is this fixture's own; a death
            // before it is still reported.
            killedHere = proc.exitCode === null && proc.signalCode === null;
            if (process.platform === 'win32') {
              execSync(`taskkill /F /T /PID ${pid}`, { stdio: 'ignore' });
            } else {
              proc!.kill('SIGKILL');
            }
          }
        } catch {
          /* already gone */
        }
      }
      reportExit();
      for (const child of children) killLeftover(child, 'outlived the app', queries);
    }
    // An app the spec closed itself (a restart spec) was skipped above, and its
    // children are already orphans. Sweep by the user-data dir to catch those.
    if (process.platform !== 'win32') {
      for (const pid of pidsMentioning(userDataDir)) killLeftover(pid, 'still uses the test dir', queries);
    }
    if (queries.length) {
      const names = [...new Set(queries)].sort().join(', ');
      console.warn(`[e2e teardown] ended ${queries.length} short backend queries still running at close: ${names}`);
    }
    if (crashes.length) throw new Error(`the app crashed (${crashes.join(', ')}) instead of quitting`);
  },
});

export { expect };
