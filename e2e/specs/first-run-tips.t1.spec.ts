import { test, expect } from '../fixtures/electron';

/**
 * T1 — first-run tips (components/FirstRunTips.tsx, lib/tips.ts). Tips are off
 * for the rest of the suite; STENOAI_E2E_TIPS=1 turns them on here.
 */

const SHOTS = process.env.STENOAI_E2E_SHOTS_DIR;
const env = { STENOAI_E2E_TIPS: '1' };

test('a tip appears once, dismisses, and stays dismissed after a reload', async ({ launchApp }) => {
  const { page } = await launchApp({ mockIpc: true, env });
  await page.evaluate(() => { window.location.hash = '#/chat'; });

  const tip = page.getByTestId('first-run-tip');
  await expect(tip).toBeVisible();
  await expect(tip).toHaveAttribute('data-tip-id', 'chat-slash');
  await expect(tip.getByText('Type / for recipes')).toBeVisible();
  // Only ever one at a time.
  await expect(tip).toHaveCount(1);
  await expect(tip).toBeInViewport();
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/polish-tip-chat.png` });

  await tip.getByRole('button', { name: 'Got it' }).click();
  await expect(tip).toHaveCount(0);

  await page.reload();
  await page.waitForSelector('[data-app-ready]');
  await page.evaluate(() => { window.location.hash = '#/chat'; });
  await expect(page.getByRole('textbox', { name: 'Ask about your notes' })).toBeVisible();
  // Give the tip's anchor poll (400 ms) time to have found the composer.
  await page.waitForTimeout(1200);
  await expect(tip).toHaveCount(0);
});

test('Connect shows its own tip once the actions heading is on screen', async ({ launchApp }) => {
  const { page } = await launchApp({ mockIpc: true, env });
  await page.evaluate(() => { window.location.hash = '#/connect'; });
  // Nothing is connected: the intro's one next step jumps to the actions.
  await page.getByRole('button', { name: 'Connect an app' }).click();
  // The intro's jump scrolls smoothly, which can stall on a slow CI runner;
  // the tip shows only once its anchor is in view, so put the heading on
  // screen ourselves before asserting.
  const heading = page.locator('#connect-actions-heading');
  await heading.scrollIntoViewIfNeeded();
  await expect(heading).toBeInViewport();
  const tip = page.getByTestId('first-run-tip');
  await expect(tip).toHaveAttribute('data-tip-id', 'connect-actions');
  await expect(tip).toBeVisible();
});

test('a tip steps aside while a dialog is open', async ({ launchApp }) => {
  const { page } = await launchApp({ mockIpc: true, env });
  await page.evaluate(() => { window.location.hash = '#/chat'; });
  const tip = page.getByTestId('first-run-tip');
  await expect(tip).toBeVisible();
  await page.keyboard.press('ControlOrMeta+k');
  await expect(page.getByRole('dialog').first()).toBeVisible();
  await expect(tip).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(tip).toBeVisible();
});

test('a note with notes shows the editing tip at its body', async ({ launchApp }) => {
  const { page } = await launchApp({
    mockIpc: true,
    env: { ...env, STENOAI_E2E_SEED_MEETING: '1', STENOAI_E2E_EDIT_MARKDOWN: '1' },
  });
  await page.evaluate(() => { window.location.hash = `#/meetings/${encodeURIComponent('epsilon_summary.md')}`; });
  await expect(page.getByTestId('inline-note')).toBeVisible();
  const tip = page.getByTestId('first-run-tip');
  await expect(tip).toHaveAttribute('data-tip-id', 'note-edit');
  await expect(tip).toBeVisible();
});

type Page = import('@playwright/test').Page;

// Whether the point at the middle of each control is the control itself.
async function reachable(page: Page, ids: string[]) {
  return page.evaluate((list) => list.map((id) => {
    const el = document.querySelector(`[data-testid="${id}"]`);
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return !!hit && el.contains(hit);
  }), ids);
}

// Where the tip is placed: its style, not its box, which eases into a new
// place for a moment.
function placement(page: Page) {
  return page.evaluate(() => {
    const card = document.querySelector('[data-testid="first-run-tip"]') as HTMLElement | null;
    return card && card.style.visibility !== 'hidden' ? `${card.style.top} ${card.style.left}` : 'hidden';
  });
}

