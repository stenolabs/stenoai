import { test, expect } from '../fixtures/electron';
import type { ElectronApplication, Page } from '@playwright/test';

/**
 * T1 - renderer-only, mock IPC. First-run setup and Settings > AI on a Mac
 * with little memory (STENOAI_E2E_TOTAL_MEMORY_GB=8, macOS renderer through
 * STENOAI_E2E_RENDERER_PLATFORM):
 *   - "How should Steno think?" says why a local model is not recommended,
 *     preselects nothing, suggests Cloud and offers "Set up notes later";
 *   - "Set up notes later" finishes setup without a model download
 *     (no setup-ollama-and-model call) and Settings > AI then says notes are
 *     not set up, next to the memory notice;
 *   - local can still be chosen, and its download is the smaller GGUF build;
 *   - the step fits the default window with the third card;
 *   - with nothing chosen, the arrow keys move from the focused card;
 *   - after "later", the default model can be selected in Settings > AI, which
 *     sets the notes up;
 *   - an NVFP4 build an earlier version pulled (STENOAI_E2E_MOCK_UNUSED_NVFP4)
 *     shows as the MLX model and can be deleted, but Select pulls the GGUF
 *     build and no faster-build switch is offered.
 * A Mac with 16 GB keeps the old screen: local preselected, no notice, no
 * third card. The backend side (GGUF pull on 8 GB) is in setup-model-reuse.t2,
 * and in tests/test_low_memory_mac.py.
 */

const mac = (gb: string) => ({
  mockIpc: true,
  env: {
    STENOAI_E2E_RENDERER_PLATFORM: 'darwin',
    STENOAI_E2E_TOTAL_MEMORY_GB: gb,
    STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1',
  },
});

async function toEngineStep(page: Page) {
  await page.evaluate(() => {
    window.location.hash = '#/setup';
  });
  await expect(page.getByRole('heading', { name: 'Welcome to Steno' })).toBeVisible();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'How should Steno think?' })).toBeVisible();
}

const ipcCalls = (app: ElectronApplication) =>
  app.evaluate(() => (global as unknown as { __mockIpcCalls: string[] }).__mockIpcCalls.slice());

test('a Mac with 8 GB suggests Cloud and can set up notes later', async ({ launchApp }) => {
  const { app, page } = await launchApp(mac('8'));
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]!.setContentSize(1188, 844);
  });
  await expect.poll(() => page.evaluate(() => window.innerHeight)).toBe(844);
  await toEngineStep(page);

  await expect(page.locator('[data-setup-low-memory]')).toContainText('This Mac has 8 GB of memory');
  const local = page.getByRole('radio', { name: /On this computer/ });
  const later = page.getByRole('radio', { name: /Set up notes later/ });
  await expect(local).toHaveAttribute('aria-checked', 'false');
  await expect(local).toContainText('Not recommended on this Mac');
  await expect(local).toContainText('4.3 GB');
  await expect(page.getByRole('radio', { name: /Cloud/ })).toContainText('Suggested on this Mac');
  await expect(page.getByRole('button', { name: 'Begin setup' })).toBeDisabled();

  // The step still fits the default window with the third card.
  const overflow = await page.evaluate(() => {
    const root = document.querySelector('[data-setup-stage]') as HTMLElement;
    return root.scrollHeight - root.clientHeight;
  });
  expect(overflow).toBeLessThanOrEqual(0);

  await later.click();
  await expect(later).toHaveAttribute('aria-checked', 'true');
  // In the smallest window the step scrolls, and the buttons stay reachable
  // and uncovered.
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]!.setContentSize(1024, 680);
  });
  // Only once the page has the new size, as resizeWindow in onboarding-flow.
  await expect.poll(() => page.evaluate(() => window.innerHeight)).toBe(680);
  const begin = page.getByRole('button', { name: 'Begin setup' });
  // To the middle: scrolled only as far as needed, it can end on a fractional
  // position a fifth of a pixel past the window's edge (seen under xvfb).
  await begin.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await expect(begin).toBeInViewport({ ratio: 1 });
  // Nothing covers it (a trial click checks what receives the click).
  await begin.click({ trial: true });
  await begin.click();
  await expect(page.getByRole('heading', { name: "You're ready" })).toBeVisible();
  await expect(page.locator('[data-setup-done]')).toContainText('Once notes are set up in Settings > AI, you can generate them for it.');
  const calls = await ipcCalls(app);
  expect(calls).toContain('defer-summaries');
  expect(calls).not.toContain('setup-ollama-and-model');
  // Local, so a cloud key connected earlier sends nothing out.
  expect(calls).toContain('set-ai-provider');

  await page.evaluate(() => {
    window.location.hash = '#/settings?tab=ai';
  });
  await expect(page.locator('[data-notes-not-set-up]')).toBeVisible();
  await expect(page.locator('[data-low-memory-notice]')).toContainText('This Mac has 8 GB of memory');
  // The configured default is not a choice yet: it can be selected, and that
  // sets the notes up.
  await expect(page.getByText('Selected', { exact: true })).toHaveCount(0);
  await page.getByRole('button', { name: 'Select', exact: true }).first().click();
  await expect(page.locator('[data-notes-not-set-up]')).toHaveCount(0);
  expect(await ipcCalls(app)).toContain('set-model');
});

