import { test, expect } from '../fixtures/electron';
import type { ElectronApplication, Page } from '@playwright/test';
import { settleSetupGate } from '../fixtures/setup-gate';

/**
 * T1 - renderer-only, mock IPC. The stepped onboarding (You -> How Steno
 * thinks -> Getting ready) and its guided cloud-key step:
 *   - leaving the first screen starts the speech-model download in the
 *     background, once the transcription choice is saved;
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
  await expect(page.getByRole('radio', { name: /Parakeet TDT v3/ })).toBeDisabled();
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
  ['OpenAI', 'openai', 'GPT-6 Luna'],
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

// Setup also opens for an existing install whose transcription is not ready.
for (const [provider, name] of [
  ['cloud', 'OpenAI'],
  ['remote', 'Private Server'],
  ['adapter', 'Organisation'],
] as const) {
  test(`a configured ${provider} provider is kept without a download`, async ({ launchApp }) => {
    const { app, page } = await launchApp({
      mockIpc: true,
      env: { STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1' },
    });
    await page.evaluate(async (p) => {
      const { stenoai } = window as unknown as {
        stenoai: {
          ai: { setProvider: (p: string) => Promise<unknown> };
          org: { login: (url: string, email: string, password: string) => Promise<unknown> };
        };
      };
      if (p === 'adapter') await stenoai.org.login('https://org.example', 'user@example.com', 'test');
      else await stenoai.ai.setProvider(p);
    }, provider);
    await page.reload();
    await openSetup(page);
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    const keep = page.getByRole('radio', { name: /Keep current setting/ });
    await expect(keep).toBeChecked();
    await expect(keep).toContainText(name);
    await expect(page.locator('[data-engine]')).toHaveCount(1);
    await page.getByRole('button', { name: 'Begin setup' }).click();
    await expect(page.getByRole('heading', { name: "You're ready" })).toBeVisible();
    expect(await getProvider(page)).toMatchObject({ ai_provider: provider });
    expect(await app.evaluate(() => (global as unknown as { __mockIpcCalls: string[] }).__mockIpcCalls))
      .not.toContain('setup-ollama-and-model');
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
  const customEndpoint = 'Custom endpoint (vLLM, LM Studio, …)';
  const hint = 'Any OpenAI-compatible API, such as a server your organisation runs.';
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

/** Content-size the window and wait for the renderer to see it. */
async function resizeWindow(app: ElectronApplication, page: Page, width: number, height: number) {
  await app.evaluate(
    ({ BrowserWindow }, [w, h]) => {
      BrowserWindow.getAllWindows()[0]!.setContentSize(w!, h!);
    },
    [width, height],
  );
  await expect.poll(() => page.evaluate(() => window.innerHeight)).toBe(height);
}

/** How far the setup screen overflows its window, in px (<= 0 fits). */
const setupOverflow = (page: Page) =>
  page.evaluate(() => {
    const root = document.querySelector('[data-setup-stage]') as HTMLElement;
    return root.scrollHeight - root.clientHeight;
  });

// The default window is 1188x844 (main.js). Linux shows a classic scrollbar for
// any overflow and a scrollable first screen reads as unfinished, so each step
// must fit outright. On Linux 800 leaves room for a desktop's title bar. macOS
// (hiddenInset) and Windows (frameless, caption buttons over the page) have
// none: the page is the whole window, with its own title-bar band inside it,
// so there the window's own 844 count.
for (const [platform, height] of [['darwin', 844], ['win32', 844], ['linux', 800]] as const) {
  test(`setup fits the default window on every step, with no scrolling (${platform})`, async ({ launchApp }) => {
    const { app, page } = await launchApp({
      mockIpc: true,
      env: { STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1', STENOAI_E2E_RENDERER_PLATFORM: platform },
    });
    await resizeWindow(app, page, 1188, height);
    await openSetup(page);
    const speakers = page.locator('[data-setup-speakers-opt-in]');
    if (platform === 'win32') await expect(speakers).toHaveCount(0);
    else await expect(speakers).toBeVisible();
    expect(await setupOverflow(page), 'step 1 (You)').toBeLessThanOrEqual(0);

    await expect(page.getByRole('radio', { name: /Cloud API/ })).toBeEnabled();
    await page.getByText('Cloud API', { exact: true }).click();
    await expect(page.getByLabel('API base URL')).toBeVisible();
    await expect(page.getByLabel('API key', { exact: true })).toBeInViewport();
    await expect(page.getByRole('button', { name: 'Continue', exact: true })).toBeInViewport();
    expect(await setupOverflow(page), 'step 1 (Cloud API)').toBeLessThanOrEqual(0);
    await page.getByText('Parakeet TDT v3', { exact: true }).click();
    await page.getByRole('button', { name: 'Continue', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'How should Steno think?' })).toBeVisible();
    expect(await setupOverflow(page), 'step 2 (How Steno thinks)').toBeLessThanOrEqual(0);

    await page.getByRole('button', { name: 'Begin setup' }).click();
    await expect(page.getByRole('heading', { name: "You're ready" })).toBeVisible();
    expect(await setupOverflow(page), 'step 3 (ready)').toBeLessThanOrEqual(0);
  });
}

