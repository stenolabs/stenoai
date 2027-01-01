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
 *   - the step fits the default window with the third card.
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
  await page.getByRole('button', { name: 'Begin setup' }).click();
  await expect(page.getByRole('heading', { name: "You're ready" })).toBeVisible();
  const calls = await ipcCalls(app);
  expect(calls).toContain('defer-summaries');
  expect(calls).not.toContain('setup-ollama-and-model');

  await page.evaluate(() => {
    window.location.hash = '#/settings?tab=ai';
  });
  await expect(page.locator('[data-notes-not-set-up]')).toBeVisible();
  await expect(page.locator('[data-low-memory-notice]')).toContainText('This Mac has 8 GB of memory');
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
