import { test, expect } from '../fixtures/electron';
import type { ElectronApplication, Page } from '@playwright/test';

/**
 * T1 - renderer-only, mock IPC. LiteLLM as its own onboarding card and
 * Settings service:
 *   - the 4th provider card asks for a gateway URL (with or without /v1) and
 *     an optional virtual key, loads the model picker from the gateway's
 *     /v1/models (mock list-cloud-models), tests one tiny completion (mock
 *     test-cloud-api) and only then lets setup begin;
 *   - when the gateway won't list models, the model is typed instead;
 *   - Settings -> AI offers "LiteLLM gateway" with the same fields.
 * The real backend side (config.json keys, /v1 normalisation, encrypted key,
 * a real HTTP model list) is litellm-provider.t2.
 */

type LitellmCall = { channel: string; url: string; key: string; model?: string };

async function openCloudStep(page: Page) {
  await page.evaluate(() => {
    window.location.hash = '#/setup';
  });
  await expect(page.getByRole('heading', { name: 'Welcome to Steno' })).toBeVisible();
  await page.getByRole('button', { name: 'Continue', exact: true }).click();
  await page.getByRole('radio', { name: /Cloud/ }).click();
}

const litellmCalls = (app: ElectronApplication) =>
  app.evaluate(() => (global as { __litellmCalls?: LitellmCall[] }).__litellmCalls ?? []);

const getProvider = (page: Page) =>
  page.evaluate(() =>
    (window as unknown as { stenoai: { ai: { getProvider: () => Promise<Record<string, unknown>> } } }).stenoai.ai.getProvider(),
  );

test('LiteLLM card: gateway URL, model list, test, finish', async ({ launchApp }) => {
  const { app, page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1' },
  });
  await openCloudStep(page);

  const card = page.locator('[data-setup-provider="litellm"]');
  await expect(card).toContainText("Your organisation's AI gateway");
  // A gateway has no public key page, so the card has no "Get a key" button.
  await expect(card.getByRole('button', { name: /Get a key/ })).toHaveCount(0);

  await page.getByRole('button', { name: /^LiteLLM/ }).click();
  await expect(card).toHaveAttribute('data-selected', '');
  // The key-paste panel gives way to the gateway fields.
  await expect(page.getByLabel('Paste your API key')).toHaveCount(0);
  const begin = page.getByRole('button', { name: 'Begin setup' });
  await expect(begin).toBeDisabled();
  await expect(page.getByText('Test the gateway connection to continue.')).toBeVisible();

  const url = page.getByLabel('Gateway URL');
  await expect(url).toHaveAttribute('placeholder', 'https://litellm.example.com');
  await url.fill('https://litellm.example.com');
  await expect(page.getByText('Steno asks litellm.example.com for its model list.', { exact: false })).toBeVisible();
  // No virtual key: this gateway needs none.
  await page.getByRole('button', { name: 'Load models' }).click();
  await expect(page.locator('[data-litellm-list-status="ok"]')).toHaveText('2 models from your gateway');
  await expect(url).toHaveValue('https://litellm.example.com/v1');

  const model = page.getByRole('combobox', { name: 'Model' });
  await expect(model).toContainText('team-gpt-4o');
  await model.click();
  await expect(page.getByRole('option', { name: 'Type a model name…' })).toBeVisible();
  await page.getByRole('option', { name: 'team-claude-sonnet' }).click();
  await expect(model).toContainText('team-claude-sonnet');

  await page.getByRole('button', { name: 'Test connection' }).click();
  await expect(page.locator('[data-litellm-test-status="ok"]')).toHaveText('Connected · team-claude-sonnet answered');
  await expect(begin).toBeEnabled();

  // The list and the test went to the gateway, with no key.
  const calls = await litellmCalls(app);
  expect(calls.map((c) => c.channel)).toEqual(['list', 'test']);
  for (const c of calls) {
    expect(c.url).toBe('https://litellm.example.com/v1');
    expect(c.key).toBe('');
  }
  expect(calls[1].model).toBe('team-claude-sonnet');

  await begin.click();
  await expect(page.getByRole('heading', { name: "You're ready" })).toBeVisible();
  await expect(page.locator('[data-setup-step="ollama"]')).toContainText('Connected to LiteLLM');

  expect(await getProvider(page)).toMatchObject({
    ai_provider: 'cloud',
    cloud_provider: 'litellm',
    cloud_model: 'team-claude-sonnet',
    cloud_api_url: 'https://litellm.example.com/v1',
    cloud_api_key_set: false,
  });
});

