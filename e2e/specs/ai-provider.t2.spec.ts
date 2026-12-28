import { test, expect } from '../fixtures/electron';
import { realUserDataDir, fileSig } from '../fixtures/real-user-data';
import { readUserConfig } from '../fixtures/user-config';
import { existsSync, readdirSync, writeFileSync } from 'fs';
import path from 'path';

/**
 * T2 — AI provider configuration matrix. Drives the real backend's `ai` IPC and
 * asserts both the get-ai-provider snapshot and the persisted config.json keys.
 * Model-free + deterministic: every call here is a local config write or local
 * encryption — the network calls (test-cloud-api / test-remote-ollama) and the
 * org-adapter path (covered by the org specs) are intentionally excluded.
 *
 * No org is signed in, so set-ai-provider is not org-locked here.
 */

type ProviderSnapshot = {
  success: boolean;
  ai_provider?: string;
  cloud_provider?: string;
  cloud_api_url?: string;
  cloud_model?: string;
  model?: string;
  cloud_api_key_set?: boolean;
  bedrock_region?: string;
  bedrock_inference_profile?: string;
  remote_ollama_url?: string;
};
type Result = { success?: boolean; error?: string };

type StenoWindow = Window & {
  stenoai: {
    ai: {
      getProvider: () => Promise<ProviderSnapshot>;
      setProvider: (p: string) => Promise<Result>;
      setRemoteOllamaUrl: (url: string) => Promise<Result>;
      setCloudApiUrl: (url: string) => Promise<Result>;
      setCloudApiKey: (key: string, service: { provider: string; url: string }) => Promise<Result>;
      setCloudProvider: (p: string) => Promise<Result>;
      setCloudModel: (m: string) => Promise<Result>;
      setBedrockRegion: (r: string) => Promise<Result>;
      setBedrockInferenceProfile: (p: string) => Promise<Result>;
    };
  };
};

// The encrypted cloud summariser keys: one file per service (app/cloud-key-store.js).
function cloudKeyFiles(userDataDir: string): string[] {
  const dir = path.join(userDataDir, 'cloud-api-keys');
  return existsSync(dir) ? readdirSync(dir).filter((name) => name.endsWith('.bin')) : [];
}

const getProvider = (page: import('@playwright/test').Page) =>
  page.evaluate(() => (window as StenoWindow).stenoai.ai.getProvider());


test('provider switch + cloud/bedrock config persist and round-trip through get-ai-provider', async ({
  launchApp,
  userDataDir,
}) => {
  // Well over a dozen backend calls run back to back here, each with its own
  // PyInstaller cold start. On a slow macOS runner (~2 s each) that alone
  // exceeds the 30 s default, so give the sequence room (#574).
  test.setTimeout(90_000);
  const realDirBefore = fileSig(realUserDataDir());
  const { page } = await launchApp();

  // Default snapshot is a coherent local config.
  const initial = await getProvider(page);
  expect(initial.success).toBe(true);
  expect(initial.ai_provider).toBe('local');
  // The active local Ollama model is exposed so the Chat indicator can show it
  // (WS2). Fresh config → the registry default.
  expect(initial.model).toBe('gemma4:e2b-it-qat');

  // Provider switches persist to config.ai_provider and reflect in the snapshot.
  for (const provider of ['remote', 'cloud', 'local']) {
    await page.evaluate(
      (p) => (window as StenoWindow).stenoai.ai.setProvider(p),
      provider,
    );
    await expect.poll(() => readUserConfig(userDataDir).ai_provider).toBe(provider);
    expect((await getProvider(page)).ai_provider).toBe(provider);
  }

  // Cloud config: provider, url, model.
  await page.evaluate(() => (window as StenoWindow).stenoai.ai.setCloudProvider('anthropic'));
  await page.evaluate(() =>
    (window as StenoWindow).stenoai.ai.setCloudApiUrl('https://api.example.test/v1'),
  );
  await page.evaluate(() =>
    (window as StenoWindow).stenoai.ai.setCloudModel('claude-haiku-4-5-20251001'),
  );

  // Bedrock config.
  await page.evaluate(() => (window as StenoWindow).stenoai.ai.setBedrockRegion('us-west-2'));
  await page.evaluate(() =>
    (window as StenoWindow).stenoai.ai.setBedrockInferenceProfile('my-profile'),
  );

  // Remote Ollama URL (no connectivity check — set only).
  await page.evaluate(() =>
    (window as StenoWindow).stenoai.ai.setRemoteOllamaUrl('http://ollama.example.test:11434'),
  );

  await expect
    .poll(async () => {
      const s = await getProvider(page);
      return {
        cloud_provider: s.cloud_provider,
        cloud_api_url: s.cloud_api_url,
        cloud_model: s.cloud_model,
        bedrock_region: s.bedrock_region,
        bedrock_inference_profile: s.bedrock_inference_profile,
        remote_ollama_url: s.remote_ollama_url,
      };
    })
    .toEqual({
      cloud_provider: 'anthropic',
      cloud_api_url: 'https://api.example.test/v1',
      cloud_model: 'claude-haiku-4-5-20251001',
      bedrock_region: 'us-west-2',
      bedrock_inference_profile: 'my-profile',
      remote_ollama_url: 'http://ollama.example.test:11434',
    });

  // Keystone: the real user-data dir is byte-for-byte untouched.
  expect(fileSig(realUserDataDir())).toBe(realDirBefore);
});

