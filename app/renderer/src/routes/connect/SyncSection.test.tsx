import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { settingsKeys } from '@/hooks/useSettings';
import type { ObsidianConflict } from '@/lib/ipc';
import { SyncSection } from './SyncSection';

const h = vi.hoisted(() => ({ setObsidianSync: vi.fn(), replaceObsidianCopy: vi.fn() }));
vi.mock('@/lib/ipc', () => ({
  ipc: () => ({ settings: h }),
}));

const failures = [
  { code: 'EIO', at: '2026-11-15T10:01:00.000Z' },
  { code: 'EACCES', at: '2026-11-15T10:00:00.000Z' },
];

function setup(
  enabled = true,
  vaultPath = '/synthetic/vault',
  conflicts: Record<string, ObsidianConflict> = {}
) {
  const client = new QueryClient({
    defaultOptions: { queries: { staleTime: Infinity, retry: false, enabled: false } },
  });
  client.setQueryData(settingsKeys.obsidianSync(), enabled);
  client.setQueryData(settingsKeys.obsidianVaultPath(), vaultPath);
  client.setQueryData(settingsKeys.obsidianConflicts(), conflicts);
  client.setQueryData(settingsKeys.obsidianFailures(), failures);
  const rendered = render(
    <QueryClientProvider client={client}>
      <SyncSection />
    </QueryClientProvider>
  );
  return {
    ...rendered,
    client,
    alert: () => rendered.container.querySelector('[data-obsidian-failures]'),
  };
}

beforeEach(() => {
  h.setObsidianSync.mockReset().mockResolvedValue({ success: true });
  h.replaceObsidianCopy.mockReset();
});
afterEach(cleanup);

describe('Obsidian failure alert', () => {
  test('shows the count and newest error code as complete sentences', () => {
    const { alert } = setup();
    expect(alert()?.textContent).toBe(
      '2 notes failed to sync to your Obsidian vault. Latest error: EIO. ' +
        'Check that the vault folder exists and is writable.'
    );
  });

  test('turning sync off hides a cached failure immediately', async () => {
    const { alert, client } = setup();
    expect(alert()).not.toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('switch', { name: 'Sync to Obsidian' }));
    });
    expect(h.setObsidianSync).toHaveBeenCalledWith(false);
    expect(client.getQueryData(settingsKeys.obsidianFailures())).toEqual(failures);
    await waitFor(() => expect(alert()).toBeNull());
    client.clear();
  });

  test('hides cached failures without a vault and shows the missing-vault warning', () => {
    const { alert } = setup(true, '');
    expect(alert()).toBeNull();
    expect(screen.getByText(/Choose a vault folder to start syncing/)).toBeTruthy();
  });

  test('hides cached failures until the enabled setting is loaded', async () => {
    const { alert, client } = setup();
    await act(async () => {
      await client.resetQueries({ queryKey: settingsKeys.obsidianSync() });
    });
    await waitFor(() => expect(alert()).toBeNull());
    client.clear();
  });
});

describe('Notes changed in Obsidian', () => {
  const conflict = (name: string, reason = 'external-edit') => ({
    vaultRelPath: `Sales/${name}.md`,
    detectedAt: '2026-11-15T10:00:00.000Z',
    reason,
  });
  const conflicts = {
    a: conflict('Kickoff'),
    b: conflict('Old call', 'external-edit-on-delete'),
  };
  const useButtons = () => screen.queryAllByRole('button', { name: /^Use Steno’s version of/ });

  async function chooseStenoVersion() {
    fireEvent.click(screen.getByRole('button', { name: 'Use Steno’s version of Sales/Kickoff' }));
    expect(screen.getByRole('dialog').textContent).toContain('“Sales/Kickoff” was changed');
    expect(h.replaceObsidianCopy).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Replace' }));
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  }

  test('names each note and replaces a copy only after a confirmation', async () => {
    h.replaceObsidianCopy.mockResolvedValue({ success: true });
    setup(true, '/synthetic/vault', conflicts);
    expect(screen.getByText('2 notes edited in Obsidian weren\'t overwritten.')).toBeTruthy();
    expect(screen.getByText('Sales/Old call').parentElement?.textContent).toContain(
      'Deleted in Steno'
    );
    expect(useButtons()).toHaveLength(1);
    await chooseStenoVersion();
    expect(h.replaceObsidianCopy.mock.calls).toEqual([['a']]);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('says so when a copy could not be replaced', async () => {
    h.replaceObsidianCopy.mockResolvedValue({ success: false, error: 'error' });
    setup(true, '/synthetic/vault', conflicts);
    await chooseStenoVersion();
    expect(screen.getByRole('alert').textContent).toContain('“Sales/Kickoff” could not be replaced');
  });

  test('offers nothing to replace while sync is off', () => {
    setup(false, '/synthetic/vault', conflicts);
    expect(screen.getByText('Sales/Kickoff')).toBeTruthy();
    expect(useButtons()).toHaveLength(0);
  });
});
