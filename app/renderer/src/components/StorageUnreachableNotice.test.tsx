import { describe, test, expect, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

/**
 * Once the storage folder is back, the notes and folders that failed to load
 * while it was away are read again, not only the notice hidden.
 */

let reachable = false;
const getStorageStatus = vi.fn(async () => ({ success: true, reachable, path: '/Volumes/Notes' }));
vi.mock('@/lib/ipc', () => ({ ipc: () => ({ settings: { getStorageStatus } }) }));

const { StorageUnreachableNotice } = await import('./StorageUnreachableNotice');

describe('StorageUnreachableNotice', () => {
  test('Try again after the folder came back reloads notes and folders', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    render(
      <QueryClientProvider client={client}>
        <StorageUnreachableNotice />
      </QueryClientProvider>,
    );
    const retry = await screen.findByRole('button', { name: 'Try again' });
    expect(invalidate).not.toHaveBeenCalled();
    reachable = true;
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByTestId('storage-unreachable')).toBeNull());
    const keys = invalidate.mock.calls.map(([f]) => JSON.stringify(f?.queryKey));
    expect(keys).toContain(JSON.stringify(['meetings']));
    expect(keys).toContain(JSON.stringify(['folders']));
  });
});