test('cloud API key is stored encrypted (safeStorage) in the temp dir, not config.json', async ({
  launchApp,
  userDataDir,
}) => {
  const { app, page } = await launchApp();

  // The key is persisted via safeStorage; on a headless runner with no usable
  // keyring it is unavailable — skip LOUDLY rather than emit a misleading red
  // (mirrors org-lock-lifecycle.t2's keystone guard).
  const encryptionAvailable = await app.evaluate(({ safeStorage }) =>
    safeStorage.isEncryptionAvailable(),
  );
  if (!encryptionAvailable) {
    // eslint-disable-next-line no-console
    console.warn('[t2] SKIPPED cloud-api-key: safeStorage unavailable on this runner.');
    test.info().annotations.push({
      type: 'skip-reason',
      description: 'safeStorage unavailable; cloud key cannot persist on this runner',
    });
  }
  test.skip(!encryptionAvailable, 'safeStorage unavailable on this runner');

  await page.evaluate(() =>
    (window as StenoWindow).stenoai.ai.setCloudApiKey('sk-e2e-secret-123', { provider: 'openai', url: '' }),
  );

  // Encrypted blob lands in the temp dir, one file per cloud service...
  await expect.poll(() => cloudKeyFiles(userDataDir), { timeout: 10_000 }).toHaveLength(1);
  // ...the snapshot reports it set...
  await expect.poll(async () => (await getProvider(page)).cloud_api_key_set).toBe(true);
  // ...and the plaintext key never appears in config.json.
  expect(JSON.stringify(readUserConfig(userDataDir))).not.toContain('sk-e2e-secret-123');
});

test('a cloud key stays with the service it was entered for', async ({ launchApp, userDataDir }) => {
  test.setTimeout(90_000);
  const { app, page } = await launchApp();
  const encryptionAvailable = await app.evaluate(({ safeStorage }) =>
    safeStorage.isEncryptionAvailable(),
  );
  test.skip(!encryptionAvailable, 'safeStorage unavailable on this runner');
  const setCloud = (provider: string) =>
    page.evaluate((p) => (window as StenoWindow).stenoai.ai.setCloudProvider(p), provider);
  const setKey = (key: string, provider: string, url = '') =>
    page.evaluate(
      ([k, p, u]) => (window as StenoWindow).stenoai.ai.setCloudApiKey(k!, { provider: p!, url: u! }),
      [key, provider, url],
    );
  const keySet = async () => (await getProvider(page)).cloud_api_key_set;

  await setCloud('openai');
  expect((await setKey('sk-e2e-openai', 'openai')).success).toBe(true);
  expect(await keySet()).toBe(true);

  // Another service has no key of its own yet, and does not get this one.
  await setCloud('openrouter');
  expect(await keySet()).toBe(false);
  expect((await setKey('sk-or-v1-e2e', 'openrouter')).success).toBe(true);
  expect(cloudKeyFiles(userDataDir)).toHaveLength(2);

  // Back on the first service its key is still there; removing it leaves the other.
  await setCloud('openai');
  expect(await keySet()).toBe(true);
  expect((await setKey('', 'openai')).success).toBe(true);
  expect(await keySet()).toBe(false);
  await setCloud('openrouter');
  expect(await keySet()).toBe(true);

  // A custom endpoint needs its address first, and keeps its key per address.
  await setCloud('custom');
  expect((await setKey('sk-custom', 'custom')).success).toBe(false);
  await page.evaluate(() => (window as StenoWindow).stenoai.ai.setCloudApiUrl('https://one.example/v1'));
  // A key typed for an address that is not (or not yet) the configured one, or
  // for another service, is refused and saved nowhere.
  const before = cloudKeyFiles(userDataDir).length;
  expect((await setKey('sk-custom', 'custom', 'https://two.example/v1')).success).toBe(false);
  expect((await setKey('sk-custom', 'openai')).success).toBe(false);
  expect(cloudKeyFiles(userDataDir)).toHaveLength(before);
  expect(await keySet()).toBe(false);
  expect((await setKey('sk-custom', 'custom', 'https://one.example/v1')).success).toBe(true);
  expect(await keySet()).toBe(true);
  await page.evaluate(() => (window as StenoWindow).stenoai.ai.setCloudApiUrl('https://two.example/v1'));
  expect(await keySet()).toBe(false);
});

