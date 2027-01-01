import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

// Setup also opens for an existing install whose transcription is not ready.
// The summary provider it already has must survive that. Every bridge call not named here answers { success: true }.
const h = vi.hoisted(() => ({
  provider: 'local' as string,
  providerFails: false,
  signedIn: false,
  cloudProvider: 'anthropic',
  speechReady: true,
  readProvider: null as Promise<void> | null,
  calls: [] as string[],
}));

vi.mock('@/lib/ipc', () => {
  const answers: Record<string, (...args: unknown[]) => unknown> = {
    'ai.getProvider': async () => (await h.readProvider, h.providerFails)
      ? { success: false, error: 'mock failure' }
      : { success: true, ai_provider: h.provider, cloud_provider: h.cloudProvider, cloud_model: 'm' },
    'org.status': () => ({ signedIn: h.signedIn, everSignedIn: h.signedIn }),
    // As in main.js, the organisation's provider cannot be changed.
    'ai.setProvider': (p) => {
      if (h.provider === 'adapter') return { success: false, error: 'managed by the organisation' };
      h.provider = String(p);
      return { success: true };
    },
    'perm.checkMicrophone': () => ({ success: true, status: 'granted' }),
    'calendar.google.status': () => ({ success: true, connected: false }),
    'calendar.outlook.status': () => ({ success: true, connected: false }),
  };
  const bridge = (path: string): unknown => new Proxy(() => {}, {
    get: (_t, key) => bridge(path ? `${path}.${String(key)}` : String(key)),
    apply: (_t, _this, args) => {
      if (path.startsWith('on.')) return () => {};
      h.calls.push([path, ...args.filter((a) => typeof a === 'string')].join(':'));
      return Promise.resolve(answers[path]?.(...args) ?? { success: true });
    },
  });
  return { ipc: () => bridge('') };
});
vi.mock('@/lib/router', () => ({ useNavigate: () => vi.fn() }));
vi.mock('@/hooks/useRecording', () => ({ useRecording: () => ({ startRecording: vi.fn() }) }));
vi.mock('@/lib/setupTranscription', async (original) => ({
  ...(await original<typeof import('@/lib/setupTranscription')>()),
  checkSetupTranscription: async () => {
    if (!h.speechReady) throw new Error('mock failure');
    return { ready: true };
  },
}));
vi.mock('@/routes/setup/SetupSpeech', async (original) => ({
  ...(await original<typeof import('@/routes/setup/SetupSpeech')>()),
  SetupSpeechFields: () => null,
  useSetupSpeech: () => ({
    selected: 'parakeet', canSave: true, cloudDirty: false, needsConsent: false,
    save: async () => ({ engine: 'parakeet' }),
  }),
}));

const { Setup } = await import('./Setup');
const { aiKeys } = await import('@/hooks/useAi');
const { orgKeys } = await import('@/hooks/useOrg');

async function openEngineStage(
  cached?: string,
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } }),
) {
  if (cached) client.setQueryData(aiKeys.setupProvider(), { ai_provider: cached, cloud_provider: 'openai' });
  render(<QueryClientProvider client={client}><Setup /></QueryClientProvider>);
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  await screen.findByRole('button', { name: 'Begin setup' });
  return client;
}
const begin = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Begin setup' });
const engines = () => screen.getAllByRole('radio').filter((r) => r.hasAttribute('data-engine'))
  .map((r) => `${r.getAttribute('data-engine')}${r.getAttribute('aria-checked') === 'true' ? '*' : ''}`);
const finish = async () => {
  await waitFor(() => expect(begin().disabled).toBe(false));
  fireEvent.click(begin());
  await screen.findByRole('button', { name: 'Continue to app' });
};
// The organisation session ends, and main.js restores the earlier provider.
// Both namespaces are refreshed, as useOrg does.
const signOut = async (client: QueryClient, provider: string) => {
  h.provider = provider;
  h.signedIn = false;
  await client.invalidateQueries({ queryKey: orgKeys.all });
  await client.invalidateQueries({ queryKey: aiKeys.all });
};
const changes = () => h.calls.filter((c) => /^ai\.set|^setup\.ollamaAndModel/.test(c));

beforeEach(() => {
  h.provider = 'local';
  h.providerFails = false;
  h.signedIn = false;
  h.cloudProvider = 'anthropic';
  h.speechReady = true;
  h.readProvider = null;
  h.calls.length = 0;
});

