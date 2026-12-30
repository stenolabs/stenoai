import { test, expect } from '../fixtures/electron';
import fs from 'fs';
import path from 'path';

/**
 * T2 (Linux) - a stop aimed at one pw-record must not end a newer one. A
 * recording stopped while its own start is still running asks late, when the
 * next recording may already be capturing (#694 follow-up). Drives the real
 * main-process handlers with stand-in PipeWire tools.
 */

type Loopback = {
  startLinuxLoopback: () => Promise<{ success: boolean; id: number }>;
  stopLinuxLoopback: (id?: number) => Promise<{ success: boolean }>;
};
type StenoWindow = Window & { stenoai: { recording: Loopback } };

const DUMP = JSON.stringify([{
  type: 'PipeWire:Interface:Metadata',
  props: { 'metadata.name': 'default' },
  metadata: [{ key: 'default.audio.sink', value: { name: 'fake-sink' } }],
}]);

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch { return false; }
};

test('stopping an older capture leaves the newer one running', async ({ launchApp, userDataDir }) => {
  test.skip(process.platform !== 'linux', 'pw-record is the Linux capture path');
  const bin = path.join(userDataDir, 'fake-bin');
  const pidFile = path.join(userDataDir, 'pw-record.pids');
  fs.mkdirSync(bin);
  const script = (name: string, body: string) =>
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\ncase "$1" in --version|--help) exit 0;; esac\n${body}\n`, { mode: 0o755 });
  script('pw-dump', `echo '${DUMP}'`);
  script('pw-record', `echo $$ >> '${pidFile}'\nexec sleep 300`);
  const pids = () =>
    fs.existsSync(pidFile)
      ? fs.readFileSync(pidFile, 'utf8').split('\n').filter(Boolean).map(Number)
      : [];

  const { page } = await launchApp({ env: { PATH: `${bin}:${process.env.PATH}` } });
  const start = () =>
    page.evaluate(() => (window as StenoWindow).stenoai.recording.startLinuxLoopback());
  const stop = (id: number) =>
    page.evaluate((n) => (window as StenoWindow).stenoai.recording.stopLinuxLoopback(n), id);

  const first = await start();
  await expect.poll(() => pids().length).toBe(1);
  const second = await start();
  await expect.poll(() => pids().length).toBe(2);
  expect([first.success, second.success]).toEqual([true, true]);

  await stop(first.id);
  expect(alive(pids()[1])).toBe(true);
  await stop(second.id);
  await expect.poll(() => alive(pids()[1])).toBe(false);
});