test('OpenRouter is a first-class cloud provider: config keys, its own default model, encrypted key', async ({
  launchApp,
  userDataDir,
}) => {
  test.setTimeout(90_000);
  const realDirBefore = fileSig(realUserDataDir());
  const { app, page } = await launchApp();

  await page.evaluate(() => (window as StenoWindow).stenoai.ai.setProvider('cloud'));
  const set = await page.evaluate(() => (window as StenoWindow).stenoai.ai.setCloudProvider('openrouter'));
  expect(set.success).toBe(true);
  await expect.poll(() => readUserConfig(userDataDir).cloud_provider).toBe('openrouter');

  // First use falls back to OpenRouter's own default, not another provider's.
  const fresh = await getProvider(page);
  expect(fresh).toMatchObject({
    ai_provider: 'cloud',
    cloud_provider: 'openrouter',
    cloud_model: 'google/gemini-2.5-flash',
  });

  // A chosen model is remembered per provider (vendor/model ids pass through).
  await page.evaluate(() => (window as StenoWindow).stenoai.ai.setCloudModel('anthropic/claude-sonnet-4.5'));
  await expect
    .poll(() => (readUserConfig(userDataDir).cloud_models as Record<string, string> | undefined)?.openrouter)
    .toBe('anthropic/claude-sonnet-4.5');
  await page.evaluate(() => (window as StenoWindow).stenoai.ai.setCloudProvider('openai'));
  expect((await getProvider(page)).cloud_model).toBe('gpt-6-luna');
  await page.evaluate(() => (window as StenoWindow).stenoai.ai.setCloudProvider('openrouter'));
  expect((await getProvider(page)).cloud_model).toBe('anthropic/claude-sonnet-4.5');

  // Unknown providers are still refused.
  const bad = await page.evaluate(() => (window as StenoWindow).stenoai.ai.setCloudProvider('not-a-provider'));
  expect(bad.success).toBe(false);
  expect(readUserConfig(userDataDir).cloud_provider).toBe('openrouter');

  // The key goes through the same encrypted store as every other provider.
  const encryptionAvailable = await app.evaluate(({ safeStorage }) => safeStorage.isEncryptionAvailable());
  if (encryptionAvailable) {
    await page.evaluate(() => (window as StenoWindow).stenoai.ai.setCloudApiKey('sk-or-v1-e2e-secret-456', { provider: 'openrouter', url: '' }));
    await expect.poll(() => cloudKeyFiles(userDataDir), { timeout: 10_000 }).toHaveLength(1);
    await expect.poll(async () => (await getProvider(page)).cloud_api_key_set).toBe(true);
    expect(JSON.stringify(readUserConfig(userDataDir))).not.toContain('sk-or-v1-e2e-secret-456');
  } else {
    // eslint-disable-next-line no-console
    console.warn('[t2] encrypted-key half SKIPPED: safeStorage unavailable on this runner.');
  }

  expect(fileSig(realUserDataDir())).toBe(realDirBefore);
});

