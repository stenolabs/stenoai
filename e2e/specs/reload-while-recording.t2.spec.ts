import { test, expect } from '../fixtures/electron';
import { enableDeterministicRecording, writeUserConfig } from '../fixtures/user-config';
import { settleSetupGate } from '../fixtures/setup-gate';

/**
 * T2 - View > Reload (Cmd/Ctrl+R) and Force Reload restart the renderer, which
 * captures the audio of a recording. While a recording runs they leave the
 * window alone and say why in a message box (app/view-menu.js); once it has
 * stopped and nothing is processing, Reload reloads again. Clicks the real
 * application menu items from the main process, so it covers the accelerator
 * on every platform (the menu bar is hidden on Windows and Linux, its
 * shortcuts are not). Model-free, on the deterministic capture path; skips
 * where renderer-driven system audio is unsupported.
 */

type StenoWindow = Window & {
  __beforeReload?: boolean;
  stenoai: {
    recording: {
      start: (name?: string) => Promise<{ success: boolean; error?: string }>;
      stop: () => Promise<{ success: boolean; error?: string }>;
      getQueue: () => Promise<{ isProcessing: boolean; queueSize: number; hasRecording: boolean }>;
      getSystemAudioSupport: () => Promise<{ success: boolean; supported?: boolean }>;
    };
  };
};
type Boxes = { reloadBoxes?: string[] };

test('Reload and Force Reload wait while a recording runs', async ({ launchApp, userDataDir }) => {
  test.setTimeout(120_000);
  enableDeterministicRecording(userDataDir);
  writeUserConfig(userDataDir, { privacy_notice_seen: true });
  const { app, page } = await launchApp({ fakeAudio: true, releaseHighlightsSeen: true });
  const support = await page.evaluate(() => (window as StenoWindow).stenoai.recording.getSystemAudioSupport());
  if (!support?.supported) {
    // eslint-disable-next-line no-console
    console.warn('[t2] SKIPPED reload while recording: renderer-driven capture unsupported on this host.');
  }
  test.skip(!support?.supported, 'system-audio path unsupported on this runner');

  await app.evaluate(({ dialog }) => {
    const boxes: string[] = ((globalThis as Boxes).reloadBoxes = []);
    dialog.showMessageBox = (async (...args: unknown[]) => {
      boxes.push((args.at(-1) as { message: string }).message);
      return { response: 0, checkboxChecked: false };
    }) as typeof dialog.showMessageBox;
  });
  const clickMenu = (label: string) =>
    app.evaluate(({ Menu, BrowserWindow }, wanted) => {
      const view = Menu.getApplicationMenu()?.items.find((i) => i.label.replace('&', '') === 'View');
      const item = view?.submenu?.items.find((i) => i.label === wanted);
      if (!item) throw new Error(`no View > ${wanted}`);
      // The main window, not a notification toast that may be showing.
      const main = BrowserWindow.getAllWindows()
        .filter((w) => !w.isDestroyed() && !w.webContents.getURL().includes('#/notification'));
      const win = main.find((w) => w.isVisible()) ?? main[0];
      if (!win) throw new Error('no main window');
      item.click(undefined, win, win.webContents);
    }, label);

  await settleSetupGate(page);
  await page.evaluate(() => { (window as StenoWindow).__beforeReload = true; });
  const started = await page.evaluate(() => (window as StenoWindow).stenoai.recording.start('Reload test'));
  expect(started.success, started.error).toBe(true);

  await clickMenu('Reload');
  await clickMenu('Force Reload');
  await expect.poll(() => app.evaluate(() => (globalThis as Boxes).reloadBoxes?.length ?? 0)).toBe(2);
  expect(await app.evaluate(() => (globalThis as Boxes).reloadBoxes)).toEqual([
    'Steno is recording', 'Steno is recording',
  ]);
  // Same document: the page was not reloaded.
  expect(await page.evaluate(() => (window as StenoWindow).__beforeReload)).toBe(true);
  expect((await page.evaluate(() => (window as StenoWindow).stenoai.recording.getQueue())).hasRecording).toBe(true);

  const stopped = await page.evaluate(() => (window as StenoWindow).stenoai.recording.stop());
  expect(stopped.success, stopped.error).toBe(true);
  // A stopped recording goes to processing, which a reload would also cut off
  // from its view: wait until that is done (it fails fast without a model).
  await expect
    .poll(async () => {
      const q = await page.evaluate(() => (window as StenoWindow).stenoai.recording.getQueue());
      return q.isProcessing || q.queueSize > 0 || q.hasRecording;
    }, { timeout: 60_000 })
    .toBe(false);

  const reloaded = page.waitForEvent('domcontentloaded');
  await clickMenu('Reload');
  await reloaded;
  expect(await page.evaluate(() => (window as StenoWindow).__beforeReload ?? false)).toBe(false);
  expect(await app.evaluate(() => (globalThis as Boxes).reloadBoxes?.length)).toBe(2);
});
