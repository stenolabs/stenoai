import { beforeEach, describe, expect, test, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ResultError } from '@/lib/result';

const calls = vi.hoisted(() => ({ log: [] as string[] }));
const backend = vi.hoisted(() => ({
  list: vi.fn(),
  test: vi.fn(),
}));

vi.mock('@/hooks/useAi', () => {
  const recorder = (name: string, impl?: (arg: unknown) => Promise<unknown>) => () => ({
    mutateAsync: async (arg: unknown) => {
      calls.log.push(arg === undefined ? name : `${name}:${String(arg)}`);
      return impl ? impl(arg) : {};
    },
    mutate: (arg: unknown) => {
      calls.log.push(`${name}:${String(arg)}`);
    },
  });
  return {
    aiKeys: { provider: () => ['ai', 'provider'] },
    useSetCloudApiUrl: recorder('url'),
    useSetCloudApiKey: recorder('key'),
    useSetCloudModel: recorder('model'),
    useListCloudModels: recorder('list', () => backend.list()),
    useTestCloudApi: recorder('test', () => backend.test()),
  };
});

import { LiteLlmFields } from './LiteLlmFields';

function renderFields(props: Partial<React.ComponentProps<typeof LiteLlmFields>> = {}) {
  const onConnectedChange = vi.fn();
  const ensureProvider = vi.fn(async () => {
    calls.log.push('provider:litellm');
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <LiteLlmFields variant="setup" ensureProvider={ensureProvider} onConnectedChange={onConnectedChange} {...props} />
    </QueryClientProvider>,
  );
  return { onConnectedChange, ensureProvider };
}

describe('LiteLlmFields', () => {
  beforeEach(() => {
    calls.log = [];
    backend.list.mockReset();
    backend.test.mockReset();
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
    // The URL is shown and saved as the /v1 base; an empty key clears any
    // other provider's key (onboarding), and the provider is set first.
    expect((screen.getByLabelText('Gateway URL') as HTMLInputElement).value).toBe('https://gw.example.com/v1');
    expect(calls.log).toEqual(['provider:litellm', 'url:https://gw.example.com/v1', 'key:', 'list']);
    expect(screen.getByRole('combobox', { name: 'Model' }).textContent).toContain('team-gpt');

    fireEvent.click(screen.getByRole('button', { name: 'Test connection' }));
    expect(await screen.findByText('Connected · team-gpt answered')).toBeTruthy();
    expect(calls.log.slice(4)).toEqual(['provider:litellm', 'url:https://gw.example.com/v1', 'key:', 'model:team-gpt', 'test']);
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
    expect(calls.log).toContain('key:sk-virtual');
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
});
