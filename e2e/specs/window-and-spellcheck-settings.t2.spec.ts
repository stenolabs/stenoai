import { createServer } from 'http';
import type { AddressInfo } from 'net';
import { test, expect } from '../fixtures/electron';
import { readUserConfig, writeUserConfig } from '../fixtures/user-config';

/**
 * T2 - two settings of Linux and Windows, both off by default. "Keep running":
 * closing the window hides it instead of quitting Steno. "Check spelling": no
 * dictionary is requested before it is turned on. The dictionary comes from a
 * local server here. macOS has neither (closing always hides the window there,
 * and it brings its own spell checker).
 */

test.skip(process.platform === 'darwin', 'Linux and Windows settings');

type StenoWindow = Window & {
  stenoai: {
    settings: {
      setKeepRunning: (v: boolean) => Promise<{ success: boolean }>;
      setSpellcheck: (v: boolean) => Promise<{ success: boolean }>;
    };
  };
};

test.beforeEach(({ userDataDir }) => {
  writeUserConfig(userDataDir, { privacy_notice_seen: true });
});

test('closing the window quits, unless Steno is to keep running', async ({ launchApp, userDataDir }) => {
  const { app, page } = await launchApp({ releaseHighlightsSeen: true });
  const close = () =>
    app.evaluate(({ BrowserWindow }) => { setImmediate(() => BrowserWindow.getAllWindows()[0].close()); });

  const saved = await page.evaluate(() => (window as StenoWindow).stenoai.settings.setKeepRunning(true));
  expect(saved.success).toBe(true);
  expect(readUserConfig(userDataDir).keep_running_enabled).toBe(true);
  await close();
  await page.waitForTimeout(1_000);
  expect(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().map((w) => w.isVisible()))).toEqual([false]);

  await page.evaluate(() => (window as StenoWindow).stenoai.settings.setKeepRunning(false));
  const exited = app.waitForEvent('close');
  await close();
  await exited;
});

test('a dictionary is requested only once spelling is checked', async ({ launchApp, userDataDir }) => {
  const requested: string[] = [];
  const server = createServer((req, res) => {
    requested.push(req.url ?? '');
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  try {
    const { app, page } = await launchApp({ releaseHighlightsSeen: true });
    const languages = () => app.evaluate(({ session }) => session.defaultSession.getSpellCheckerLanguages());
    expect(await languages()).toEqual([]);

    await app.evaluate(({ app: electronApp, session }, url) => {
      session.defaultSession.setSpellCheckerDictionaryDownloadURL(url);
      electronApp.getPreferredSystemLanguages = () => ['de-DE'];
    }, `http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
    await page.waitForTimeout(1_000);
    expect(requested).toEqual([]);

    const set = (on: boolean) =>
      page.evaluate((v) => (window as StenoWindow).stenoai.settings.setSpellcheck(v), on);
    expect((await set(true)).success).toBe(true);
    expect(readUserConfig(userDataDir).spellcheck_enabled).toBe(true);
    expect(await languages()).toEqual([expect.stringMatching(/^de/)]);
    await expect.poll(() => requested.length).toBeGreaterThan(0);
    expect(requested[0]).toContain('de');

    await set(false);
    expect(await languages()).toEqual([]);
  } finally {
    server.close();
  }
});
