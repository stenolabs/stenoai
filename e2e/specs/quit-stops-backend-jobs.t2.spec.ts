import { createServer, type ServerResponse } from 'node:http';
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import type { ElectronApplication, Page } from '@playwright/test';
import { test, expect } from '../fixtures/electron';
import { writeMeetingMarkdown, writeUserConfig } from '../fixtures/user-config';
import { settleSetupGate } from '../fixtures/setup-gate';

// Live processes whose command line mentions `dir`, as "pid args" lines. The
// backend is handed canonical paths, and on macOS the temp dir is a symlink
// (/var -> /private/var), so both spellings count.
// execFileSync, not a shell: a shell's own command line would match too.
function processesMentioning(dir: string): string[] {
  const spellings = [...new Set([dir, realpathSync(dir)])];
  // A failing ps throws: an empty list must mean "nothing left", never "could
  // not look".
  const out = execFileSync('ps', ['-A', '-o', 'pid=,args='], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return out
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => spellings.some((d) => line.includes(d)) && !line.includes('ps -A'));
}

type LaunchApp = (opts?: { releaseHighlightsSeen?: boolean }) => Promise<{ app: ElectronApplication; page: Page }>;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// A backend job that rewrites a note (here a reprocess) keeps running after
// the app has gone unless quit stops it: the OS reparents it, it works on
// unseen with the model in memory, and its result is thrown away while the
// next launch already treats the note as free again. The note generation is
// held open on a summariser that never answers, so the job is certainly still
// running at quit - no timing, no model, no network.
async function withRunningReprocess(
  launchApp: LaunchApp,
  userDataDir: string,
  body: (app: ElectronApplication, page: Page, jobPid: number) => Promise<void>,
) {
  const held: ServerResponse[] = [];
  let chatCalls = 0;
  const server = createServer((req, res) => {
    req.resume();
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'synthetic-model', model: 'synthetic-model', size: 1 }] }));
    } else if (req.url === '/api/chat') {
      chatCalls++;
      held.push(res); // never answered: the job waits here until it is stopped
    } else {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unknown synthetic test endpoint' }));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing mock port');
    writeUserConfig(userDataDir, {
      ai_provider: 'remote',
      remote_ollama_url: `http://127.0.0.1:${address.port}`,
      model: 'synthetic-model',
      privacy_notice_seen: true,
      telemetry_enabled: false,
    });
    const file = writeMeetingMarkdown(userDataDir, 'synthetic-quit', {
      name: 'Synthetic quit',
      summaryMarkdown: '## Summary\n\nOriginal summary.',
      transcript: 'The synthetic release is scheduled for Friday.',
    });

    const { app, page } = await launchApp({ releaseHighlightsSeen: true });
    // The model-free bundle's one-shot /setup redirect remounts the dialog
    // host, and the What's new panel, as a modal, hides the quit dialog's
    // buttons from the accessibility tree; keep both out of the way.
    await settleSetupGate(page);
    // Fire and forget: the reprocess only settles once the app is gone.
    await page.evaluate((summaryFile) => {
      void window.stenoai.meetings.reprocess(summaryFile, false, 'Synthetic quit').catch(() => {});
    }, file);
    await expect.poll(() => chatCalls, { timeout: 30_000 }).toBeGreaterThan(0);
    // The job is running and mentions the test dir (its note path) - the
    // control that makes the empty list below mean something.
    const job = processesMentioning(userDataDir).find((line) => line.includes(' reprocess'));
    expect(job, 'the reprocess job is running before quit').toBeTruthy();
    await body(app, page, Number(job!.split(/\s+/)[0]));
  } finally {
    for (const res of held) res.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

// How the app process ended: a crash also ends it (and its exit hook stops the
// jobs), so only exit code 0 without a signal is a quit.
const exitOf = (app: ElectronApplication) =>
  new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
    app.process().once('exit', (code, signal) => resolve({ code, signal })));

async function expectNoBackendLeft(userDataDir: string, jobPid: number) {
  await expect.poll(() => alive(jobPid), { timeout: 10_000, message: 'the reprocess job outlived the app' }).toBe(false);
  // A helper takes a moment to be reaped after its kill; a survivor does not.
  await expect
    .poll(() => processesMentioning(userDataDir), { timeout: 10_000, message: 'a backend process outlived the app' })
    .toEqual([]);
}

test('quitting the app asks first, then stops a note rewrite that is still running', async ({ launchApp, userDataDir }) => {
  test.skip(process.platform === 'win32', 'reads the process table with ps');
  test.setTimeout(60_000);

  await withRunningReprocess(launchApp, userDataDir, async (app, page, jobPid) => {
    // Quit asks first: the job runs outside the recording queue, and quitting
    // throws its result away. Cancel keeps the app and the job running.
    const dialogTitle = page.getByText('Note update in progress');
    await app.evaluate(({ app: electronApp }) => electronApp.quit());
    await expect(dialogTitle).toBeVisible();
    await expect(page.getByText('1 note is still being updated. Quitting will cancel the update.')).toBeVisible();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialogTitle).toBeHidden();
    expect(app.process().exitCode, 'Cancel keeps the app running').toBeNull();
    expect(alive(jobPid), 'Cancel keeps the job running').toBe(true);

    // Quit anyway stops it.
    const exited = exitOf(app);
    await app.evaluate(({ app: electronApp }) => electronApp.quit());
    await page.getByRole('button', { name: 'Quit anyway' }).click();
    expect(await exited, 'a clean quit, not a crash').toEqual({ code: 0, signal: null });

    await expectNoBackendLeft(userDataDir, jobPid);
  });
});

test('closing the window asks first, and losing it under the dialog still quits and stops the job', async ({ launchApp, userDataDir }) => {
  // On Linux (and Windows) the last window closed quits, so its X asks like any
  // quit. Should the window go away with the question open, nobody can answer it
  // any more; that quit must not be swallowed and leave the app running with no
  // window. macOS hides the window instead.
  test.skip(process.platform !== 'linux', 'closing the last window quits only off macOS; reads ps');
  test.setTimeout(60_000);

  await withRunningReprocess(launchApp, userDataDir, async (app, page, jobPid) => {
    const dialogTitle = page.getByText('Note update in progress');
    const closeWindow = () => app.evaluate(({ BrowserWindow }) => {
      for (const window of BrowserWindow.getAllWindows()) window.close();
    });
    await closeWindow();
    await expect(dialogTitle).toBeVisible();
    await page.getByRole('button', { name: 'Cancel' }).click();
    await expect(dialogTitle).toBeHidden();
    expect(app.process().exitCode, 'Cancel keeps the app running').toBeNull();
    expect(alive(jobPid), 'Cancel keeps the job running').toBe(true);
    await closeWindow();
    await expect(dialogTitle).toBeVisible();

    const exited = exitOf(app);
    const windows = await app.evaluate(({ BrowserWindow }) => {
      const all = BrowserWindow.getAllWindows();
      for (const window of all) window.destroy();
      return all.length;
    });
    expect(windows, 'the main window is the only one').toBe(1);
    // It quits at once (about 2 s here). Without main answering the dialog,
    // its 5 s timeout would read the silence as Cancel and the app would stay,
    // so 15 s is only a bound, not a deadline the fix has to meet.
    const outcome = await Promise.race([
      exited,
      new Promise((resolve) => setTimeout(() => resolve('still running'), 15_000)),
    ]);
    expect(outcome, 'the app quits cleanly once its window is gone').toEqual({ code: 0, signal: null });

    await expectNoBackendLeft(userDataDir, jobPid);
  });
});
