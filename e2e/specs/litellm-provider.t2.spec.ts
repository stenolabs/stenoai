import { test, expect } from '../fixtures/electron';
import { realUserDataDir, fileSig } from '../fixtures/real-user-data';
import { readUserConfig } from '../fixtures/user-config';
import { existsSync, readdirSync } from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import path from 'path';

/**
 * T2 - LiteLLM as a first-class cloud provider, against the real bundled
 * backend and a tiny local OpenAI-compatible server standing in for a LiteLLM
 * gateway (GET /v1/models + POST /v1/chat/completions). Model-free and
 * offline: the "gateway" is 127.0.0.1.
 *
 * Asserts the config.json keys (cloud_provider, litellm_api_url normalised to the
 * /v1 base, cloud_models.litellm), the http(s)-only URL rule, the virtual key
 * stored encrypted (never in config.json) and sent only to the gateway, the
 * model list, the tiny-completion test, and that an empty key clears it.
 */

type Snapshot = Record<string, unknown> & { success: boolean };
type Result = { success: boolean; error?: string; error_code?: string; models?: string[]; model?: string; cloud_api_key_set?: boolean };

type StenoWindow = Window & {
  stenoai: {
    ai: {
      getProvider: () => Promise<Snapshot>;
      setProvider: (p: string) => Promise<Result>;
      setCloudProvider: (p: string) => Promise<Result>;
      setCloudApiUrl: (url: string) => Promise<Result>;
      setCloudApiKey: (key: string, service: { provider: string; url: string }) => Promise<Result>;
      setCloudModel: (m: string) => Promise<Result>;
      listCloudModels: () => Promise<Result>;
      testCloudApi: () => Promise<Result>;
    };
  };
};

type Seen = { method: string; url: string; auth: string | undefined; body: string };

