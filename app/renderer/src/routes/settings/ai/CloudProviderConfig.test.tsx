import { beforeEach, describe, expect, test, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { CloudProviderConfig } from './CloudProviderConfig';

/**
 * A cloud API key is saved only for the service it was typed for: the field
 * tells main which one that was, waits for a change of service still being
 * saved, and is emptied when the service or its address changes.
 */

const ONE = 'https://one.example/v1';
const TWO = 'https://two.example/v1';

const backend = vi.hoisted(() => ({
  provider: 'custom',
  url: '',
  saved: [] as Array<{ key: string; provider: string; url: string }>,
  /** While set, an address change waits for it, like the backend process does. */
  urlGate: null as Promise<void> | null,
  urlError: null as string | null,
  keyError: null as { error: string; error_code?: string } | null,
  keyGate: null as Promise<void> | null,
  providerGate: null as Promise<void> | null,
  tested: [] as string[],
}));

vi.mock('@/lib/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/ipc')>()),
  ipc: () => ({
    ai: {
      getProvider: async () => ({
        success: true,
        ai_provider: 'cloud',
        cloud_provider: backend.provider,
        cloud_api_url: backend.url,
        cloud_model: 'gpt-4o-mini',
        cloud_api_key_set: false,
      }),
      setCloudProvider: async (provider: string) => {
        if (backend.providerGate) await backend.providerGate;
        backend.provider = provider;
        return { success: true };
      },
      testCloudApi: async () => {
        backend.tested.push(backend.provider);
        return { success: true, models: ['only-from-the-test'] };
      },
      setCloudApiUrl: async (url: string) => {
        const { urlGate, urlError } = backend;
        if (urlGate) await urlGate;
        if (urlError) return { success: false, error: urlError };
        backend.url = url;
        return { success: true };
      },
      setCloudApiKey: async (key: string, service: { provider: string; url: string }) => {
        const { keyGate, keyError } = backend;
        if (keyGate) await keyGate;
        if (keyError) return { success: false, ...keyError };
        // The rule of app/cloud-key-store.js.
        if (service.provider !== backend.provider || service.url !== backend.url) {
          return { success: false, error: 'changed', error_code: 'service_changed' };
        }
        backend.saved.push({ key, provider: backend.provider, url: backend.url });
        return { success: true };
      },
    },
  }),
}));

async function renderConfig() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <CloudProviderConfig />
    </QueryClientProvider>,
  );
  const url = await screen.findByLabelText<HTMLInputElement>('API base URL');
  await waitFor(() => expect(url.value).toBe(backend.url));
  return { url, key: screen.getByLabelText<HTMLInputElement>('API key') };
}

const enter = (field: HTMLInputElement, value: string) => {
  fireEvent.change(field, { target: { value } });
  fireEvent.blur(field);
};