test('with nothing chosen on 8 GB, the arrow keys start from the focused card', async ({ launchApp }) => {
  const { page } = await launchApp(mac('8'));
  await toEngineStep(page);
  const local = page.getByRole('radio', { name: /On this computer/ });
  await expect(local).toBeEnabled();
  await local.focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('radio', { name: /Cloud/ })).toHaveAttribute('aria-checked', 'true');
  await expect(local).toHaveAttribute('aria-checked', 'false');
});

test('with nothing chosen on 8 GB, ArrowLeft wraps to the last card', async ({ launchApp }) => {
  const { page } = await launchApp(mac('8'));
  await toEngineStep(page);
  const local = page.getByRole('radio', { name: /On this computer/ });
  await expect(local).toBeEnabled();
  await local.focus();
  await page.keyboard.press('ArrowLeft');
  await expect(page.getByRole('radio', { name: /Set up notes later/ })).toHaveAttribute('aria-checked', 'true');
});

test('a Mac with 8 GB can still choose a local model, the smaller build', async ({ launchApp }) => {
  const { app, page } = await launchApp(mac('8'));
  await toEngineStep(page);

  const local = page.getByRole('radio', { name: /On this computer/ });
  await local.click();
  await expect(local).toHaveAttribute('aria-checked', 'true');
  await page.getByRole('button', { name: 'Begin setup' }).click();
  await expect(page.getByRole('heading', { name: "You're ready" })).toBeVisible();
  const calls = await ipcCalls(app);
  expect(calls).toContain('setup-ollama-and-model');
  expect(calls).not.toContain('defer-summaries');
});

