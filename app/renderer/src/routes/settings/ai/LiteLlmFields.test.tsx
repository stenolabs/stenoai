import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ResultError } from '@/lib/result';

const calls = vi.hoisted(() => ({ log: [] as string[] }));
const backend = vi.hoisted(() => ({
  list: vi.fn(),
  test: vi.fn(),
  url: vi.fn(),
  key: vi.fn(),
}));

vi.mock('@/hooks/useAi', () => {
  // Address and key come with the service they are for.
  const text = (arg: unknown) => {
    const { url, provider, key, service, model } = arg as {
      url?: string; provider?: string; key?: string; model?: string; service?: { provider: string; url: string };
    };
    if (model) return model;
    if (service) return `${key} for ${service.provider} ${service.url}`;
    return provider ? `${url} (${provider})` : String(arg);
  };
  const recorder = (name: string, impl?: (arg: unknown) => Promise<unknown>) => () => ({
    mutateAsync: async (arg: unknown) => {
      calls.log.push(arg === undefined ? name : `${name}:${text(arg)}`);
      return impl ? impl(arg) : {};
    },
    mutate: (arg: unknown) => {
      calls.log.push(`${name}:${text(arg)}`);
    },
  });
  return {
    aiKeys: { provider: () => ['ai', 'provider'] },
    useSetCloudApiUrl: recorder('url', () => backend.url()),
    useSetCloudApiKey: recorder('key', () => backend.key()),
    useSetCloudModel: recorder('model'),
    useListCloudModels: recorder('list', () => backend.list()),
    useTestCloudApi: recorder('test', () => backend.test()),
  };
});

import { LiteLlmFields } from './LiteLlmFields';

function renderFields(props: Partial<React.ComponentProps<typeof LiteLlmFields>> = {}, client = new QueryClient()) {
  const onConnectedChange = vi.fn();
  const ensureProvider = vi.fn(async () => {
    calls.log.push('provider:litellm');
  });
  const { unmount } = render(
    <QueryClientProvider client={client}>
      <LiteLlmFields variant="setup" ensureProvider={ensureProvider} onConnectedChange={onConnectedChange} {...props} />
    </QueryClientProvider>,
  );
  return { onConnectedChange, ensureProvider, unmount };
}

