import type { ElectronApplication, Page } from '@playwright/test';
import { test, expect } from '../fixtures/electron';

/**
 * T1 - #164: on Windows the window has no native title bar; the caption
 * buttons are drawn over the top-right corner (main.js titleBarOverlay). The
 * renderer keeps the toolbar's controls clear of them and gives pages without
 * the toolbar a draggable strip instead. The renderer platform is overridden
 * to win32, so this runs on any host; the native overlay itself is only
 * visible on real Windows, where Chromium reports its size via
 * env(titlebar-area-*) - here the CSS fallback (138px) stands in for it.
 */

// The caption buttons keep their size on screen, so page zoom shrinks them in
// CSS pixels. Stand in for what env(titlebar-area-*) reports on Windows.
async function resizeWindow(app: ElectronApplication, page: Page, height: number, zoom: number) {
  // Not getAllWindows()[0]: a notification toast is a window too.
  await (await app.browserWindow(page)).evaluate((win, a) => {
    win.setContentSize(1000, a.height);
    win.webContents.setZoomFactor(a.zoom);
  }, { height, zoom });
  await page.evaluate((z) => {
    const style = document.documentElement.style;
    style.setProperty('--title-bar-overlay-right', `${138 / z}px`);
    style.setProperty('--title-bar-overlay-height', `${40 / z}px`);
  }, zoom);
  await expect.poll(() => page.evaluate(([w, h]) => Math.abs(window.innerWidth - w) <= 1
    && Math.abs(window.innerHeight - h) <= 1, [1000 / zoom, height / zoom])).toBe(true);
}

test('Windows: toolbar controls stay clear of the caption buttons', async ({ launchApp }) => {
  const { page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_RENDERER_PLATFORM: 'win32', STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1' },
  });

  await expect(page.locator('html')).toHaveClass(/has-title-bar-overlay/);
  await page.evaluate(() => {
    window.location.hash = '#/';
  });
  const toolbar = page.locator('.main-toolbar');
  await expect(toolbar).toBeVisible();
  const paddingRight = await toolbar.evaluate((el) => parseFloat(getComputedStyle(el).paddingRight));
  expect(paddingRight).toBeGreaterThanOrEqual(138);
  const minHeight = await toolbar.evaluate((el) => parseFloat(getComputedStyle(el).minHeight));
  expect(minHeight).toBeGreaterThanOrEqual(40);

  // The record button's right edge ends before the caption-button area.
  const button = toolbar.getByRole('button', { name: 'New note' });
  const box = await button.boundingBox();
  const width = await page.evaluate(() => window.innerWidth);
  expect(box).not.toBeNull();
  expect(box!.x + box!.width).toBeLessThanOrEqual(width - 138);
});

test('Windows: a narrow, zoomed window keeps every control out of the caption buttons', async ({ launchApp }) => {
  const { page, app } = await launchApp({
    mockIpc: true,
    env: {
      STENOAI_E2E_RENDERER_PLATFORM: 'win32',
      STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1',
      STENOAI_E2E_SEED_MEETING: '1',
    },
  });
  // The widest sidebar a user can drag.
  await page.evaluate(() => localStorage.setItem('steno-sidebar-width', '480'));
  await page.reload();
  await page.evaluate(() => {
    window.location.hash = `#/meetings/${encodeURIComponent('epsilon_summary.json')}`;
  });
  const resize = (height: number, zoom: number) => resizeWindow(app, page, height, zoom);
  // Polled: the sidebar animates its width.
  const expectClear = (selector: string, name: string) =>
    expect.poll(() => page.evaluate((s) => {
      const box = document.querySelector(s)!.getBoundingClientRect();
      const root = getComputedStyle(document.documentElement);
      const left = window.innerWidth - parseFloat(root.getPropertyValue('--title-bar-overlay-right'));
      const bottom = parseFloat(root.getPropertyValue('--title-bar-overlay-height'));
      return (box.right <= left || box.top >= bottom) && box.top >= 0 && box.right <= window.innerWidth;
    }, selector), { message: name }).toBe(true);

  const views: Array<[number, number]> = [[640, 1], [640, 1.5], [600, 1.5], [640, 1.75]];
  await page.getByTestId('transcript-toggle').click();
  await expect(page.locator('[data-transcript-bar]')).toBeVisible();
  for (const [height, zoom] of views) {
    await resize(height, zoom);
    await expectClear('[data-transcript-bar] .mv-transcript-head button:last-child', `transcript at ${height}px, ${zoom}`);
    await expectClear('.record-btn', `new note at ${height}px, ${zoom}`);
  }
  await page.evaluate(() => (window as any).stenoai.recording.start('Note', 'manual', null));
  await expect(page.locator('.record-btn.is-recording')).toBeVisible();
  for (const [height, zoom] of views) {
    await resize(height, zoom);
    await expectClear('.record-btn', `recording at ${height}px, ${zoom}`);
  }
});

