import type { Locator } from '@playwright/test';
import { test, expect } from '../fixtures/electron';
import { emitLiveSegments, type LiveSegmentInput } from '../fixtures/live-transcript';

/**
 * T1 - renderer-only, mock IPC. The live transcript panel follows new text
 * only while the view is at the end, driven through the real
 * `live-transcript-chunk` channel:
 *
 *   - scrolled up to read something earlier, a new segment leaves the view
 *     where it is,
 *   - scrolled back to the end, the next segments are followed again,
 *   - a little short of the end (within the 32 px tolerance), new text is
 *     still followed.
 */

const PILL_ENV = { STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1' };
const SESSION = 'Scroll note';

const seg = (text: string, start: number): LiveSegmentInput => ({
  text,
  start,
  end: start + 4,
  isFinal: true,
  speaker: 'You',
});

/** Distance in pixels between the bottom of the view and the end of the list. */
function gapToEnd(body: Locator) {
  return body.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);
}

/** Let the scroll event and the panel's two animation frames run. */
async function settle(body: Locator) {
  await body.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
      ),
  );
}

test('new text is followed only while the view is at the end', async ({ launchApp }) => {
  const { app, page } = await launchApp({ mockIpc: true, fakeAudio: true, env: PILL_ENV });
  await page.evaluate((name) => window.stenoai.recording.start(name), SESSION);
  await page.getByTestId('transcription-pill').getByRole('button', { name: 'Show transcript' }).click();
  const panel = page.getByTestId('live-transcript-panel');
  await expect(panel).toBeVisible();
  const body = panel.locator('.mv-live-body');

  // Enough rows that the list scrolls.
  const rows = Array.from({ length: 40 }, (_, i) => seg(`Earlier sentence number ${i + 1}`, i * 5));
  await emitLiveSegments(app, SESSION, rows);
  await expect(panel.getByText('Earlier sentence number 40')).toBeVisible();
  await expect.poll(() => gapToEnd(body)).toBeLessThan(32);
  expect(await body.evaluate((el) => el.scrollHeight > el.clientHeight * 2)).toBe(true);
  await settle(body);

  // Scrolled up to the start, a new segment does not pull the view down.
  await body.evaluate((el) => {
    el.scrollTop = 0;
  });
  await settle(body);
  await emitLiveSegments(app, SESSION, [seg('Said while reading above', 300)]);
  await expect(panel.getByText('Said while reading above')).toBeAttached();
  await settle(body);
  expect(await body.evaluate((el) => el.scrollTop)).toBe(0);

  // Back at the end, the next segments are followed again.
  await expect
    .poll(async () => {
      await body.evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await settle(body);
      return gapToEnd(body);
    })
    .toBeLessThan(32);
  const topAtEnd = await body.evaluate((el) => el.scrollTop);
  await emitLiveSegments(
    app,
    SESSION,
    Array.from({ length: 5 }, (_, i) => seg(`Said after scrolling back down ${i + 1}`, 305 + i * 5)),
  );
  await expect(panel.getByText('Said after scrolling back down 5')).toBeAttached();
  await expect.poll(() => gapToEnd(body)).toBeLessThan(32);
  expect(await body.evaluate((el) => el.scrollTop)).toBeGreaterThan(topAtEnd);

  // Scrolled up again, then back down to a little short of the end: that
  // still counts as the end, so following starts again.
  await settle(body);
  await body.evaluate((el) => {
    el.scrollTop = 0;
  });
  await settle(body);
  await body.evaluate((el) => {
    el.scrollTop = el.scrollHeight - el.clientHeight - 20;
  });
  await settle(body);
  const gapNearEnd = await gapToEnd(body);
  expect(gapNearEnd).toBeGreaterThan(10);
  expect(gapNearEnd).toBeLessThanOrEqual(32);
  const topNearEnd = await body.evaluate((el) => el.scrollTop);
  await emitLiveSegments(
    app,
    SESSION,
    Array.from({ length: 5 }, (_, i) => seg(`Said a little short of the end ${i + 1}`, 330 + i * 5)),
  );
  await expect(panel.getByText('Said a little short of the end 5')).toBeAttached();
  await expect.poll(() => gapToEnd(body)).toBeLessThan(2);
  expect(await body.evaluate((el) => el.scrollTop)).toBeGreaterThan(topNearEnd);
});