test('the setup footer rests on the bottom edge without the dock fade over it', async ({ launchApp }) => {
  // The empty bottom dock paints a fade band over the window's lowest ~96px.
  // Setup's footer (debug console, report link) sits exactly there, so the
  // fade is off on /setup and the report link reads at full strength.
  const { page } = await launchApp({ mockIpc: true });
  // Control: the fade is there where the dock is used, so the check below
  // cannot pass just because the marker went missing.
  // Let the first-run gate finish first, so its redirect to /setup cannot land
  // after the navigation below.
  await settleSetupGate(page);
  await page.evaluate(() => {
    window.location.hash = '#/meetings';
  });
  await expect(page).toHaveURL(/#\/meetings$/);
  await expect(page.locator('[data-dock-fade]')).toHaveCount(1);
  await openSetup(page);
  await expect(page.locator('[data-dock-fade]')).toHaveCount(0);
  const report = page.getByRole('link', { name: 'Report an issue' });
  await expect(report).toBeInViewport();
  const bottomGap = await report.evaluate((el) => window.innerHeight - el.getBoundingClientRect().bottom);
  // It really is in the band the fade used to cover.
  expect(bottomGap).toBeLessThan(96);
});

test('a window at its minimum size still reaches everything by scrolling', async ({ launchApp }) => {
  const { app, page } = await launchApp({ mockIpc: true });
  await resizeWindow(app, page, 1000, 600);
  await openSetup(page);

  const layout = await page.evaluate(() => {
    const root = document.querySelector('[data-setup-stage]') as HTMLElement;
    const doc = document.scrollingElement as HTMLElement;
    return {
      clean: root.classList.contains('scrollbar-clean'),
      overflowY: getComputedStyle(root).overflowY,
      rootOverflows: root.scrollHeight > root.clientHeight,
      pageOverflow: doc.scrollHeight - doc.clientHeight,
    };
  });
  // At this size the content cannot fit, so this really exercises scrolling.
  expect(layout.rootOverflows).toBe(true);
  // The setup container scrolls (with the hover-only scrollbar), never the page.
  expect(layout.clean).toBe(true);
  expect(layout.overflowY).toBe('auto');
  expect(layout.pageOverflow).toBeLessThanOrEqual(0);

  // The heading is not clipped above the fold, and Continue and the footer are
  // reachable by scrolling.
  await expect(page.getByRole('heading', { name: 'Welcome to Steno' })).toBeInViewport();
  await page.getByRole('button', { name: 'Continue', exact: true }).scrollIntoViewIfNeeded();
  await expect(page.getByRole('button', { name: 'Continue', exact: true })).toBeInViewport();
  await page.getByText('Report an issue').scrollIntoViewIfNeeded();
  await expect(page.getByText('Report an issue')).toBeInViewport();
});

const launchWrites = (app: ElectronApplication) =>
  app.evaluate(() => (globalThis as unknown as { __mockLaunchOnLoginWrites: boolean[] }).__mockLaunchOnLoginWrites);

test('a Flatpak is not offered launch on login, in Setup or Settings', async ({ launchApp }) => {
  // The mock answers like main.js under Flatpak: not supported, off. Only a
  // Linux renderer asks, so pin it (the T1 suite also runs on other OSes).
  const { app, page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_MOCK_LAUNCH_ON_LOGIN_UNSUPPORTED: '1', STENOAI_E2E_RENDERER_PLATFORM: 'linux' },
  });
  await settleSetupGate(page);
  await openSetup(page);
  await expect(page.locator('[data-setup-telemetry]')).toBeVisible();
  await expect(page.locator('[data-setup-launch]')).toHaveCount(0);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'How should Steno think?' })).toBeVisible();

  await page.evaluate(() => {
    window.location.hash = '#/settings?tab=general';
  });
  const toggle = page.getByRole('switch', { name: 'Launch on login' });
  await expect(toggle).toBeDisabled();
  await expect(toggle).not.toBeChecked();
  await expect(page.getByText('Not available in the Flatpak version yet.', { exact: false })).toBeVisible();
  expect(await launchWrites(app)).toEqual([]);
});