test('Windows: the drag strip stays clear of the live transcript in a short, zoomed window', async ({ launchApp }) => {
  const { app, page } = await launchApp({
    mockIpc: true,
    fakeAudio: true,
    env: { STENOAI_E2E_RENDERER_PLATFORM: 'win32', STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1' },
  });
  // The recording page has the strip instead of the toolbar. It would swallow
  // clicks on the panel's buttons.
  await page.evaluate(() => { window.location.hash = '#/'; });
  await page.locator('.record-btn').click();
  await expect(page.locator('.title-bar-spacer')).toBeVisible();
  await page.getByTestId('transcription-pill').getByRole('button', { name: 'Show transcript' }).click();
  const button = page.getByTestId('live-transcript-panel').getByRole('button', { name: 'Minimize transcript' });
  await expect(button).toBeVisible();
  for (const [height, zoom] of [[640, 1], [600, 1.5], [600, 1.75]]) {
    await resizeWindow(app, page, height, zoom);
    await expect.poll(async () => {
      const strip = (await page.locator('.title-bar-spacer').boundingBox())!;
      return (await button.boundingBox())!.y - (strip.y + strip.height);
    }, { message: `live transcript at ${height}px, ${zoom}` }).toBeGreaterThanOrEqual(0);
  }
});

test('Windows: dragging a sidebar the window has narrowed keeps the chosen width', async ({ launchApp }) => {
  const { page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_RENDERER_PLATFORM: 'win32', STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1' },
  });
  await page.evaluate(() => localStorage.setItem('steno-sidebar-width', '480'));
  await page.reload();
  await page.evaluate(() => { window.location.hash = '#/'; });
  // Leaves the sidebar this much room, as a small or zoomed window does.
  const leaveRoom = (room: number) => page.evaluate((px) => document.documentElement.style.setProperty(
    '--title-bar-overlay-right', `${window.innerWidth - 235 - px}px`), room);
  await leaveRoom(350);
  const sidebar = page.locator('[data-sidebar]');
  const width = async () => Math.round((await sidebar.boundingBox())!.width);
  const chosen = () => page.evaluate(() => localStorage.getItem('steno-sidebar-width'));
  await expect.poll(width).toBe(350);

  // Out and back in one drag: nothing was chosen, so 480 stays.
  await page.mouse.move(348, 400);
  await page.mouse.down();
  await page.mouse.move(300, 400);
  await expect.poll(width).toBe(302);
  await page.mouse.move(360, 400);
  await page.mouse.up();
  await expect.poll(width).toBe(350);
  expect(await chosen()).toBe('480');

  // Below the minimum width a drag cannot make it any narrower.
  await leaveRoom(200);
  await expect.poll(width).toBe(200);
  await page.mouse.move(198, 400);
  await page.mouse.down();
  await page.mouse.move(150, 400);
  await page.mouse.up();
  expect(await chosen()).toBe('480');

  await leaveRoom(350);
  await expect.poll(width).toBe(350);

  // A drag that ends narrower is a choice.
  await page.mouse.move(348, 400);
  await page.mouse.down();
  await page.mouse.move(298, 400);
  await page.mouse.up();
  await expect.poll(width).toBe(300);
  expect(await chosen()).toBe('300');

  // Narrowed by a fraction of a pixel, a drag to the right changes nothing.
  await leaveRoom(299.75);
  await expect.poll(async () => (await sidebar.boundingBox())!.width).toBeLessThan(299.9);
  await page.mouse.move(298, 400);
  await page.mouse.down();
  await page.mouse.move(318, 400);
  await page.mouse.up();
  expect(await chosen()).toBe('300');
});

test('Windows: setup gets a drag strip above its own scroll area', async ({ launchApp }) => {
  // No model installed, so the first-run gate opens setup, a page without the
  // toolbar. The strip must not float over scrolling content: a drag region
  // swallows clicks on whatever slides beneath it.
  const { page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_RENDERER_PLATFORM: 'win32' },
  });
  await expect(page.locator('html')).toHaveAttribute('data-setup-gate', 'setup');

  const strip = page.locator('.title-bar-spacer');
  await expect(strip).toBeVisible();
  const style = await strip.evaluate((el) => {
    const cs = getComputedStyle(el);
    return {
      height: parseFloat(cs.height),
      position: cs.position,
      region: cs.getPropertyValue('-webkit-app-region') || cs.getPropertyValue('app-region'),
    };
  });
  expect(style).toEqual({ height: 40, position: 'static', region: 'drag' });

  // The page itself does not scroll; its content area below the strip does.
  const scroller = strip.locator('xpath=following-sibling::div[1]');
  await expect(scroller).toHaveCSS('overflow-y', 'auto');
  const stripBox = await strip.boundingBox();
  const scrollerBox = await scroller.boundingBox();
  expect(scrollerBox!.y).toBeGreaterThanOrEqual(stripBox!.y + stripBox!.height);
});

test('macOS and Linux keep their layout', async ({ launchApp }) => {
  for (const platform of ['darwin', 'linux']) {
    const { page, app } = await launchApp({
      mockIpc: true,
      env: { STENOAI_E2E_RENDERER_PLATFORM: platform, STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1' },
    });
    await expect(page.locator('html')).not.toHaveClass(/has-title-bar-overlay/);
    await page.evaluate(() => {
      window.location.hash = '#/';
    });
    const paddingRight = await page
      .locator('.main-toolbar')
      .evaluate((el) => parseFloat(getComputedStyle(el).paddingRight));
    expect(paddingRight).toBe(20);
    await app.close();
  }
});
