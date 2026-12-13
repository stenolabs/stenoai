import { test, expect } from '../fixtures/electron';
import type { ElectronApplication, Page } from '@playwright/test';

/**
 * T1 - renderer-only, mock IPC. The stepped onboarding (You -> How Steno
 * thinks -> Getting ready) and its guided cloud-key step:
 *   - leaving the first screen starts the speech-model download in the
 *     background, before any engine is chosen;
 *   - Cloud shows three cards in one row (OpenRouter, Anthropic or OpenAI,
 *     LiteLLM); the shared card's Anthropic | OpenAI toggle picks the provider,
 *     and each provider's guide opens its key page;
 *   - the pasted key picks its provider from its prefix, is tested live
 *     (mock test-cloud-api answers from the key), and the outcome is spelled
 *     out: connected with a model, invalid key, no credit, offline;
 *   - Begin setup stays shut until the key connects, then finishes with the
 *     "You're ready" state.
 * The real backend side of OpenRouter (config keys + encrypted key) is in
 * ai-provider.t2.
 */

async function openSetup(page: Page) {
  await page.evaluate(() => {
    window.location.hash = '#/setup';
  });
  await expect(page.getByRole('heading', { name: 'Welcome to Steno' })).toBeVisible();
}

async function spyOnOpenExternal(app: ElectronApplication) {
  await app.evaluate(({ shell }) => {
    const state = globalThis as unknown as { openedUrls: string[] };
    state.openedUrls = [];
    shell.openExternal = async (url) => {
      state.openedUrls.push(url);
    };
  });
}

const openedUrls = (app: ElectronApplication) =>
  app.evaluate(() => (globalThis as unknown as { openedUrls: string[] }).openedUrls);

const getProvider = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { stenoai: { ai: { getProvider: () => Promise<Record<string, unknown>> } } }).stenoai.ai.getProvider(),
  );

test('the speech model starts downloading as soon as the first screen is left', async ({ launchApp }) => {
  const { app, page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_SETUP_PROGRESS: '1' },
  });
  await openSetup(page);

  // Step 1: the name is optional, so Continue works with it empty.
  const stepper = page.getByRole('list', { name: 'Setup progress' });
  await expect(stepper.locator('[aria-current="step"]')).toContainText('You');
  await expect(page.getByLabel('What should we call you?')).toHaveValue('');
  const callsBefore = await app.evaluate(() => (global as { __mockIpcCalls: string[] }).__mockIpcCalls.length);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();

  // Step 2 is showing, and the download is already running behind it.
  await expect(page.getByRole('heading', { name: 'How should Steno think?' })).toBeVisible();
  await expect(stepper.locator('[aria-current="step"]')).toContainText('How Steno thinks');
  await expect
    .poll(() =>
      app.evaluate(
        (_e, from) => (global as { __mockIpcCalls: string[] }).__mockIpcCalls.slice(from),
        callsBefore,
      ),
    )
    .toContain('setup-parakeet');
  await expect(page.locator('[data-setup-background-hint]')).toBeVisible();

  // Local is the default and needs nothing else.
  await expect(page.getByRole('radio', { name: /On this computer/ })).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByRole('button', { name: 'Begin setup' })).toBeEnabled();

  // Arrow keys move the choice (radio-group keyboard pattern).
  await page.getByRole('radio', { name: /On this computer/ }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(page.getByRole('radio', { name: /Cloud/ })).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByRole('radio', { name: /Cloud/ })).toBeFocused();

  // Back returns to step 1 without restarting anything.
  await page.getByRole('button', { name: 'Back' }).click();
  await expect(page.getByRole('heading', { name: 'Welcome to Steno' })).toBeVisible();
});