describe('LiteLlmFields', () => {
  beforeEach(() => {
    calls.log = [];
    backend.list.mockReset();
    backend.test.mockReset();
    backend.url.mockReset().mockResolvedValue({});
    backend.key.mockReset().mockResolvedValue({});
  });

  test('refuses a non-http gateway URL without saving anything', async () => {
    renderFields();
    fireEvent.change(screen.getByLabelText('Gateway URL'), { target: { value: 'ftp://gw.example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Load models' }));
    expect(await screen.findByText(/Enter an address starting with http/)).toBeTruthy();
    expect(screen.getByLabelText('Gateway URL').getAttribute('aria-invalid')).toBe('true');
    expect(calls.log).toEqual([]);
  });

  test('lists models from the gateway, then a test connects with the first one', async () => {
    backend.list.mockResolvedValue({ models: ['team-gpt', 'team-claude'] });
    backend.test.mockResolvedValue({ model: 'team-gpt' });
    const { onConnectedChange } = renderFields();
    fireEvent.change(screen.getByLabelText('Gateway URL'), { target: { value: 'https://gw.example.com/' } });
    expect(screen.getByText(/Steno asks gw\.example\.com for its model list/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Load models' }));

    expect(await screen.findByText('2 models from your gateway')).toBeTruthy();
    // The URL is shown and saved as the /v1 base, after the provider. An empty
    // key field changes nothing.
    expect((screen.getByLabelText('Gateway URL') as HTMLInputElement).value).toBe('https://gw.example.com/v1');
    expect(calls.log).toEqual(['provider:litellm', 'url:https://gw.example.com/v1 (litellm)', 'list']);
    expect(screen.getByRole('combobox', { name: 'Model' }).textContent).toContain('team-gpt');

    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    expect(await screen.findByText('Connected · team-gpt answered')).toBeTruthy();
    expect(calls.log.slice(3)).toEqual(['provider:litellm', 'url:https://gw.example.com/v1 (litellm)', 'model:team-gpt', 'test']);
    await waitFor(() => expect(onConnectedChange).toHaveBeenLastCalledWith('team-gpt'));

    // Changing the key afterwards needs a new test.
    fireEvent.change(screen.getByLabelText('Virtual key (optional)'), { target: { value: 'sk-new' } });
    await waitFor(() => expect(onConnectedChange).toHaveBeenLastCalledWith(null));
  });

  test('a listing failure falls back to typing the model name', async () => {
    backend.list.mockRejectedValue(new ResultError('Gateway HTTP 404: Not Found', 'unknown'));
    backend.test.mockResolvedValue({ model: 'my-model' });
    const { onConnectedChange } = renderFields();
    fireEvent.change(screen.getByLabelText('Gateway URL'), { target: { value: 'http://localhost:4000' } });
    fireEvent.change(screen.getByLabelText('Virtual key (optional)'), { target: { value: 'sk-virtual' } });
    fireEvent.click(screen.getByRole('button', { name: 'Load models' }));

    expect(await screen.findByText(/Couldn't load the model list \(Gateway HTTP 404: Not Found\)\. You can type the model name instead\./)).toBeTruthy();
    const modelInput = screen.getByRole('textbox', { name: 'Model' });
    fireEvent.change(modelInput, { target: { value: 'my-model' } });
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    expect(await screen.findByText('Connected · my-model answered')).toBeTruthy();
    expect(calls.log).toContain('key:sk-virtual for litellm http://localhost:4000/v1');
    expect(calls.log).toContain('model:my-model');
    await waitFor(() => expect(onConnectedChange).toHaveBeenLastCalledWith('my-model'));
  });

  test('a rejected key is explained', async () => {
    backend.test.mockRejectedValue(new ResultError('Error code: 401 - Authentication Error', 'invalid_key'));
    renderFields({ initialModel: 'team-gpt' });
    fireEvent.change(screen.getByLabelText('Gateway URL'), { target: { value: 'https://gw.example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    expect(await screen.findByText(/didn't accept that virtual key/)).toBeTruthy();
  });

  test('Settings keeps a stored key when the field is left empty', async () => {
    backend.test.mockResolvedValue({ model: 'team-gpt' });
    renderFields({ variant: 'settings', keyStored: true, initialUrl: 'https://gw.example.com/v1', initialModel: 'team-gpt', ensureProvider: undefined });
    expect(screen.getByRole('button', { name: 'Remove key' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    expect(await screen.findByText('Connected · team-gpt answered')).toBeTruthy();
    expect(calls.log.some((c) => c.startsWith('key:'))).toBe(false);
  });

  const saved = { variant: 'settings' as const, keyStored: true, initialUrl: 'https://gw.example.com/v1', initialModel: 'team-gpt', ensureProvider: undefined };

  test('Settings saves address, key and model on leaving a field, in that order', async () => {
    renderFields(saved);
    const url = screen.getByLabelText('Gateway URL');
    fireEvent.change(url, { target: { value: 'https://two.example.com' } });
    fireEvent.blur(url);
    const model = screen.getByRole('textbox', { name: 'Model' });
    fireEvent.change(model, { target: { value: 'other' } });
    fireEvent.blur(model);
    await waitFor(() => expect(calls.log).toEqual(['url:https://two.example.com/v1 (litellm)', 'model:other']));
    const key = screen.getByLabelText('Virtual key (optional)');
    fireEvent.change(key, { target: { value: 'sk-two' } });
    fireEvent.blur(key);
    await waitFor(() => expect(calls.log).toContain('key:sk-two for litellm https://two.example.com/v1'));
  });

  test('a key saved for one gateway is not sent to the next', async () => {
    renderFields(saved);
    const key = screen.getByLabelText<HTMLInputElement>('Virtual key (optional)');
    fireEvent.change(key, { target: { value: 'sk-one' } });
    fireEvent.blur(key);
    await waitFor(() => expect(calls.log).toContain('key:sk-one for litellm https://gw.example.com/v1'));
    const url = screen.getByLabelText('Gateway URL');
    fireEvent.change(url, { target: { value: 'https://two.example.com' } });
    fireEvent.blur(url);
    expect(await screen.findByText(/The key was for the gateway you had before/)).toBeTruthy();
    expect(key.value).toBe('');
    expect(calls.log.filter((c) => c.startsWith('key:'))).toHaveLength(1);
  });

  test('nor when leaving the address and a click save one after the other', async () => {
    backend.list.mockResolvedValue({ models: ['m'] });
    renderFields(saved);
    const key = screen.getByLabelText<HTMLInputElement>('Virtual key (optional)');
    fireEvent.change(key, { target: { value: 'sk-one' } });
    fireEvent.blur(key);
    await waitFor(() => expect(calls.log).toContain('key:sk-one for litellm https://gw.example.com/v1'));
    const url = screen.getByLabelText('Gateway URL');
    fireEvent.change(url, { target: { value: 'https://two.example.com' } });
    fireEvent.blur(url);
    fireEvent.click(screen.getByRole('button', { name: 'Load models' }));
    await waitFor(() => expect(calls.log.filter((c) => c.startsWith('url:https://two'))).toHaveLength(2));
    expect(await screen.findByText(/The key was for the gateway you had before/)).toBeTruthy();
    expect(calls.log.filter((c) => c.startsWith('key:'))).toHaveLength(1);
    expect(calls.log).not.toContain('list');
  });

  test('a key typed just before leaving Settings is saved, also behind another save', async () => {
    let answer = (_: { models: string[] }) => {};
    backend.list.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const { unmount } = renderFields({ ...saved, ensureProvider: async () => {} });
    fireEvent.click(screen.getByRole('button', { name: 'Load models' }));
    await waitFor(() => expect(calls.log).toContain('list'));
    const key = screen.getByLabelText('Virtual key (optional)');
    fireEvent.change(key, { target: { value: 'sk-last' } });
    fireEvent.blur(key);
    unmount();
    answer({ models: ['late'] });
    await waitFor(() => expect(calls.log).toContain('key:sk-last for litellm https://gw.example.com/v1'));
    expect(calls.log).not.toContain('model:late');
  });

  test('a model typed while the list loads stays', async () => {
    let answer = (_: { models: string[] }) => {};
    backend.list.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    renderFields(saved);
    fireEvent.click(screen.getByRole('button', { name: 'Load models' }));
    await waitFor(() => expect(calls.log).toContain('list'));
    const model = screen.getByRole<HTMLInputElement>('textbox', { name: 'Model' });
    fireEvent.change(model, { target: { value: 'my-own' } });
    answer({ models: ['first'] });
    expect(await screen.findByText('1 models from your gateway')).toBeTruthy();
    expect(model.value).toBe('my-own');
    expect(calls.log).not.toContain('model:first');
  });

  test('removing the key ends "Connected", and a failure is shown', async () => {
    backend.test.mockResolvedValue({ model: 'team-gpt' });
    renderFields(saved);
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    expect(await screen.findByText('Connected · team-gpt answered')).toBeTruthy();
    backend.key.mockRejectedValue(new ResultError('locked', undefined));
    fireEvent.click(screen.getByRole('button', { name: 'Remove key' }));
    expect(await screen.findByText(/The key could not be removed/)).toBeTruthy();
    expect(screen.queryByText('Connected · team-gpt answered')).toBeNull();
    expect(calls.log).toContain('key: for litellm https://gw.example.com/v1');
  });

  test('a refused address is explained and nothing else is saved', async () => {
    backend.url.mockRejectedValue(new ResultError('Use https://', 'insecure_url'));
    renderFields({ initialModel: 'm' });
    fireEvent.change(screen.getByLabelText('Gateway URL'), { target: { value: 'http://gw.example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    expect(await screen.findByText(/Use https:\/\/ here/)).toBeTruthy();
    expect(calls.log).toEqual(['provider:litellm', 'url:http://gw.example.com/v1 (litellm)']);
  });

  test('a model list asked for with an earlier address is dropped', async () => {
    let answer = (_: { models: string[] }) => {};
    backend.list.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    renderFields(saved);
    fireEvent.click(screen.getByRole('button', { name: 'Load models' }));
    await waitFor(() => expect(calls.log).toContain('list'));
    fireEvent.change(screen.getByLabelText('Gateway URL'), { target: { value: 'https://two.example.com' } });
    answer({ models: ['from-one'] });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Load models' })).toBeTruthy());
    expect(screen.queryByText(/models from your gateway/)).toBeNull();
    expect(calls.log).not.toContain('model:from-one');
  });

  test('going back to the first address while a list loads saves the first one last', async () => {
    let answer = (_: { models: string[] }) => {};
    backend.list.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const { unmount } = renderFields(saved);
    fireEvent.click(screen.getByRole('button', { name: 'Load models' }));
    await waitFor(() => expect(calls.log).toContain('list'));
    const url = screen.getByLabelText('Gateway URL');
    for (const value of ['https://two.example.com/v1', 'https://gw.example.com/v1']) {
      fireEvent.change(url, { target: { value } });
      fireEvent.blur(url);
    }
    unmount();
    answer({ models: [] });
    await waitFor(() => expect(calls.log.filter((c) => c.startsWith('url:'))).toHaveLength(3));
    expect(calls.log.filter((c) => c.startsWith('url:')).pop()).toBe('url:https://gw.example.com/v1 (litellm)');
  });

  test('opened again while an address waits to be saved, the fields show that address', async () => {
    let answer = (_: { models: string[] }) => {};
    backend.list.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const client = new QueryClient();
    const { unmount } = renderFields(saved, client);
    fireEvent.click(screen.getByRole('button', { name: 'Load models' }));
    await waitFor(() => expect(calls.log).toContain('list'));
    const url = screen.getByLabelText('Gateway URL');
    fireEvent.change(url, { target: { value: 'https://two.example.com/v1' } });
    fireEvent.blur(url);
    unmount();
    renderFields(saved, client);
    expect(screen.getByLabelText<HTMLInputElement>('Gateway URL').value).toBe('https://two.example.com/v1');
    answer({ models: [] });
    await waitFor(() => expect(calls.log).toContain('url:https://two.example.com/v1 (litellm)'));
  });

  test('setup closed while "Load models" waits saves nothing', async () => {
    let answer = (_: { models: string[] }) => {};
    backend.list.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const client = new QueryClient();
    const first = renderFields({ initialUrl: 'https://one.example.com/v1' }, client);
    fireEvent.click(screen.getByRole('button', { name: 'Load models' }));
    await waitFor(() => expect(calls.log).toContain('list'));
    first.unmount();
    const second = renderFields({}, client);
    fireEvent.change(screen.getByLabelText('Gateway URL'), { target: { value: 'https://two.example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Load models' }));
    second.unmount();
    answer({ models: [] });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls.log).toEqual(['provider:litellm', 'url:https://one.example.com/v1 (litellm)', 'list']);
  });

  test('a saved address that arrives late does not replace the one a typed key is for', () => {
    const client = new QueryClient();
    const fields = (initialUrl: string) => (
      <QueryClientProvider client={client}>
        <LiteLlmFields variant="settings" initialUrl={initialUrl} />
      </QueryClientProvider>
    );
    const { rerender } = render(fields('https://one.example.com/v1'));
    fireEvent.change(screen.getByLabelText('Virtual key (optional)'), { target: { value: 'sk-one' } });
    rerender(fields('https://two.example.com/v1'));
    expect(screen.getByLabelText<HTMLInputElement>('Gateway URL').value).toBe('https://one.example.com/v1');
  });

  test('a key typed for the first address does not go to the one saved in between', async () => {
    let answer = (_: { models: string[] }) => {};
    let savedSecond = () => {};
    backend.list.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    renderFields(saved);
    fireEvent.click(screen.getByRole('button', { name: 'Load models' }));
    await waitFor(() => expect(calls.log).toContain('list'));
    const url = screen.getByLabelText<HTMLInputElement>('Gateway URL');
    fireEvent.change(url, { target: { value: 'https://two.example.com/v1' } });
    fireEvent.blur(url);
    fireEvent.change(url, { target: { value: 'https://gw.example.com/v1' } });
    fireEvent.blur(url);
    const key = screen.getByLabelText('Virtual key (optional)');
    fireEvent.change(key, { target: { value: 'sk-one' } });
    // The first address is not saved again before the key field is left.
    backend.url
      .mockResolvedValueOnce({})
      .mockReturnValueOnce(new Promise((resolve) => (savedSecond = () => resolve({}))));
    answer({ models: [] });
    await waitFor(() => expect(calls.log.filter((c) => c.startsWith('url:'))).toHaveLength(3));
    expect(url.value).toBe('https://gw.example.com/v1');
    fireEvent.blur(key);
    savedSecond();
    await waitFor(() => expect(calls.log).toContain('key:sk-one for litellm https://gw.example.com/v1'));
    expect(calls.log.some((c) => c.startsWith('key:') && c.includes('two.example.com'))).toBe(false);
  });

  test('an address typed back but not left yet is not replaced by the one just saved', async () => {
    const client = new QueryClient();
    const fields = (initialUrl: string) => (
      <QueryClientProvider client={client}>
        <LiteLlmFields variant="settings" initialUrl={initialUrl} />
      </QueryClientProvider>
    );
    const { rerender } = render(fields('https://one.example.com/v1'));
    const url = screen.getByLabelText<HTMLInputElement>('Gateway URL');
    fireEvent.change(url, { target: { value: 'https://two.example.com/v1' } });
    fireEvent.blur(url);
    fireEvent.change(url, { target: { value: 'https://one.example.com/v1' } });
    await waitFor(() => expect(calls.log).toContain('url:https://two.example.com/v1 (litellm)'));
    rerender(fields('https://two.example.com/v1'));
    expect(url.value).toBe('https://one.example.com/v1');
    fireEvent.blur(url);
    await waitFor(() => expect(calls.log).toContain('url:https://one.example.com/v1 (litellm)'));
  });

  test('a choice of the service that has to wait learns that the fields were closed', async () => {
    let turn = () => {};
    const { unmount } = renderFields({
      ensureProvider: async (isOpen) => {
        await new Promise<void>((resolve) => (turn = resolve));
        calls.log.push(isOpen() ? 'provider:litellm' : 'closed');
      },
    });
    fireEvent.change(screen.getByLabelText('Gateway URL'), { target: { value: 'https://gw.example.com' } });
    fireEvent.click(screen.getByRole('button', { name: 'Load models' }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    unmount();
    turn();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls.log).toEqual(['closed']);
  });
});