// Waits until the tip shows and its place stayed the same over two readings
// (its anchor poll runs every 400 ms), other than `not`; returns that place.
async function settledPlacement(page: Page, not?: string) {
  let last = '';
  let settled = '';
  await expect.poll(async () => {
    const now = await placement(page);
    const stable = now === last && now !== 'hidden' && now !== not;
    last = now;
    if (stable) settled = now;
    return stable;
  }, { intervals: [450], timeout: 15_000 }).toBe(true);
  return settled;
}

// Right above the note body sit the My notes / Summary toggle and its menu
// arrow: the tip must leave both reachable, in the smallest window (1000x600,
// app/main.js), a small one and the usual one, where a long note leaves no
// room below it.
for (const [width, height] of [[1000, 600], [1024, 680], [1188, 844]] as const) {
  test(`the editing tip leaves the note view toggle free at ${width}x${height}`, async ({ launchApp }) => {
    const { app, page } = await launchApp({
      mockIpc: true,
      env: { ...env, STENOAI_E2E_SEED_MEETING: '1', STENOAI_E2E_EDIT_MARKDOWN: '1' },
    });
    await app.evaluate(({ BrowserWindow }, [w, h]) => {
      BrowserWindow.getAllWindows()[0]!.setContentSize(w, h);
    }, [width, height]);
    await expect.poll(() => page.evaluate(() => window.innerHeight)).toBe(height);
    await page.evaluate(() => { window.location.hash = `#/meetings/${encodeURIComponent('epsilon_summary.md')}`; });
    // A long note, as most are: no room below it in either window.
    await page.addStyleTag({ content: '[data-tip-anchor="note-body"] { min-height: 1200px; }' });
    const tip = page.getByTestId('first-run-tip');
    await expect(tip).toHaveAttribute('data-tip-id', 'note-edit');
    await settledPlacement(page);
    await expect(tip).toBeInViewport({ ratio: 1 });
    // Nothing lies over the toggle or its arrow where they are now: no click
    // here, since Playwright's would scroll first.
    await expect.poll(() => reachable(page, ['tab-notes', 'tab-summary', 'note-view-menu-trigger']))
      .toEqual([true, true, true]);
    // Not even an edge of the toggle is covered.
    await expect.poll(() => page.evaluate(() => {
      const a = document.querySelector('[data-testid="first-run-tip"]')!.getBoundingClientRect();
      const b = document.querySelector('[data-testid="note-view-toggle"]')!.getBoundingClientRect();
      return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
    })).toBe(false);
    await expect(tip).toBeVisible();
    // Summary is open: switching to My notes works with the tip showing.
    await page.getByTestId('tab-notes').click();
    await expect(page.getByTestId('tab-notes')).toHaveAttribute('aria-selected', 'true');
  });
}

test('a scrolled note moves the editing tip along, below the toolbar', async ({ launchApp }) => {
  const { app, page } = await launchApp({
    mockIpc: true,
    env: { ...env, STENOAI_E2E_SEED_MEETING: '1', STENOAI_E2E_EDIT_MARKDOWN: '1' },
  });
  await app.evaluate(({ BrowserWindow }) => { BrowserWindow.getAllWindows()[0]!.setContentSize(1024, 680); });
  await expect.poll(() => page.evaluate(() => window.innerHeight)).toBe(680);
  await page.evaluate(() => { window.location.hash = `#/meetings/${encodeURIComponent('epsilon_summary.md')}`; });
  await page.addStyleTag({ content: '[data-tip-anchor="note-body"] { min-height: 1200px; }' });
  const before = await settledPlacement(page);
  // Scroll the note's top well under the toolbar.
  const [scrolled, bodyTop, areaTop] = await page.evaluate(() => {
    const body = document.querySelector('[data-tip-anchor="note-body"]')!;
    let area = body.parentElement;
    while (area && !['auto', 'scroll'].includes(getComputedStyle(area).overflowY)) area = area.parentElement;
    area!.scrollTop = 500;
    return [area!.scrollTop, body.getBoundingClientRect().top, area!.getBoundingClientRect().top];
  });
  expect(scrolled).toBe(500);
  expect(bodyTop).toBeLessThan(areaTop);
  // It follows the note to a new place, at the top of what is visible of it,
  // not over the toolbar.
  const after = await settledPlacement(page, before);
  const top = parseFloat(after);
  expect(top).toBeGreaterThanOrEqual(areaTop);
  expect(top).toBeLessThan(areaTop + 40);
});