test('guided cloud keys: three cards, the Anthropic | OpenAI toggle, detection and a live test', async ({ launchApp }) => {
  const { app, page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_OPEN_EXTERNAL: '1', STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1' },
  });
  await spyOnOpenExternal(app);
  // The window's minimum width: the three cards must still sit in one row.
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]!.setContentSize(1000, 720);
  });
  await openSetup(page);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('radio', { name: /Cloud/ }).click();

  // Three cards side by side: OpenRouter, Anthropic or OpenAI, LiteLLM.
  const cards = page.locator('[data-setup-provider]');
  await expect(cards).toHaveCount(3);
  await expect(cards.nth(0)).toHaveAttribute('data-setup-provider', 'openrouter');
  await expect(cards.nth(1)).toHaveAttribute('data-setup-provider', 'keyed');
  await expect(cards.nth(2)).toHaveAttribute('data-setup-provider', 'litellm');
  await expect(cards.nth(0)).toContainText('Easiest start');
  await expect(cards.nth(0)).toContainText('One key, many models');
  await expect(cards.nth(1)).toContainText('Anthropic or OpenAI');
  await expect(cards.nth(1)).toContainText('Claude models');
  await expect(cards.nth(2)).toContainText("Your organisation's AI gateway");
  const boxes = await cards.evaluateAll((els) =>
    els.map((el) => {
      const r = el.getBoundingClientRect();
      return { top: r.top, left: r.left, right: r.right, width: r.width, overflow: el.scrollWidth > el.clientWidth };
    }),
  );
  for (const b of boxes) {
    expect(b.top).toBe(boxes[0].top);
    expect(b.width).toBeGreaterThan(150);
    expect(b.overflow).toBe(false);
  }
  expect(boxes[0].right).toBeLessThanOrEqual(boxes[1].left);
  expect(boxes[1].right).toBeLessThanOrEqual(boxes[2].left);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
  ).toBe(true);

  // OpenRouter is selected first; its key page opens from the guide below.
  await expect(cards.nth(0)).toHaveAttribute('data-selected', '');
  await page.getByRole('button', { name: 'Get a key from OpenRouter' }).click();
  await expect.poll(() => openedUrls(app)).toContain('https://openrouter.ai/settings/keys');

  // The shared card opens on Anthropic; its toggle sits inside the card.
  // Clicking anywhere on the card selects it, not just its header.
  const keyedCard = page.locator('[data-setup-provider="keyed"]');
  await keyedCard.click({ position: { x: 8, y: 8 } });
  await expect(keyedCard).toHaveAttribute('data-selected', '');
  const toggle = keyedCard.getByRole('radiogroup', { name: 'Key from' });
  const anthropic = toggle.getByRole('radio', { name: 'Anthropic' });
  const openai = toggle.getByRole('radio', { name: 'OpenAI' });
  await expect(anthropic).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('[data-setup-key-guide="anthropic"]')).toContainText('Sign in to the Claude Console');
  await page.getByRole('button', { name: 'Open Anthropic Console' }).click();
  await expect.poll(() => openedUrls(app)).toContain('https://console.anthropic.com/settings/keys');
  await openai.click();
  await expect(openai).toHaveAttribute('aria-checked', 'true');
  await expect(keyedCard).toContainText('GPT models, from the makers of ChatGPT');
  // Radio-group keyboard pattern: arrows move the choice and the focus.
  await openai.focus();
  await page.keyboard.press('ArrowLeft');
  await expect(anthropic).toHaveAttribute('aria-checked', 'true');
  await expect(anthropic).toBeFocused();
  await expect(keyedCard).toContainText('Claude models');
  await page.keyboard.press('ArrowRight');
  await expect(openai).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('[data-setup-key-guide="openai"]')).toContainText('Sign in to the OpenAI platform');
  await page.getByRole('button', { name: 'Open OpenAI dashboard' }).click();
  await expect.poll(() => openedUrls(app)).toContain('https://platform.openai.com/api-keys');

  const begin = page.getByRole('button', { name: 'Begin setup' });
  await expect(begin).toBeDisabled();
  await expect(page.getByText('Connect your API key to continue.')).toBeVisible();

  // A pasted key flips the toggle to its provider.
  const key = page.getByLabel('Paste your API key');
  await key.fill('sk-ant-api03-bad');
  await expect(anthropic).toHaveAttribute('aria-checked', 'true');
  await expect(page.locator('[data-setup-cloud-detected]')).toHaveText('Looks like an Anthropic key');

  // A rejected key says so, in plain words.
  await page.getByRole('button', { name: 'Connect' }).click();
  await expect(page.locator('[data-setup-cloud-error]')).toHaveText(
    "Anthropic didn't accept that key. Check you copied all of it, or create a new one.",
  );
  await expect(begin).toBeDisabled();

  // No credit and offline are told apart from a bad key.
  await key.fill('sk-proj-nocredit');
  await expect(openai).toHaveAttribute('aria-checked', 'true');
  await key.press('Enter');
  await expect(page.locator('[data-setup-cloud-error]')).toContainText('the OpenAI account has no credit');
  await key.fill('sk-or-v1-offline');
  await expect(page.locator('[data-setup-provider="openrouter"]')).toHaveAttribute('data-selected', '');
  await page.getByRole('button', { name: 'Connect' }).click();
  await expect(page.locator('[data-setup-cloud-error]')).toHaveText(
    "Couldn't reach OpenRouter. Check your internet connection and try again.",
  );

  // A good OpenRouter key connects with its default model, by friendly name.
  await key.fill('sk-or-v1-good');
  await page.getByRole('button', { name: 'Connect' }).click();
  await expect(page.locator('[data-setup-cloud-ok]')).toHaveText('Connected · Gemini 2.5 Flash ready');
  const tested = await app.evaluate(() => (global as { __cloudKeyTests?: { providers: string[] } }).__cloudKeyTests?.providers);
  expect(tested).toEqual(['anthropic', 'openai', 'openrouter', 'openrouter']);

  // Editing the key after a test invalidates it.
  await key.fill('sk-or-v1-good2');
  await expect(begin).toBeDisabled();
  await key.fill('sk-or-v1-good');
  await page.getByRole('button', { name: 'Connect' }).click();
  await expect(page.locator('[data-setup-cloud-ok]')).toBeVisible();

  await begin.click();
  await expect(page.getByRole('heading', { name: "You're ready" })).toBeVisible();
  await expect(page.locator('[data-setup-step="ollama"]')).toHaveAttribute('data-setup-status', 'done');
  await expect(page.locator('[data-setup-step="ollama"]')).toContainText('Connected to OpenRouter');
  await expect(page.getByRole('button', { name: 'Start your first note' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Continue to app' })).toBeVisible();

  // The choice reached the (mock) backend: cloud + openrouter + key set.
  expect(await getProvider(page)).toMatchObject({
    ai_provider: 'cloud',
    cloud_provider: 'openrouter',
    cloud_model: 'google/gemini-2.5-flash',
    cloud_api_key_set: true,
  });
  // Cloud never starts the local model download.
  const calls = await app.evaluate(() => (global as { __mockIpcCalls: string[] }).__mockIpcCalls);
  expect(calls).not.toContain('setup-ollama-and-model');
});

// The shared card saves exactly what the old Anthropic / OpenAI cards did: the
// toggled provider's own id. A key with no recognisable prefix keeps the toggle.
for (const [toggleName, providerId, model] of [
  ['Anthropic', 'anthropic', 'Claude Haiku 4.5'],
  ['OpenAI', 'openai', 'GPT-4o mini'],
] as const) {
  test(`the Anthropic or OpenAI card saves ${providerId} when ${toggleName} is toggled`, async ({ launchApp }) => {
    const { app, page } = await launchApp({
      mockIpc: true,
      env: { STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1' },
    });
    await openSetup(page);
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await page.getByRole('radio', { name: /Cloud/ }).click();
    // One click on a half of the toggle selects the card and that provider.
    await expect(page.locator('[data-setup-provider="openrouter"]')).toHaveAttribute('data-selected', '');
    await page.locator('[data-setup-keyed-toggle]').getByRole('radio', { name: toggleName }).click();
    await expect(page.locator('[data-setup-provider="keyed"]')).toHaveAttribute('data-selected', '');
    await expect(page.locator('[data-setup-provider="openrouter"]')).not.toHaveAttribute('data-selected', '');
    await expect(page.locator(`[data-setup-key-guide="${providerId}"]`)).toBeVisible();
    await page.getByLabel('Paste your API key').fill('proxy-token-123');
    await page.getByRole('button', { name: 'Connect' }).click();
    await expect(page.locator('[data-setup-cloud-ok]')).toHaveText(`Connected · ${model} ready`);
    const tested = await app.evaluate(() => (global as { __cloudKeyTests?: { providers: string[] } }).__cloudKeyTests?.providers);
    expect(tested).toEqual([providerId]);
    await page.getByRole('button', { name: 'Begin setup' }).click();
    await expect(page.getByRole('heading', { name: "You're ready" })).toBeVisible();
    expect(await getProvider(page)).toMatchObject({
      ai_provider: 'cloud',
      cloud_provider: providerId,
      cloud_api_key_set: true,
    });
  });
}

test('the ready state offers to start a first note', async ({ launchApp }) => {
  const { app, page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1' },
  });
  await openSetup(page);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('button', { name: 'Begin setup' }).click();
  await expect(page.getByRole('heading', { name: "You're ready" })).toBeVisible();
  await page.getByRole('button', { name: 'Start your first note' }).click();
  await expect.poll(() => page.evaluate(() => location.hash)).toBe('#/');
  await expect
    .poll(() => app.evaluate(() => (global as { __mockIpcCalls: string[] }).__mockIpcCalls))
    .toContain('set-privacy-notice-seen');
});

test('the custom endpoint URL has an accessible hint in Setup and Settings', async ({ launchApp }) => {
  const { page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1' },
  });
  const customEndpoint = 'Custom endpoint (LiteLLM, vLLM, …)';
  const hint = 'Any OpenAI-compatible API, such as a LiteLLM proxy your organisation runs.';
  const baseUrl = page.getByRole('textbox', { name: 'API base URL' });

  await openSetup(page);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('radio', { name: /Cloud/ }).click();
  await page.getByRole('button', { name: /^Other providers/ }).click();
  await page.locator('#setup-cloud-provider').click();
  await page.getByRole('option', { name: customEndpoint }).click();
  await expect(baseUrl).toHaveAccessibleDescription(hint);

  await page.evaluate(() => {
    window.location.hash = '#/settings?tab=ai';
  });
  await page.getByTestId('ai-provider-select').click();
  await page.getByRole('option', { name: /Cloud/ }).click();
  await page.getByTestId('cloud-service-select').click();
  await page.getByRole('option', { name: customEndpoint }).click();
  await expect(baseUrl).toHaveAccessibleDescription(hint);
});