async function continueBackContinue(page: Page) {
  const engine = page.getByRole('heading', { name: 'How should Steno think?' });
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(engine).toBeVisible();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Welcome to Steno' })).toBeVisible();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(engine).toBeVisible();
}

test('launch on login: Setup writes only a toggle, once, never on the way out', async ({ launchApp }) => {
  // The switch shows what is registered, so leaving with it untouched has
  // nothing to write, and going back and forth adds nothing.
  const { app, page } = await launchApp({ mockIpc: true });
  await settleSetupGate(page);
  await openSetup(page);
  const toggle = page.locator('[data-setup-launch]').getByRole('switch');
  await expect(toggle).toBeEnabled();
  await expect(toggle).toBeChecked();
  await continueBackContinue(page);
  expect(await launchWrites(app)).toEqual([]);

  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await continueBackContinue(page);
  expect(await launchWrites(app)).toEqual([false]);
});

test('launch on login: Continue before the setting loads writes nothing', async ({ launchApp }) => {
  // Linux before an explicit choice: off, and slow to read.
  const { app, page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_MOCK_LAUNCH_ON_LOGIN: '0', STENOAI_E2E_MOCK_LAUNCH_ON_LOGIN_DELAY_MS: '3000' },
  });
  await settleSetupGate(page);
  await openSetup(page);
  const toggle = page.locator('[data-setup-launch]').getByRole('switch');
  await expect(toggle).toBeDisabled();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'How should Steno think?' })).toBeVisible();
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(toggle).toBeEnabled({ timeout: 10_000 });
  await expect(toggle).not.toBeChecked();
  expect(await launchWrites(app)).toEqual([]);
});

test('during a recording the setup footer clears the recording dock', async ({ launchApp }) => {
  // Setup reopened from Settings while recording: the dock (pill + opaque
  // band) is back on the bottom edge, so the footer must end above it.
  const { page } = await launchApp({ mockIpc: true, fakeAudio: true });
  await settleSetupGate(page);
  await page.evaluate(() => window.stenoai.recording.start('Test note'));
  await expect(page.getByTestId('transcription-pill')).toBeVisible();
  await openSetup(page);
  await expect(page.getByTestId('transcription-pill')).toBeVisible();
  await page.evaluate(() => {
    const root = document.querySelector('[data-setup-stage]') as HTMLElement;
    root.scrollTop = root.scrollHeight;
  });
  const gap = await page.evaluate(() => {
    const link = [...document.querySelectorAll('a')].find((a) => a.textContent === 'Report an issue')!;
    const dock = document.querySelector('[data-dock-fade]')!.parentElement!;
    return dock.getBoundingClientRect().top - link.getBoundingClientRect().bottom;
  });
  expect(gap).toBeGreaterThanOrEqual(0);
});

test('on macOS setup keeps a title-bar band clear of the traffic lights', async ({ launchApp }) => {
  // hiddenInset puts the traffic lights inside the page. Setup reserves the
  // same draggable top band as the sidebar (sb-top), and its scrolling area
  // starts below it, so a step that overflows can never slide under them.
  const { app, page } = await launchApp({ mockIpc: true, env: { STENOAI_E2E_RENDERER_PLATFORM: 'darwin' } });
  await resizeWindow(app, page, 1000, 600);
  await openSetup(page);
  const layout = await page.evaluate(() => {
    const band = document.querySelector('[data-setup-titlebar]') as HTMLElement | null;
    const root = document.querySelector('[data-setup-stage]') as HTMLElement;
    root.scrollTop = 100;
    return {
      bandBottom: band?.getBoundingClientRect().bottom ?? 0,
      drag: band ? getComputedStyle(band).getPropertyValue('-webkit-app-region') : null,
      rootTop: root.getBoundingClientRect().top,
    };
  });
  expect(layout.drag).toBe('drag');
  expect(layout.bandBottom).toBeGreaterThanOrEqual(40);
  expect(layout.rootTop).toBeGreaterThanOrEqual(layout.bandBottom);
});

test('without traffic lights setup has no title-bar band', async ({ launchApp }) => {
  const { page } = await launchApp({ mockIpc: true, env: { STENOAI_E2E_RENDERER_PLATFORM: 'linux' } });
  await openSetup(page);
  await expect(page.locator('[data-setup-titlebar]')).toHaveCount(0);
});