describe('CloudProviderConfig key field', () => {
  beforeEach(() => {
    backend.provider = 'custom';
    backend.url = ONE;
    backend.saved = [];
    backend.urlGate = null;
    backend.urlError = null;
    backend.keyError = null;
    backend.keyGate = null;
    backend.providerGate = null;
    backend.tested = [];
  });

  test('a changed address empties the key field, so the old key is not saved for it', async () => {
    const { url, key } = await renderConfig();
    enter(key, 'key-one');
    await waitFor(() => expect(backend.saved).toHaveLength(1));

    enter(url, TWO);
    expect(key.value).toBe('');
    await waitFor(() => expect(backend.url).toBe(TWO));
    // Passing through the field again saves nothing.
    fireEvent.focus(key);
    fireEvent.blur(key);
    await act(async () => {});
    expect(backend.saved).toEqual([{ key: 'key-one', provider: 'custom', url: ONE }]);
  });

  test('a key entered while the new address is still being saved goes to the new address', async () => {
    let release = () => {};
    backend.urlGate = new Promise((resolve) => (release = resolve));
    const { url, key } = await renderConfig();
    enter(url, TWO);
    enter(key, 'key-two');
    await act(async () => {});
    expect(backend.saved).toEqual([]);

    await act(async () => release());
    await waitFor(() => expect(backend.saved).toEqual([{ key: 'key-two', provider: 'custom', url: TWO }]));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('of two quick address changes, the first one landing leaves the key for the second alone', async () => {
    const THREE = 'https://three.example/v1';
    const gates: Array<() => void> = [];
    const gate = () => new Promise<void>((resolve) => gates.push(resolve));
    const { url, key } = await renderConfig();
    backend.urlGate = gate();
    enter(url, TWO);
    await act(async () => {});
    backend.urlGate = gate();
    // Set directly: the field takes over the saved address in between.
    enter(url, THREE);
    enter(key, 'key-three');
    await act(async () => gates[0]!());
    await waitFor(() => expect(backend.url).toBe(TWO));
    await act(async () => {});
    expect(key.value).toBe('key-three');
    expect(backend.saved).toEqual([]);

    await act(async () => gates[1]!());
    await waitFor(() => expect(backend.saved).toEqual([{ key: 'key-three', provider: 'custom', url: THREE }]));
  });

  test('a key typed for an address that could not be saved is not saved for the old one', async () => {
    let release = () => {};
    backend.urlGate = new Promise((resolve) => (release = resolve));
    backend.urlError = 'disk full';
    const { url, key } = await renderConfig();
    enter(url, TWO);
    fireEvent.change(key, { target: { value: 'key-t' } });
    await act(async () => release());
    expect(await screen.findByText(/This address could not be saved/)).toBeTruthy();
    // A test would ask the earlier address.
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    enter(key, 'key-two');
    expect(await screen.findByText(/the service or its address changed/)).toBeTruthy();
    expect(key.value).toBe('');
    expect(backend.tested).toEqual([]);
    expect(backend.saved).toEqual([]);
  });

  test('a refused or failed save is shown at the field until the key is edited', async () => {
    const { key } = await renderConfig();
    backend.url = TWO; // changed elsewhere, this window does not know yet
    enter(key, 'key-one');
    expect((await screen.findByRole('alert')).textContent).toContain('the service or its address changed');
    expect(backend.saved).toEqual([]);

    backend.keyError = { error: 'Secure storage is not available on this computer' };
    fireEvent.change(key, { target: { value: 'key-one-b' } });
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.blur(key);
    expect((await screen.findByRole('alert')).textContent).toBe('Could not save the API key. Try again.');
  });

  test('a late refusal of one key leaves the key typed for the next address alone', async () => {
    let release = () => {};
    backend.keyGate = new Promise((resolve) => (release = resolve));
    backend.keyError = { error: 'changed', error_code: 'service_changed' };
    const { url, key } = await renderConfig();
    enter(key, 'key-one');
    await act(async () => {});
    enter(url, TWO);
    await waitFor(() => expect(backend.url).toBe(TWO));
    fireEvent.change(key, { target: { value: 'key-two' } });

    await act(async () => release());
    await act(async () => {});
    expect(key.value).toBe('key-two');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('a test started while the service is being changed shows the models of the new one', async () => {
    backend.provider = 'openai';
    Element.prototype.scrollIntoView ??= () => {}; // jsdom has none, the select needs it
    let release = () => {};
    backend.providerGate = new Promise((resolve) => (release = resolve));
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <CloudProviderConfig />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(qc.isFetching()).toBe(0));
    fireEvent.keyDown(screen.getByTestId('cloud-service-select'), { key: 'Enter' });
    fireEvent.click(await screen.findByRole('option', { name: /^Custom endpoint/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Test connection', hidden: true }));
    await act(async () => {});
    expect(backend.tested).toEqual([]);

    await act(async () => release());
    await screen.findByLabelText('API base URL');
    expect(await screen.findByText('1 models available')).toBeTruthy();
    expect(backend.tested).toEqual(['custom']);
    // Without a list for this service there is a text field here.
    expect(screen.getByTestId('cloud-model-select')).toBeTruthy();
  });

  test('a test is dropped when its address is changed again before it could start', async () => {
    const gates: Array<() => void> = [];
    const gate = () => new Promise<void>((resolve) => gates.push(resolve));
    const { url } = await renderConfig();
    backend.urlGate = gate();
    enter(url, TWO);
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    await act(async () => {});
    backend.urlGate = gate();
    enter(url, 'https://three.example/v1');
    await act(async () => gates[0]!());
    await waitFor(() => expect(backend.url).toBe(TWO));
    await act(async () => {});
    expect(backend.tested).toEqual([]);
    await act(async () => gates[1]!());
    await act(async () => {});
    expect(backend.tested).toEqual([]);
  });

  test('a custom service without an address asks for it', async () => {
    backend.url = '';
    backend.keyError = { error: 'no address', error_code: 'address_missing' };
    const { key } = await renderConfig();
    enter(key, 'key');
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Enter the API base URL first, then the API key.',
    );
  });
});
