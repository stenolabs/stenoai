import { test, expect } from '../fixtures/electron';
import type { ElectronApplication, Page } from '@playwright/test';
import { settleSetupGate } from '../fixtures/setup-gate';

/**
 * T1 - renderer-only, mock IPC. The stepped onboarding (You -> How Steno
 * thinks -> Getting ready) and its guided cloud-key step:
 *   - leaving the first screen starts the speech-model download in the
 *     background, before any engine is chosen;
 *   - Cloud shows OpenAI / Anthropic / OpenRouter cards whose "Get a key"
 *     opens each provider's key page;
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

test('guided cloud keys: provider cards, key pages, detection and a live test', async ({ launchApp }) => {
  const { app, page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_OPEN_EXTERNAL: '1', STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1' },
  });
  await spyOnOpenExternal(app);
  await openSetup(page);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('radio', { name: /Cloud/ }).click();

  // Three guided providers, OpenRouter first and marked as the easy start.
  const cards = page.locator('[data-setup-provider]');
  await expect(cards).toHaveCount(3);
  await expect(cards.nth(0)).toHaveAttribute('data-setup-provider', 'openrouter');
  await expect(cards.nth(0)).toContainText('Easiest start');
  await expect(cards.nth(0)).toContainText('One key, many models');

  // Each "Get a key" opens that provider's own key page.
  for (const [name, url] of [
    ['OpenRouter', 'https://openrouter.ai/settings/keys'],
    ['OpenAI', 'https://platform.openai.com/api-keys'],
    ['Anthropic', 'https://console.anthropic.com/settings/keys'],
  ] as const) {
    await page.getByRole('button', { name: `Get a key from ${name}` }).click();
    await expect.poll(() => openedUrls(app)).toContain(url);
  }

  // Begin setup is shut until a key connects.
  // Clicking anywhere on a provider card selects it, not just its header.
  await page.locator('[data-setup-provider="openai"] ol').click();
  await expect(page.locator('[data-setup-provider="openai"]')).toHaveAttribute('data-selected', '');

  const begin = page.getByRole('button', { name: 'Begin setup' });
  await expect(begin).toBeDisabled();
  await expect(page.getByText('Connect your API key to continue.')).toBeVisible();

  // The key's prefix picks its provider, whichever card was selected.
  const key = page.getByLabel('Paste your API key');
  await key.fill('sk-ant-api03-bad');
  await expect(page.locator('[data-setup-provider="anthropic"]')).toHaveAttribute('data-selected', '');
  await expect(page.locator('[data-setup-cloud-detected]')).toHaveText('Looks like an Anthropic key');

  // A rejected key says so, in plain words.
  await page.getByRole('button', { name: 'Connect' }).click();
  await expect(page.locator('[data-setup-cloud-error]')).toHaveText(
    "Anthropic didn't accept that key. Check you copied all of it, or create a new one.",
  );
  await expect(begin).toBeDisabled();

  // No credit and offline are told apart from a bad key.
  await key.fill('sk-proj-nocredit');
  await expect(page.locator('[data-setup-provider="openai"]')).toHaveAttribute('data-selected', '');
  await key.press('Enter');
  await expect(page.locator('[data-setup-cloud-error]')).toContainText('the OpenAI account has no credit');
  await key.fill('sk-or-v1-offline');
  await page.getByRole('button', { name: 'Connect' }).click();
  await expect(page.locator('[data-setup-cloud-error]')).toHaveText(
    "Couldn't reach OpenRouter. Check your internet connection and try again.",
  );

  // A good OpenRouter key connects with its default model, by friendly name.
  await key.fill('sk-or-v1-good');
  await expect(page.locator('[data-setup-provider="openrouter"]')).toHaveAttribute('data-selected', '');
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
  const snapshot = await page.evaluate(() =>
    (window as unknown as { stenoai: { ai: { getProvider: () => Promise<Record<string, unknown>> } } }).stenoai.ai.getProvider(),
  );
  expect(snapshot).toMatchObject({
    ai_provider: 'cloud',
    cloud_provider: 'openrouter',
    cloud_model: 'google/gemini-2.5-flash',
    cloud_api_key_set: true,
  });
  // Cloud never starts the local model download.
  const calls = await app.evaluate(() => (global as { __mockIpcCalls: string[] }).__mockIpcCalls);
  expect(calls).not.toContain('setup-ollama-and-model');
});

test('a key with no recognisable prefix uses the selected card', async ({ launchApp }) => {
  const { app, page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1' },
  });
  await openSetup(page);
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('radio', { name: /Cloud/ }).click();
  await page.getByRole('button', { name: /^Anthropic/ }).click();
  await page.getByLabel('Paste your API key').fill('proxy-token-123');
  await page.getByRole('button', { name: 'Connect' }).click();
  await expect(page.locator('[data-setup-cloud-ok]')).toHaveText('Connected · Claude Haiku 4.5 ready');
  const tested = await app.evaluate(() => (global as { __cloudKeyTests?: { providers: string[] } }).__cloudKeyTests?.providers);
  expect(tested).toEqual(['anthropic']);
});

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
// none: the page is the whole window, with its own title-bar band inside it
// (and on macOS the speaker opt-in), so there the window's own 844 count.
for (const [platform, height] of [['darwin', 844], ['win32', 844], ['linux', 800]] as const) {
  test(`setup fits the default window on every step, with no scrolling (${platform})`, async ({ launchApp }) => {
    const { app, page } = await launchApp({
      mockIpc: true,
      env: { STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1', STENOAI_E2E_RENDERER_PLATFORM: platform },
    });
    await resizeWindow(app, page, 1188, height);
    await openSetup(page);
    const speakers = page.locator('[data-setup-speakers-opt-in]');
    if (platform === 'darwin') await expect(speakers).toBeVisible();
    else await expect(speakers).toHaveCount(0);
    expect(await setupOverflow(page), 'step 1 (You)').toBeLessThanOrEqual(0);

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
