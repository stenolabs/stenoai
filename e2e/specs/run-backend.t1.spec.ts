import { test, expect } from '../fixtures/electron';
import { runChild } from '../fixtures/backend';

// runBackend (fixtures/backend.ts) bounds every direct backend call in the T2
// specs. These pin its lifecycle with a fake backend (a node script) so the
// edge cases need neither the bundle nor a hang: a helper that keeps the
// backend's pipes after it exits, a backend that exits just before its
// timeout, a hang, and a call capped by the test's own timeout.

const NODE = process.execPath;

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// A backend that starts a helper holding its stdout/stderr, prints the
// helper's PID, and exits 0 at once. `ownSession` puts the helper in a new
// session (like Ollama), out of the backend's process group.
function leakingBackend(opts: { ownSession: boolean; helperArg: string; helperMs?: number }): string {
  return `
    const { spawn } = require('child_process');
    const helper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, ${opts.helperMs ?? 60_000})', ${JSON.stringify(opts.helperArg)}], {
      stdio: ['ignore', 'inherit', 'inherit'],
      detached: ${opts.ownSession},
    });
    helper.unref();
    console.log('HELPER:' + helper.pid);
    process.exit(0);
  `;
}

function helperPid(text: string): number {
  const m = /HELPER:(\d+)/.exec(text);
  expect(m, `no HELPER pid in: ${text}`).not.toBeNull();
  return Number(m![1]);
}

test.describe('runBackend', () => {
  test.skip(process.platform === 'win32', 'the fake backend relies on POSIX process groups');

  test('resolves with the exit code and output, and passes stdin through', async ({ userDataDir }) => {
    const res = await runChild(
      NODE,
      ['-e', "process.stdin.pipe(process.stdout); process.stdin.on('end', () => { console.error('done'); process.exitCode = 3; })"],
      userDataDir,
      { stdin: Buffer.from('hello\n') },
    );
    expect(res).toEqual({ code: 3, stdout: 'hello\n', stderr: 'done\n' });
  });

  test('fails when a helper in its process group keeps the pipes open, and kills it', async ({ userDataDir }) => {
    const err = await runChild(NODE, ['-e', leakingBackend({ ownSession: false, helperArg: 'x' })], userDataDir).then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toContain('exited (code 0) but something it started kept its stdout/stderr open');
    expect(err?.message).toContain('killed its process tree (best effort).');
    const pid = helperPid(err!.message);
    await expect.poll(() => isAlive(pid), { timeout: 5_000 }).toBe(false);
  });

  test('fails when a helper in its own session keeps the pipes open, and kills it by the user-data dir', async ({
    userDataDir,
  }) => {
    const helperArg = `${userDataDir}/recordings/x.wav`;
    const err = await runChild(NODE, ['-e', leakingBackend({ ownSession: true, helperArg })], userDataDir).then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toContain('kept its stdout/stderr open');
    const pid = helperPid(err!.message);
    await expect.poll(() => isAlive(pid), { timeout: 5_000 }).toBe(false);
  });

  test('a backend that exits before its timeout passes even if its pipes close after it', async ({ userDataDir }) => {
    // Exits at once; the helper holds the pipes 1.2 s, past the 1 s timeout
    // but inside the 2 s drain grace, with room for a slow start either side.
    const script = leakingBackend({ ownSession: false, helperArg: 'x', helperMs: 1_200 });
    const res = await runChild(NODE, ['-e', script], userDataDir, { timeoutMs: 1_000 });
    expect(res.code).toBe(0);
    expect(res.stdout).toMatch(/HELPER:\d+/);
  });

  test('a hang is killed at the timeout with the command and its output', async ({ userDataDir }) => {
    const script = "console.log('PID:' + process.pid); setTimeout(() => {}, 60000);";
    const err = await runChild(NODE, ['-e', script], userDataDir, { timeoutMs: 1_000 }).then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toContain('did not exit within 1.0s; killed its process tree (best effort).');
    expect(err?.message).toContain('--- stdout (tail) ---');
    const pid = Number(/PID:(\d+)/.exec(err!.message)![1]);
    await expect.poll(() => isAlive(pid), { timeout: 5_000 }).toBe(false);
  });

  test("a call is capped at the test's remaining time", async ({ userDataDir }) => {
    test.setTimeout(20_000);
    const started = Date.now();
    const err = await runChild(NODE, ['-e', 'setTimeout(() => {}, 60000)'], userDataDir).then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toContain("(capped to the test's remaining time)");
    // 20 s test timeout minus the 15 s margin.
    expect(Date.now() - started).toBeLessThan(8_000);
  });

  test('a call the test has no time left for is refused without starting it', async ({ userDataDir }) => {
    // 15.5 s test timeout minus the 15 s margin leaves less than the 1 s minimum.
    test.setTimeout(15_500);
    const err = await runChild(NODE, ['-e', "console.log('ran')"], userDataDir).then(
      () => null,
      (e: Error) => e,
    );
    expect(err?.message).toContain("not started: the test's timeout leaves no room for it");
  });
});
