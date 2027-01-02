import { test, expect } from '../fixtures/electron';
import type { ElectronApplication, Page } from '@playwright/test';

/**
 * T1 - renderer-only, mock IPC. Chat after "Set up notes later" in setup
 * (STENOAI_E2E_MOCK_SUMMARIES_DEFERRED): no model may answer yet, so the Chat
 * tab and the note's Ask bar say so and link to Settings > AI instead of
 * taking a question that can only fail. Choosing a model there, or running
 * setup again, makes chat usable at once.
 */

const DEFERRED = { STENOAI_E2E_MOCK_SUMMARIES_DEFERRED: '1', STENOAI_E2E_CHAT_REPLY: 'First answer.' };
const calls = (app: ElectronApplication) =>
  app.evaluate(() => (global as unknown as { __mockIpcCalls: unknown[] }).__mockIpcCalls.map((call) =>
    typeof call === 'string' ? call : (call as { channel: string }).channel));
const go = (page: Page, hash: string) =>
  page.evaluate((target) => { window.location.hash = target; }, hash);

test('the Chat tab asks for the setup, and works once a model is chosen', async ({ launchApp }) => {
  const { page } = await launchApp({ mockIpc: true, env: DEFERRED });
  await go(page, '#/chat');
  const hint = page.getByTestId('chat-provider-required');
  const input = page.getByRole('textbox', { name: 'Ask about your notes' });
  await expect(hint).toContainText('not set up yet');
  await expect(input).toBeDisabled();

  await hint.getByRole('button').click();
  await expect(page.locator('[data-notes-not-set-up]')).toBeVisible();
  await page.getByRole('button', { name: 'Select', exact: true }).first().click();
  await expect(page.locator('[data-notes-not-set-up]')).toHaveCount(0);

  await go(page, '#/chat');
  await expect(input).toBeEnabled();
  await expect(hint).toHaveCount(0);
  await input.fill('What did we decide?');
  await input.press('Enter');
  await expect(page.getByText('First answer.')).toBeVisible();
});

test('the Ask bar of a note asks for the setup and sends nothing', async ({ launchApp }) => {
  const { app, page } = await launchApp({ mockIpc: true, env: { ...DEFERRED, STENOAI_E2E_SEED_MEETING: '1' } });
  await go(page, `#/meetings/${encodeURIComponent('epsilon_summary.json')}`);
  const bar = page.locator('[data-ask-bar]');
  const input = bar.getByPlaceholder('Ask anything…');
  await input.click();
  await expect(bar.getByTestId('chat-provider-required')).toContainText('not set up yet');
  await expect(input).toHaveAccessibleDescription(/not set up yet/);
  await input.fill('What did we decide?');
  await input.press('Enter');
  await expect(bar.getByRole('button', { name: 'Send' })).toBeDisabled();
  await expect(input).toHaveValue('What did we decide?');
  // An answer would take a moment, so look at what was sent.
  await page.waitForTimeout(500);
  expect(await calls(app)).not.toContain('chat-context-stream');
  expect(await calls(app)).not.toContain('save-chat-sessions');

  // Another provider answers as usual.
  await page.evaluate(() =>
    (window as unknown as { stenoai: { ai: { setProvider: (p: string) => Promise<unknown> } } })
      .stenoai.ai.setProvider('remote'));
  const before = (await calls(app)).length;
  await page.reload();
  await expect.poll(async () => (await calls(app)).slice(before)).toContain('get-summaries-deferred');
  await expect.poll(async () => (await calls(app)).slice(before)).toContain('get-ai-provider');
  await input.click();
  await expect(bar.getByTestId('chat-provider-required')).toHaveCount(0);
  await input.fill('What did we decide?');
  await input.press('Enter');
  await expect(bar.getByText('First answer.')).toBeVisible();
});

test('running setup again with a local model ends the hint at once', async ({ launchApp }) => {
  const { page } = await launchApp({
    mockIpc: true,
    env: { ...DEFERRED, STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1' },
  });
  await go(page, '#/chat');
  await expect(page.getByTestId('chat-provider-required')).toBeVisible();

  await go(page, '#/setup');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('radio', { name: /On this computer/ }).click();
  await page.getByRole('button', { name: 'Begin setup' }).click();
  await expect(page.getByRole('heading', { name: "You're ready" })).toBeVisible();

  await go(page, '#/chat');
  await expect(page.getByRole('textbox', { name: 'Ask about your notes' })).toBeEnabled();
  await expect(page.getByTestId('chat-provider-required')).toHaveCount(0);
});

test('"Set up notes later" shows the hint in a chat that was open before', async ({ launchApp }) => {
  const { page } = await launchApp({
    mockIpc: true,
    env: {
      STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1',
      STENOAI_E2E_RENDERER_PLATFORM: 'darwin',
      STENOAI_E2E_TOTAL_MEMORY_GB: '8',
    },
  });
  await go(page, '#/chat');
  await expect(page.getByRole('textbox', { name: 'Ask about your notes' })).toBeEnabled();

  await go(page, '#/setup');
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('radio', { name: /Set up notes later/ }).click();
  await page.getByRole('button', { name: 'Begin setup' }).click();
  await expect(page.getByRole('heading', { name: "You're ready" })).toBeVisible();

  await go(page, '#/chat');
  await expect(page.getByTestId('chat-provider-required')).toContainText('not set up yet');
  await expect(page.getByRole('textbox', { name: 'Ask about your notes' })).toBeDisabled();
});