/** A minimal LiteLLM-shaped gateway that records every request. */
async function startGateway() {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', auth: req.headers.authorization, body });
      res.setHeader('content-type', 'application/json');
      if (req.method === 'GET' && req.url === '/v1/models') {
        res.end(
          JSON.stringify({
            object: 'list',
            data: [
              { id: 'team-gpt-4o', object: 'model' },
              { id: 'team-claude-sonnet', object: 'model' },
              { id: 'anthropic/*', object: 'model' },
            ],
          }),
        );
        return;
      }
      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const model = (JSON.parse(body || '{}') as { model?: string }).model ?? '';
        res.end(
          JSON.stringify({
            id: 'chatcmpl-e2e',
            object: 'chat.completion',
            created: 0,
            model,
            choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ error: { message: 'not found' } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return { seen, port, close: () => new Promise<void>((r) => server.close(() => r())) };
}

test('LiteLLM: config keys, /v1 URL, gateway model list, tiny completion, encrypted virtual key', async ({
  launchApp,
  userDataDir,
}) => {
  test.setTimeout(120_000);
  const realDirBefore = fileSig(realUserDataDir());
  const gateway = await startGateway();
  try {
    const { app, page } = await launchApp();
    const ai = <K extends keyof StenoWindow['stenoai']['ai']>(name: K, ...args: unknown[]) =>
      page.evaluate(
        ([n, a]) =>
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          ((window as unknown as StenoWindow).stenoai.ai[n as K] as any)(...(a as unknown[])) as Promise<Result>,
        [name, args] as const,
      );

    expect((await ai('setProvider', 'cloud')).success).toBe(true);
    expect((await ai('setCloudProvider', 'litellm')).success).toBe(true);
    await expect.poll(() => readUserConfig(userDataDir).cloud_provider).toBe('litellm');

    // http(s) only; nothing is saved for a refused URL.
    const refused = await ai('setCloudApiUrl', 'ftp://127.0.0.1/v1');
    expect(refused.success).toBe(false);
    expect(readUserConfig(userDataDir).litellm_api_url ?? '').toBe('');

    // Pasted without /v1 (and with a trailing slash): stored as the /v1 base.
    const base = `http://127.0.0.1:${gateway.port}`;
    expect((await ai('setCloudApiUrl', `${base}/`)).success).toBe(true);
    await expect.poll(() => readUserConfig(userDataDir).litellm_api_url).toBe(`${base}/v1`);

    // The virtual key goes through the encrypted cloud-key store.
    const encryptionAvailable = await app.evaluate(({ safeStorage }) => safeStorage.isEncryptionAvailable());
    const key = 'sk-litellm-e2e-virtual-789';
    const service = { provider: 'litellm', url: `${base}/v1` };
    const keyFiles = () => {
      const dir = path.join(userDataDir, 'cloud-api-keys');
      return existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.bin')).length : 0;
    };
    if (encryptionAvailable) {
      // A key typed for another address is refused.
      expect(await ai('setCloudApiKey', key, { ...service, url: 'https://old.example/v1' })).toMatchObject({
        success: false,
        error_code: 'service_changed',
      });
      expect((await ai('setCloudApiKey', key, service)).success).toBe(true);
      await expect.poll(keyFiles).toBe(1);
      expect(JSON.stringify(readUserConfig(userDataDir))).not.toContain(key);
    } else {
      // eslint-disable-next-line no-console
      console.warn('[t2] litellm key half SKIPPED: safeStorage unavailable on this runner.');
    }

    // The model list comes from the gateway, wildcard routes dropped.
    const listed = await ai('listCloudModels');
    expect(listed).toMatchObject({ success: true, models: ['team-gpt-4o', 'team-claude-sonnet'] });

    // Pick one; the tiny completion goes through the gateway with that model.
    expect((await ai('setCloudModel', 'team-claude-sonnet')).success).toBe(true);
    await expect
      .poll(() => (readUserConfig(userDataDir).cloud_models as Record<string, string> | undefined)?.litellm)
      .toBe('team-claude-sonnet');
    const tested = await ai('testCloudApi');
    expect(tested).toMatchObject({ success: true, model: 'team-claude-sonnet' });

    const completions = gateway.seen.filter((r) => r.url === '/v1/chat/completions');
    expect(completions).toHaveLength(1);
    expect(JSON.parse(completions[0].body)).toMatchObject({ model: 'team-claude-sonnet' });
    // Every request carried the virtual key (or the no-key placeholder) and
    // went to the gateway's /v1 routes only.
    for (const r of gateway.seen) {
      expect(r.url.startsWith('/v1/')).toBe(true);
      if (encryptionAvailable) expect(r.auth).toBe(`Bearer ${key}`);
    }

    const snapshot = await ai('getProvider');
    expect(snapshot).toMatchObject({
      ai_provider: 'cloud',
      cloud_provider: 'litellm',
      cloud_api_url: `${base}/v1`,
      cloud_model: 'team-claude-sonnet',
      cloud_api_key_set: encryptionAvailable,
    });

    // A gateway without virtual keys: clearing the key removes it, and the
    // list and test still work (sending no key / a placeholder bearer).
    expect((await ai('setCloudApiKey', '', service)).success).toBe(true);
    expect(keyFiles()).toBe(0);
    expect((await ai('getProvider')).cloud_api_key_set).toBe(false);
    gateway.seen.length = 0;
    expect((await ai('listCloudModels')).success).toBe(true);
    expect((await ai('testCloudApi')).success).toBe(true);
    expect(gateway.seen.find((r) => r.url === '/v1/models')?.auth).toBeUndefined();
    expect(gateway.seen.find((r) => r.url === '/v1/chat/completions')?.auth).toBe('Bearer no-key');
  } finally {
    await gateway.close();
  }

  expect(fileSig(realUserDataDir())).toBe(realDirBefore);
});

test('an existing custom endpoint stays custom (no migration to litellm)', async ({ launchApp, userDataDir }) => {
  const { writeUserConfig } = await import('../fixtures/user-config');
  writeUserConfig(userDataDir, {
    ai_provider: 'cloud',
    cloud_provider: 'custom',
    cloud_api_url: 'http://litellm.internal:4000/v1',
    cloud_models: { custom: 'team-gpt' },
  });
  const { page } = await launchApp();
  const snapshot = await page.evaluate(() => (window as unknown as StenoWindow).stenoai.ai.getProvider());
  expect(snapshot).toMatchObject({
    cloud_provider: 'custom',
    cloud_api_url: 'http://litellm.internal:4000/v1',
    cloud_model: 'team-gpt',
  });
  expect(readUserConfig(userDataDir).cloud_provider).toBe('custom');
});