test('on 8 GB an unused NVFP4 build can be deleted, and is not offered to run', async ({ launchApp }) => {
  const { app, page } = await launchApp({
    ...mac('8'),
    env: { ...mac('8').env, STENOAI_E2E_MOCK_UNUSED_NVFP4: 'gemma4:e4b-it-qat' },
  });
  await page.evaluate(() => {
    window.location.hash = '#/settings?tab=ai';
  });
  const aiSection = page.locator('[data-settings-tab="ai"]');
  const card = aiSection.locator('div.rounded-\\[8px\\]', { hasText: 'gemma4:e4b-it-qat' });
  await expect(card).toBeVisible();
  await expect(card.getByText('MLX model')).toBeVisible();
  // Not a faster build to switch to, and not the model in use.
  await expect(card.getByText('Faster build available')).toHaveCount(0);
  await expect(card.getByText('Selected', { exact: true })).toHaveCount(0);
  await expect(card.getByRole('button', { name: 'Select', exact: true })).toBeVisible();
  // A model without a leftover build has no delete button.
  const other = aiSection.locator('div.rounded-\\[8px\\]', { hasText: 'gemma4:12b-it-qat' });
  await expect(other).toBeVisible();
  await expect(other.getByRole('button', { name: /Delete/ })).toHaveCount(0);

  await card.getByRole('button', { name: 'Delete unused MLX build' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('gemma4:e4b-nvfp4 (9.5 GB)');
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect
    .poll(() => app.evaluate(() => (global as unknown as { __mockDeletedModels?: string[] }).__mockDeletedModels ?? []))
    .toEqual(['gemma4:e4b-nvfp4']);
  await expect(card.getByRole('button', { name: /Delete/ })).toHaveCount(0);
  await expect(card.getByText('MLX model')).toHaveCount(0);

  // Select downloads the GGUF build, never the NVFP4 one.
  await card.getByRole('button', { name: 'Select', exact: true }).click();
  await expect
    .poll(() => app.evaluate(() => (global as unknown as { __mockPulledModels?: string[] }).__mockPulledModels ?? []))
    .toEqual(['gemma4:e4b-it-qat']);
});

test('on 8 GB the selected model\'s unused NVFP4 build can be deleted, never the model', async ({ launchApp }) => {
  const { app, page } = await launchApp({
    ...mac('8'),
    env: { ...mac('8').env, STENOAI_E2E_MOCK_UNUSED_NVFP4: 'gemma4:e2b-it-qat' },
  });
  await page.evaluate(() => {
    window.location.hash = '#/settings?tab=ai';
  });
  const aiSection = page.locator('[data-settings-tab="ai"]');
  const card = aiSection.locator('div.rounded-\\[8px\\]', { hasText: 'gemma4:e2b-it-qat' });
  await expect(card.getByText('Selected', { exact: true })).toBeVisible();
  // The badge and the button name what goes: the unused build, not the model.
  await expect(card.getByText('MLX model')).toHaveAttribute('title', 'The MLX build (gemma4:e2b-nvfp4) is not used on this Mac and can be deleted to free up disk space.');
  await expect(card.getByRole('button', { name: 'Delete model' })).toHaveCount(0);
  await card.getByRole('button', { name: 'Delete unused MLX build' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('gemma4:e2b-nvfp4 (9.5 GB)');
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect
    .poll(() => app.evaluate(() => (global as unknown as { __mockDeletedModels?: string[] }).__mockDeletedModels ?? []))
    .toEqual(['gemma4:e2b-nvfp4']);
  await expect(card.getByRole('button', { name: /Delete/ })).toHaveCount(0);
  await expect(card.getByText('MLX model')).toHaveCount(0);
  await expect(card.getByText('Selected', { exact: true })).toBeVisible();
});

test('after "Set up notes later" on 8 GB the default model\'s only NVFP4 build can be deleted', async ({ launchApp }) => {
  const env = {
    ...mac('8').env,
    STENOAI_E2E_MOCK_MODEL: 'gemma4:e4b-it-qat',
    STENOAI_E2E_MOCK_SUMMARIES_DEFERRED: '1',
    STENOAI_E2E_MOCK_UNUSED_NVFP4: 'gemma4:e4b-it-qat',
  };
  // Whether the build is offered is the backend's call, tested with and
  // without the flag in tests/test_low_memory_mac.py; this checks the card
  // and the dialog for that state.
  const { app, page } = await launchApp({ ...mac('8'), env });
  await page.evaluate(() => {
    window.location.hash = '#/settings?tab=ai';
  });
  const card = page.locator('[data-settings-tab="ai"] div.rounded-\\[8px\\]', { hasText: 'gemma4:e4b-it-qat' });
  // The default is not a choice yet, so the card is not "Selected".
  await expect(card.getByRole('button', { name: 'Select', exact: true })).toBeVisible();
  await expect(card.getByText('Selected', { exact: true })).toHaveCount(0);
  await card.getByRole('button', { name: 'Delete unused MLX build' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('gemma4:e4b-nvfp4 (9.5 GB)');
  await dialog.getByRole('button', { name: 'Delete', exact: true }).click();
  await expect
    .poll(() => app.evaluate(() => (global as unknown as { __mockDeletedModels?: string[] }).__mockDeletedModels ?? []))
    .toEqual(['gemma4:e4b-nvfp4']);
  // Choosing it afterwards downloads the GGUF build, as for any model.
  await card.getByRole('button', { name: 'Select', exact: true }).click();
  await expect
    .poll(() => app.evaluate(() => (global as unknown as { __mockPulledModels?: string[] }).__mockPulledModels ?? []))
    .toEqual(['gemma4:e4b-it-qat']);
});

test('the selected model has no delete button without an unused build', async ({ launchApp }) => {
  const { page } = await launchApp(mac('8'));
  await page.evaluate(() => {
    window.location.hash = '#/settings?tab=ai';
  });
  const card = page.locator('[data-settings-tab="ai"] div.rounded-\\[8px\\]', { hasText: 'gemma4:e2b-it-qat' });
  await expect(card.getByText('Selected', { exact: true })).toBeVisible();
  await expect(card.getByRole('button', { name: /Delete/ })).toHaveCount(0);
});

test('a Mac with 16 GB keeps local preselected, with no notice', async ({ launchApp }) => {
  const { page } = await launchApp(mac('16'));
  await toEngineStep(page);

  await expect(page.getByRole('radio', { name: /On this computer/ })).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByRole('radio', { name: /On this computer/ })).toContainText('7.5 GB');
  await expect(page.locator('[data-setup-low-memory]')).toHaveCount(0);
  await expect(page.getByRole('radio', { name: /Set up notes later/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Begin setup' })).toBeEnabled();

  await page.evaluate(() => {
    window.location.hash = '#/settings?tab=ai';
  });
  await expect(page.getByTestId('ai-provider-select')).toBeVisible();
  await expect(page.locator('[data-local-model-notices]')).toHaveCount(0);
});
