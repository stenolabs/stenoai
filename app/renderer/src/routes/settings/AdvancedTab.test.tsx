import { describe, test, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { AdvancedTab } from './AdvancedTab';

// Reset button on the storage-location row must clear the custom override by
// sending '' to the backend (set-storage-path treats '' as "use default"),
// NOT the default path itself — which the backend records as a fresh custom
// override, so "Reset" would visually hide itself while leaving the override
// in place (#304).

const customPath = vi.hoisted(() => ({ value: '/custom/path' as string | null }));
type SetResult = { success: true } | { success: false; error: string; in_use?: boolean };
const setStoragePath = vi.fn(async (path: string): Promise<SetResult> => {
  customPath.value = path || null;
  return { success: true };
});
const pickStorageFolder = vi.fn(async () => ({ success: true, folderPath: '/new/path' }));

vi.mock('@/lib/ipc', () => ({
  ipc: () => ({
    settings: {
      getStoragePath: async () => ({
        success: true,
        storage_path: customPath.value ?? '/default/path',
        default_path: '/default/path',
        custom_path: customPath.value,
      }),
      setStoragePath,
      pickStorageFolder,
      getTelemetry: async () => ({
        success: true,
        telemetry_enabled: false,
        anonymous_id: null,
      }),
      setTelemetry: async () => ({ success: true }),
    },
    system: { clearState: async () => ({ success: true }) },
  }),
}));

function renderTab() {
  const qc = new QueryClient({
    defaultOptions: {
      queries: { retry: false, gcTime: Infinity },
      mutations: { retry: false },
    },
  });
  render(
    <QueryClientProvider client={qc}>
      <AdvancedTab />
    </QueryClientProvider>,
  );
  return qc;
}

describe('AdvancedTab storage reset', () => {
  beforeEach(() => {
    setStoragePath.mockClear();
    customPath.value = '/custom/path';
  });

  test('Reset clears the custom override with an empty string, not the default path', async () => {
    renderTab();

    // Reset only appears once the storage query resolves with a custom path.
    const reset = await screen.findByRole('button', { name: 'Reset' });
    fireEvent.click(reset);
    expect((await screen.findByRole('dialog')).textContent).toContain('saved in /default/path');
    expect(setStoragePath).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Change location' }));

    await waitFor(() => expect(setStoragePath).toHaveBeenCalledTimes(1));
    expect(setStoragePath).toHaveBeenCalledWith('');
    expect(await screen.findByTitle('/default/path')).toBeTruthy();
  });

  test('a chosen folder is set only after the notice is confirmed', async () => {
    const qc = renderTab();
    qc.setQueryData(['meetings', 'list'], []);
    qc.setQueryData(['folders', 'list'], []);
    await screen.findByRole('button', { name: 'Reset' });
    fireEvent.click(screen.getByRole('button', { name: 'Choose…' }));

    const dialog = await screen.findByRole('dialog', { name: 'Change the storage location?' });
    expect(dialog.textContent).toContain('saved in /new/path');
    expect(dialog.textContent).toContain('the notes in /custom/path stay there and will no longer appear');
    expect(setStoragePath).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Change location' }));
    await waitFor(() => expect(setStoragePath).toHaveBeenCalledWith('/new/path'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByTitle('/new/path')).toBeTruthy();
    // Both lists were read from the location before.
    expect(qc.getQueryState(['meetings', 'list'])?.isInvalidated).toBe(true);
    expect(qc.getQueryState(['folders', 'list'])?.isInvalidated).toBe(true);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('leaving the default location says what still shows its notes', async () => {
    customPath.value = null;
    renderTab();
    await screen.findByTitle('/default/path');
    fireEvent.click(screen.getByRole('button', { name: 'Choose…' }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('stay in /default/path. They still appear in your list of notes, but folders');
  });

  test('Cancel changes nothing', async () => {
    renderTab();
    await screen.findByRole('button', { name: 'Reset' });
    fireEvent.click(screen.getByRole('button', { name: 'Choose…' }));
    await screen.findByRole('dialog');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));

    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(setStoragePath).not.toHaveBeenCalled();
  });

  test('a refusal is shown under the path', async () => {
    setStoragePath.mockResolvedValueOnce({ success: false, error: 'Steno is recording.', in_use: true });
    renderTab();
    await screen.findByRole('button', { name: 'Reset' });
    fireEvent.click(screen.getByRole('button', { name: 'Choose…' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Change location' }));

    expect((await screen.findByRole('alert')).textContent).toBe('Steno is recording.');
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