test('a saved Claude model that Anthropic retired moves to its successor', async ({
  launchApp,
  userDataDir,
}) => {
  writeFileSync(
    path.join(userDataDir, 'config.json'),
    JSON.stringify({
      ai_provider: 'cloud',
      cloud_provider: 'anthropic',
      cloud_model: 'claude-opus-4-1-20250805',
      cloud_models: { anthropic: 'claude-opus-4-1-20250805' },
    }),
  );
  const { page } = await launchApp();

  expect((await getProvider(page)).cloud_model).toBe('claude-opus-5-5');
  expect(readUserConfig(userDataDir)).toMatchObject({
    cloud_model: 'claude-opus-5-5',
    cloud_models: { anthropic: 'claude-opus-5-5' },
  });
});

// OpenAI switched GPT-5 and GPT-5 mini off on 11 December 2026 and switches
// GPT-4o mini off on 14 January 2027. A config saved before then still names
// them; when the backend loads it, the OpenAI entry moves to its successor,
// dated snapshots included. The cloud_model mirror follows only when OpenAI is
// the active provider, and any other model stays as saved: a fine-tune of a
// retired base, or the same id under a custom endpoint, which has its own
// models.
const SONNET = 'claude-sonnet-5-6';
const retiredOpenAiCases: {
  name: string;
  seed: Record<string, unknown>;
  model: string;
  models: Record<string, string>;
}[] = [
  {
    name: 'gpt-4o-mini moves to gpt-6-luna',
    seed: {
      cloud_provider: 'openai',
      cloud_model: 'gpt-4o-mini',
      cloud_models: { openai: 'gpt-4o-mini', anthropic: SONNET },
    },
    model: 'gpt-6-luna',
    models: { openai: 'gpt-6-luna', anthropic: SONNET },
  },
  {
    name: 'a dated gpt-5-mini snapshot moves to gpt-6.1-terra',
    seed: {
      cloud_provider: 'openai',
      cloud_model: 'gpt-5-mini-2025-08-07',
      cloud_models: { openai: 'gpt-5-mini-2025-08-07' },
    },
    model: 'gpt-6.1-terra',
    models: { openai: 'gpt-6.1-terra' },
  },
  {
    name: 'a config from before per-provider models moves too',
    seed: { cloud_model: 'gpt-4o-mini' },
    model: 'gpt-6-luna',
    models: { openai: 'gpt-6-luna' },
  },
  {
    name: 'with Anthropic active only the OpenAI entry moves',
    seed: {
      cloud_provider: 'anthropic',
      cloud_model: SONNET,
      cloud_models: { anthropic: SONNET, openai: 'gpt-5-mini' },
    },
    model: SONNET,
    models: { anthropic: SONNET, openai: 'gpt-6.1-terra' },
  },
  {
    name: 'a fine-tune of a retired model stays',
    seed: {
      cloud_provider: 'openai',
      cloud_model: 'ft:gpt-4o-mini-2024-07-18:acme::e2e',
      cloud_models: { openai: 'ft:gpt-4o-mini-2024-07-18:acme::e2e' },
    },
    model: 'ft:gpt-4o-mini-2024-07-18:acme::e2e',
    models: { openai: 'ft:gpt-4o-mini-2024-07-18:acme::e2e' },
  },
  {
    name: 'gpt-4o-mini on a custom endpoint stays',
    seed: {
      cloud_provider: 'custom',
      cloud_model: 'gpt-4o-mini',
      cloud_models: { custom: 'gpt-4o-mini' },
    },
    model: 'gpt-4o-mini',
    models: { custom: 'gpt-4o-mini' },
  },
];
for (const { name, seed, model, models } of retiredOpenAiCases) {
  test(`retired OpenAI model: ${name}`, async ({ launchApp, userDataDir }) => {
    writeFileSync(
      path.join(userDataDir, 'config.json'),
      JSON.stringify({ ai_provider: 'cloud', ...seed })
    );
    const { page } = await launchApp();

    expect((await getProvider(page)).cloud_model).toBe(model);
    // On disk the map and its mirror agree. Polled, since other backend calls
    // at startup rewrite config.json too (on Windows a read can hit a replace).
    await expect
      .poll(() => {
        const cfg = readUserConfig(userDataDir);
        return {
          cloud_provider: cfg.cloud_provider,
          cloud_model: cfg.cloud_model,
          cloud_models: cfg.cloud_models,
        };
      })
      .toEqual({ cloud_provider: seed.cloud_provider, cloud_model: model, cloud_models: models });
  });
}