test('Settings offers OpenRouter with friendly model names and a key link', async ({ launchApp }) => {
  const { app, page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_OPEN_EXTERNAL: '1', STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1' },
  });
  await spyOnOpenExternal(app);
  await page.evaluate(() => {
    window.location.hash = '#/settings?tab=ai';
  });
  await page.getByTestId('ai-provider-select').click();
  await page.getByRole('option', { name: /Cloud/ }).click();
  await page.getByTestId('cloud-service-select').click();
  await page.getByRole('option', { name: 'OpenRouter (many models)' }).click();
  await expect(page.getByTestId('cloud-service-select')).toContainText('OpenRouter');

  // Recommended picks are there before any connection test, by name + tier.
  const model = page.getByTestId('cloud-model-select');
  await expect(model).toContainText('Gemini 2.5 Flash');
  await model.click();
  await expect(page.getByRole('option', { name: /Claude Sonnet 4\.5/ })).toContainText('Balanced · anthropic/claude-sonnet-4.5');
  await expect(page.getByRole('option', { name: /Gemini 2\.5 Pro/ })).toContainText('Best');
  await expect(page.getByRole('option', { name: 'Custom…' })).toBeVisible();
  await page.getByRole('option', { name: /Claude Sonnet 4\.5/ }).click();
  await expect(model).toContainText('Claude Sonnet 4.5');

  await page.getByRole('button', { name: 'Get a key from OpenRouter' }).click();
  await expect.poll(() => openedUrls(app)).toContain('https://openrouter.ai/settings/keys');
});