test('LiteLLM card: a gateway that will not list models takes a typed model name', async ({ launchApp }) => {
  const { app, page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1' },
  });
  await openCloudStep(page);
  await page.getByRole('button', { name: /^LiteLLM/ }).click();

  // A non-http URL is refused before anything is sent.
  const url = page.getByLabel('Gateway URL');
  await url.fill('litellm.example.com');
  await page.getByRole('button', { name: 'Load models' }).click();
  await expect(page.locator('[data-litellm-url-hint]')).toContainText('Enter an address starting with http://');
  expect(await litellmCalls(app)).toEqual([]);

  await url.fill('https://nolist.example.com/v1/chat/completions');
  await page.getByLabel('Virtual key (optional)').fill('sk-virtual-123');
  await page.getByRole('button', { name: 'Load models' }).click();
  await expect(page.locator('[data-litellm-list-status="error"]')).toContainText('Gateway HTTP 404: Not Found');
  await expect(page.locator('[data-litellm-list-status="error"]')).toContainText('You can type the model name instead.');

  const model = page.getByRole('textbox', { name: 'Model' });
  await model.fill('missing-model');
  await page.getByRole('button', { name: 'Test connection' }).click();
  await expect(page.locator('[data-litellm-test-status="error"]')).toContainText('The gateway answered with an error');
  await expect(page.getByRole('button', { name: 'Begin setup' })).toBeDisabled();

  await model.fill('team-model');
  await page.getByRole('button', { name: 'Test connection' }).click();
  await expect(page.locator('[data-litellm-test-status="ok"]')).toHaveText('Connected · team-model answered');
  await expect(page.getByRole('button', { name: 'Begin setup' })).toBeEnabled();

  const calls = await litellmCalls(app);
  expect(calls.every((c) => c.url === 'https://nolist.example.com/v1' && c.key === 'sk-virtual-123')).toBe(true);
  expect(await getProvider(page)).toMatchObject({
    cloud_provider: 'litellm',
    cloud_model: 'team-model',
    cloud_api_key_set: true,
  });
});

test('Settings offers LiteLLM as its own service with the gateway fields', async ({ launchApp }) => {
  const { app, page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1' },
  });
  await page.evaluate(() => {
    window.location.hash = '#/settings?tab=ai';
  });
  // An OpenAI key is saved. The gateway does not get it, and it is still there
  // on the way back.
  await page.evaluate(() =>
    (window as unknown as { stenoai: { ai: { setCloudApiKey: (k: string, s: object) => Promise<unknown> } } }).stenoai.ai.setCloudApiKey(
      'sk-proj-saved',
      { provider: 'openai', url: '' },
    ),
  );
  await page.getByTestId('ai-provider-select').click();
  await page.getByRole('option', { name: /Cloud/ }).click();
  await page.getByTestId('cloud-service-select').click();
  await page.getByRole('option', { name: /LiteLLM gateway/ }).click();
  await expect(page.getByTestId('cloud-service-select')).toContainText('LiteLLM gateway');
  await expect.poll(async () => (await getProvider(page)).cloud_api_key_set).toBe(false);

  await page.getByLabel('Gateway URL').fill('http://localhost:4000/');
  await page.getByRole('button', { name: 'Load models' }).click();
  await expect(page.getByLabel('Gateway URL')).toHaveValue('http://localhost:4000/v1');
  const model = page.locator('[data-litellm-model-select]');
  await model.click();
  await page.getByRole('option', { name: 'team-claude-sonnet' }).click();
  await page.getByRole('button', { name: 'Test connection' }).click();
  await expect(page.locator('[data-litellm-test-status="ok"]')).toHaveText('Connected · team-claude-sonnet answered');

  expect(await getProvider(page)).toMatchObject({
    ai_provider: 'cloud',
    cloud_provider: 'litellm',
    cloud_model: 'team-claude-sonnet',
    cloud_api_url: 'http://localhost:4000/v1',
  });
  expect((await litellmCalls(app)).map((c) => c.channel)).toEqual(['list', 'test']);
  await page.getByTestId('cloud-service-select').click();
  await page.getByRole('option', { name: 'OpenAI', exact: true }).click();
  await expect.poll(async () => (await getProvider(page)).cloud_api_key_set).toBe(true);
});

test('a provider connected before LiteLLM has to be tested again', async ({ launchApp }) => {
  const { page } = await launchApp({
    mockIpc: true,
    env: { STENOAI_E2E_MOCK_PARAKEET_INSTALLED: '1' },
  });
  await openCloudStep(page);
  const begin = page.getByRole('button', { name: 'Begin setup' });
  await page.getByLabel('Paste your API key').fill('sk-or-one');
  await page.getByRole('button', { name: 'Connect' }).click();
  await expect(begin).toBeEnabled();

  await page.getByRole('button', { name: /^LiteLLM/ }).click();
  await page.getByLabel('Gateway URL').fill('https://litellm.example.com');
  await page.getByRole('button', { name: 'Load models' }).click();
  await expect(page.locator('[data-litellm-list-status="ok"]')).toBeVisible();

  // LiteLLM is the configured service now: OpenRouter must not read as connected.
  await page.getByRole('button', { name: /^OpenRouter/ }).click();
  await expect(begin).toBeDisabled();
  await expect(page.locator('[data-setup-cloud-ok]')).toHaveCount(0);
});
