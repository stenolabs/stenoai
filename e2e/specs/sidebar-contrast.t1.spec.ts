import { test, expect } from '../fixtures/electron';
import type { Locator } from '@playwright/test';

/**
 * T1 — renderer-only, mock IPC, all platforms. The small grey text in the
 * sidebar (search label, shortcut hint, note counts) stays readable: at least
 * 4.5:1 against what is painted behind it (WCAG AA), in light and dark, and
 * for the counts also on the highlighted row.
 */

const AA_NORMAL_TEXT = 4.5;

/** Contrast of an element's text against the backgrounds stacked behind it. */
function contrast(target: Locator): Promise<number> {
  return target.evaluate((el) => {
    type Rgba = [number, number, number, number];
    const parse = (css: string): Rgba => {
      const match = /^rgba?\(([^)]+)\)$/.exec(css);
      if (!match) throw new Error(`Unexpected colour: ${css}`);
      const [r, g, b, a = 1] = match[1].split(/[\s,/]+/).filter(Boolean).map(Number);
      return [r, g, b, a];
    };
    const over = (top: Rgba, below: Rgba): Rgba => [
      ...([0, 1, 2] as const).map((i) => top[i] * top[3] + below[i] * (1 - top[3])),
      1,
    ] as Rgba;
    const luminance = (c: Rgba) => {
      const [r, g, b] = c.slice(0, 3).map((v) => {
        const s = v / 255;
        return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };

    // elementsFromPoint, not the ancestors: the sidebar paints its background
    // on a sibling layer, and the shortcut hint lies on top of the search
    // field. pointer-events: none hides an element from it, so lift that.
    const style = document.createElement('style');
    style.textContent = '* { pointer-events: auto !important; }';
    document.head.append(style);
    const box = el.getBoundingClientRect();
    const stack = document.elementsFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    style.remove();
    const from = stack.indexOf(el);
    if (from < 0) throw new Error('The element is not on screen');

    const background = stack
      .slice(from)
      .reverse()
      .reduce<Rgba>((below, node) => over(parse(getComputedStyle(node).backgroundColor), below), [255, 255, 255, 1]);
    const text = over(parse(getComputedStyle(el).color), background);
    const [light, dark] = [luminance(text), luminance(background)].sort((a, b) => b - a);
    return (light + 0.05) / (dark + 0.05);
  });
}

for (const theme of ['light', 'dark'] as const) {
  test(`sidebar text keeps 4.5:1 contrast in ${theme} mode`, async ({ launchApp }) => {
    const { page } = await launchApp({
      mockIpc: true,
      env: {
        STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1',
        STENOAI_E2E_SEED_FOLDERS: '1',
        STENOAI_E2E_SEED_MEETINGS: '1',
      },
    });
    // Otherwise a check could pass on a colour that is still fading over.
    await page.addStyleTag({ content: '* { transition: none !important; }' });
    await page.emulateMedia({ colorScheme: theme, reducedMotion: 'reduce' });
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await page.evaluate(() => { window.location.hash = '#/'; });

    const search = page.getByTestId('sidebar-search-trigger');
    const allNotes = page.getByRole('button', { name: /^All notes/ });
    const folder = page.getByTestId('sidebar-folder').first();
    const allNotesCount = allNotes.locator('span').nth(1);
    const folderCount = folder.locator('span').nth(1);
    // The count of all notes appears once the notes have loaded.
    await expect(allNotesCount).toHaveText('3');
    await expect(folderCount).toHaveText('0');
    const readable = async (name: string, target: Locator) => {
      await expect(target, name).toBeVisible();
      expect(await contrast(target), name).toBeGreaterThanOrEqual(AA_NORMAL_TEXT);
    };

    await readable('search label', search);
    await readable('search shortcut', search.locator('xpath=following-sibling::span'));
    await readable('count of all notes', allNotesCount);
    await readable('count of a folder', folderCount);

    // The highlighted row has a darker background than the sidebar.
    await page.evaluate(() => { window.location.hash = '#/meetings'; });
    await expect(allNotes).toHaveAttribute('aria-current', 'page');
    await readable('count on the active row', allNotesCount);
    await page.evaluate(() => { window.location.hash = '#/folders/f-sales'; });
    await expect(folder).toHaveAttribute('aria-current', 'page');
    await readable('count on the active folder', folderCount);
  });
}
