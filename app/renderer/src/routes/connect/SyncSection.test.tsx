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
  const conflict = (name: string, reason = 'external-edit', replaceable = true) => ({
    vaultRelPath: `Sales/${name}.md`,
    path: `/synthetic/vault/Sales/${name}.md`,
    detectedAt: '2026-11-15T10:00:00.000Z',
    reason,
    replaceable,
  });
  const conflicts = {
    a: conflict('Kickoff'),
    b: conflict('Old call', 'external-edit-on-delete', false),
  };
  // `hidden`: also while a dialog covers the page.
  const useButtons = (hidden = false) =>
    screen.queryAllByRole('button', { name: /^Use Steno’s version of/, hidden });

  async function chooseStenoVersion(calls = 1) {
    fireEvent.click(screen.getByRole('button', { name: 'Use Steno’s version of Sales/Kickoff' }));
    expect(screen.getByRole('dialog').textContent).toContain(
      '/synthetic/vault/Sales/Kickoff.md holds text that Steno did not write'
    );
    expect(h.replaceObsidianCopy).toHaveBeenCalledTimes(calls - 1);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Replace' }));
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  }

  test('names each note and replaces a copy only after a confirmation', async () => {
    h.replaceObsidianCopy.mockResolvedValue({ success: true });
    setup(true, '/synthetic/vault', conflicts);
    expect(screen.getByText("2 notes edited in Obsidian weren't overwritten.")).toBeTruthy();
    expect(screen.getByText('Sales/Old call').parentElement?.textContent).toContain(
      'Deleted in Steno'
    );
    expect(useButtons()).toHaveLength(1);
    await chooseStenoVersion();
    expect(h.replaceObsidianCopy.mock.calls).toEqual([['a', '/synthetic/vault/Sales/Kickoff.md']]);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  test('says so when a copy could not be replaced', async () => {
    h.replaceObsidianCopy.mockResolvedValue({ success: false, error: 'error' });
    setup(true, '/synthetic/vault', conflicts);
    await chooseStenoVersion();
    expect(screen.getByRole('alert').textContent).toContain('“Sales/Kickoff” was not replaced');
    h.replaceObsidianCopy.mockResolvedValue({ success: false, error: 'trashed' });
    await chooseStenoVersion(2);
    expect(screen.getByRole('alert').textContent).toContain('“Sales/Kickoff” is in the trash');
  });

  test('forgets its question and its error once the conflict is gone', async () => {
    h.replaceObsidianCopy.mockResolvedValue({ success: false, error: 'error' });
    const { client } = setup(true, '/synthetic/vault', conflicts);
    const list = async (c: Record<string, ObsidianConflict>, buttons: number) => {
      act(() => void client.setQueryData(settingsKeys.obsidianConflicts(), c));
      await waitFor(() => expect(useButtons(true)).toHaveLength(buttons));
    };
    await chooseStenoVersion();
    await list({ b: conflicts.b }, 0);
    await list(conflicts, 1);
    expect(screen.queryByRole('alert')).toBeNull();

    fireEvent.click(useButtons()[0]);
    await list({ ...conflicts, a: conflict('Kickoff', 'external-edit-on-delete', false) }, 0);
    expect(screen.queryByRole('dialog')).toBeNull();
    await list(conflicts, 1);
    expect(screen.queryByRole('dialog')).toBeNull();

    // The same note, but another file than the one in the question.
    fireEvent.click(useButtons()[0]);
    act(
      () =>
        void client.setQueryData(settingsKeys.obsidianConflicts(), {
          a: { ...conflicts.a, path: '/other/vault/Sales/Kickoff.md' },
        })
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(h.replaceObsidianCopy).toHaveBeenCalledTimes(1);
  });

  test('lists a file that Steno did not make without offering to replace it', () => {
    setup(true, '/synthetic/vault', { a: conflict('Kickoff', 'external-edit', false) });
    expect(screen.getByText('Sales/Kickoff')).toBeTruthy();
    expect(screen.queryByText('Deleted in Steno')).toBeNull();
    expect(useButtons()).toHaveLength(0);
  });

  test('offers nothing to replace while sync is off', () => {
    setup(false, '/synthetic/vault', conflicts);
    expect(screen.getByText('Sales/Kickoff')).toBeTruthy();
    expect(useButtons()).toHaveLength(0);
  });
});