describe('the summary provider in setup', () => {
  it.each([
    ['cloud', 'Anthropic'],
    ['remote', 'Private Server'],
    ['adapter', 'Organisation'],
  ])('only offers to keep a configured %s provider, and changes nothing', async (provider, name) => {
    h.provider = provider;
    await openEngineStage();
    await waitFor(() => expect(engines()).toEqual(['keep*']));
    const keep = screen.getByRole('radio', { name: /Keep current setting/ });
    expect(keep.textContent).toContain(name);
    expect(keep.textContent).toContain('You can switch in Settings.');
    await finish();
    expect(changes()).toEqual([]);
  });

  it('preselects and downloads the local model on a new install', async () => {
    await openEngineStage();
    await waitFor(() => expect(engines()).toEqual(['local*', 'cloud']));
    await finish();
    expect(changes()).toEqual(['ai.setProvider:local', 'setup.ollamaAndModel']);
  });

  it('sets up a cloud service on a new install without a download', async () => {
    const client = await openEngineStage();
    await waitFor(() => expect(engines()).toEqual(['local*', 'cloud']));
    fireEvent.click(screen.getByRole('radio', { name: /^Cloud/ }));
    expect(begin().disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Paste your API key'), { target: { value: 'sk-or-test' } });
    fireEvent.click(screen.getByRole('button', { name: 'Connect' }));
    await finish();
    expect(h.provider).toBe('cloud');
    // Nor is a half-filled entry left for the chat to take for the setting.
    expect(client.getQueryData(aiKeys.provider())).toBeUndefined();
    expect(h.calls).not.toContain('setup.ollamaAndModel');
  });

  it('does not leave what it read in the cache the rest of the app uses', async () => {
    const client = await openEngineStage();
    await waitFor(() => expect(engines()).toEqual(['local*', 'cloud']));
    expect(client.getQueryData(aiKeys.provider())).toBeUndefined();
  });

  it('goes by the provider saved now, not by a cached one', async () => {
    h.provider = 'remote';
    await openEngineStage('local');
    await waitFor(() => expect(engines()).toEqual(['keep*']));
  });

  it('offers no choice before the saved provider is known', async () => {
    h.provider = 'cloud';
    let answer = () => {};
    h.readProvider = new Promise((resolve) => { answer = resolve; });
    await openEngineStage();
    fireEvent.click(screen.getByRole('radio', { name: /On this computer/ }));
    expect(engines()).toEqual(['local', 'cloud']);
    expect(begin().disabled).toBe(true);
    answer();
    await waitFor(() => expect(engines()).toEqual(['keep*']));
  });

  it.each([
    ['cloud', ['keep*'], false],
    ['local', ['local', 'cloud'], true],
  ])('downloads nothing unasked when the organisation gives back %s', async (back, cards, mustChoose) => {
    h.provider = 'adapter';
    h.signedIn = true;
    const client = await openEngineStage();
    await waitFor(() => expect(client.getQueryData(orgKeys.status())).toMatchObject({ signedIn: true }));
    await waitFor(() => expect(engines()).toEqual(['keep*']));
    await signOut(client, back);
    await waitFor(() => expect(engines()).toEqual(cards));
    // The card names the provider that is kept, which is no longer the organisation.
    if (!mustChoose) {
      await waitFor(() => expect(screen.getByRole('radio', { name: /^Keep current/ }).textContent).not.toMatch(/organisation/i));
    }
    await waitFor(() => expect(begin().disabled).toBe(mustChoose));
    expect(changes()).toEqual([]);
  });

  it('goes back to the choice on a retry after the organisation gave back local', async () => {
    h.provider = 'adapter';
    h.signedIn = true;
    h.speechReady = false;
    const client = await openEngineStage();
    await waitFor(() => expect(engines()).toEqual(['keep*']));
    fireEvent.click(begin());
    await screen.findByRole('button', { name: 'Try again' });
    await signOut(client, 'local');
    // Until the sign-out is on screen, a retry still keeps the setting.
    await waitFor(() => {
      const retry = screen.queryByRole('button', { name: 'Try again' });
      if (retry) fireEvent.click(retry);
      expect(engines()).toEqual(['local', 'cloud']);
    });
    expect(begin().disabled).toBe(true);
    expect(changes()).toEqual([]);
  });

  it('reports a provider that cannot be read, and reads it again on request', async () => {
    h.provider = 'cloud';
    h.providerFails = true;
    await openEngineStage();
    await screen.findByRole('alert');
    expect(engines()).toEqual(['local', 'cloud']);
    expect(begin().disabled).toBe(true);
    h.providerFails = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(engines()).toEqual(['keep*']));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(changes()).toEqual([]);
  });

  it('does not preselect local when the organisation signed out before the first read', async () => {
    h.signedIn = true;
    let answer = () => {};
    h.readProvider = new Promise((resolve) => { answer = resolve; });
    const client = await openEngineStage();
    await waitFor(() => expect(client.getQueryData(orgKeys.status())).toMatchObject({ signedIn: true }));
    h.signedIn = false;
    await client.invalidateQueries({ queryKey: orgKeys.status() });
    answer();
    const local = screen.getByRole<HTMLButtonElement>('radio', { name: /On this computer/ });
    await waitFor(() => expect(local.disabled).toBe(false));
    expect(engines()).toEqual(['local', 'cloud']);
    expect(begin().disabled).toBe(true);
  });

  it('does not preselect local when it arrives together with the organisation session', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    let answer = () => {};
    h.readProvider = new Promise((resolve) => { answer = resolve; });
    await openEngineStage(undefined, client);
    await waitFor(() => expect(client.getQueryData(orgKeys.status())).toMatchObject({ signedIn: false }));
    await act(async () => {
      client.setQueryData(orgKeys.status(), { signedIn: true, everSignedIn: true });
      client.setQueryData(aiKeys.setupProvider(), { ai_provider: 'local', cloud_provider: 'openai' });
      answer();
    });
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('radio', { name: /On this computer/ }).disabled).toBe(false));
    expect(engines()).toEqual(['local', 'cloud']);
    expect(begin().disabled).toBe(true);
  });

  it('can be finished while signed in even when the provider can never be read', async () => {
    h.provider = 'adapter';
    h.signedIn = true;
    h.providerFails = true;
    await openEngineStage();
    await waitFor(() => expect(engines()).toEqual(['keep*']));
    expect(screen.getByRole('radio', { name: /Keep current setting/ }).textContent).toContain('Organisation');
    await finish();
    expect(changes()).toEqual([]);
  });

  it('offers no choice while it reads again after a failure', async () => {
    h.provider = 'cloud';
    h.providerFails = true;
    await openEngineStage('cloud');
    await screen.findByRole('alert');
    let answer = () => {};
    h.readProvider = new Promise((resolve) => { answer = resolve; });
    h.providerFails = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    const local = screen.getByRole<HTMLButtonElement>('radio', { name: /On this computer/ });
    await waitFor(() => expect(local.disabled).toBe(true));
    fireEvent.click(local);
    answer();
    await waitFor(() => expect(engines()).toEqual(['keep*']));
  });

  it('goes back to keeping the organisation provider after a choice it refused', async () => {
    h.provider = 'adapter';
    h.providerFails = true;
    await openEngineStage();
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('radio', { name: /On this computer/ }));
    h.providerFails = false;
    fireEvent.click(begin());
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await screen.findByRole('button', { name: 'Continue to app' });
    expect(h.provider).toBe('adapter');
    expect(h.calls).not.toContain('setup.ollamaAndModel');
  });

  it('does not report an earlier failed read while it reads anew', async () => {
    h.provider = 'cloud';
    let answer = () => {};
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(aiKeys.setupProvider(), { ai_provider: 'cloud', cloud_provider: 'openai' });
    await client.fetchQuery({ queryKey: aiKeys.setupProvider(), queryFn: () => Promise.reject(new Error('mock')) }).catch(() => {});
    h.readProvider = new Promise((resolve) => { answer = resolve; });
    await openEngineStage(undefined, client);
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: /On this computer/ }));
    answer();
    await waitFor(() => expect(engines()).toEqual(['keep*']));
  });

  it('lets the user choose when the provider cannot be read at all', async () => {
    h.providerFails = true;
    await openEngineStage();
    await screen.findByRole('alert');
    fireEvent.click(screen.getByRole('radio', { name: /On this computer/ }));
    expect(engines()).toEqual(['local*', 'cloud']);
    await finish();
    expect(changes()).toEqual(['ai.setProvider:local', 'setup.ollamaAndModel']);
  });
});
