import { createServer, type ServerResponse } from 'node:http';
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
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

test('quitting the app asks first, then stops a note rewrite that is still running', async ({ launchApp, userDataDir }) => {
  // A backend job that rewrites a note (here a reprocess) keeps running after
  // the app has gone unless quit stops it: the OS reparents it, it works on
  // unseen with the model in memory, and its result is thrown away while the
  // next launch already treats the note as free again. The note generation
  // is held open on a summariser that never answers, so the job is certainly
  // still running at quit - no timing, no model, no network.
  test.skip(process.platform === 'win32', 'reads the process table with ps');
  test.setTimeout(60_000);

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
    const jobPid = Number(job!.split(/\s+/)[0]);
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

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
    const exited = new Promise<void>((resolve) => app.process().once('exit', () => resolve()));
    await app.evaluate(({ app: electronApp }) => electronApp.quit());
    await page.getByRole('button', { name: 'Quit anyway' }).click();
    await exited;

    await expect.poll(() => alive(jobPid), { timeout: 10_000, message: 'the reprocess job outlived the app' }).toBe(false);
    // A helper takes a moment to be reaped after its kill; a survivor does not.
    await expect
      .poll(() => processesMentioning(userDataDir), { timeout: 10_000, message: 'a backend process outlived the app' })
      .toEqual([]);
  } finally {
    for (const res of held) res.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
