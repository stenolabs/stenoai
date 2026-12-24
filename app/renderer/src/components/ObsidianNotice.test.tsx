import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { ObsidianNotice } from './ObsidianNotice';

const h = vi.hoisted(() => ({ getObsidianNoteState: vi.fn(), replaceObsidianCopy: vi.fn() }));
vi.mock('@/lib/ipc', () => ({ ipc: () => ({ settings: h }) }));

const conflict = {
  vaultRelPath: 'Sales/Kickoff.md',
  path: '/vault/Sales/Kickoff.md',
  detectedAt: '2026-11-15T10:00:00.000Z',
  reason: 'external-edit',
  replaceable: true,
};

function setup(state: unknown) {
  h.getObsidianNoteState.mockResolvedValue({ success: true, state });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <ObsidianNotice summaryFile="/out/n1_summary.md" />
    </QueryClientProvider>
  );
}

beforeEach(() => {
  h.getObsidianNoteState.mockReset();
  h.replaceObsidianCopy.mockReset();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

test('names the edited copy and goes away once Steno has replaced it', async () => {
  h.replaceObsidianCopy.mockImplementation(async () => {
    h.getObsidianNoteState.mockResolvedValue({ success: true, state: null });
    return { success: true };
  });
  const { container } = setup({ stem: 'n1', conflict, editedCopy: null });
  expect((await screen.findByRole('status')).textContent).toMatch(
    /^The copy in Obsidian was edited/
  );
  expect(screen.getByText('Sales/Kickoff')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /^Use Steno’s version of/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Replace' }));
  await waitFor(() => expect(container.textContent).toBe(''));
  expect(h.replaceObsidianCopy.mock.calls).toEqual([['n1', '/vault/Sales/Kickoff.md']]);
});

test('still says that the copy is in the trash when the new one could not be written', async () => {
  h.replaceObsidianCopy.mockImplementation(async () => {
    const state = { stem: 'n1', conflict, failureCode: 'ENOSPC' };
    h.getObsidianNoteState.mockResolvedValue({ success: true, state });
    return { success: false, error: 'trashed' };
  });
  setup({ stem: 'n1', conflict });
  fireEvent.click(await screen.findByRole('button', { name: /^Use Steno’s version of/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Replace' }));
  expect(await screen.findByText(/\(ENOSPC\)/)).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toMatch(/trash/i);
  expect(screen.getByRole('button', { name: /^Use Steno’s version of/ })).toBeTruthy();
});

test('does not call a file that may be the user’s own an edited copy', async () => {
  setup({
    stem: 'n1',
    conflict: { ...conflict, replaceable: false },
    editedCopy: 'Sales/Another.md',
  });
  expect((await screen.findByRole('status')).textContent).toMatch(/may not be Steno’s copy/);
  expect(screen.getByText('Sales/Kickoff')).toBeTruthy();
  expect(screen.queryByRole('button')).toBeNull();
});

test('says why a change did not reach the vault', async () => {
  setup({ failureCode: 'EACCES' });
  expect((await screen.findByRole('status')).textContent).toContain('(EACCES)');
  expect(screen.queryByRole('button')).toBeNull();
});

test('goes away when there is nothing to say any more', async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  const { container } = setup({ failureCode: 'EACCES' });
  await screen.findByRole('status');
  h.getObsidianNoteState.mockResolvedValue({ success: true, state: null });
  await act(() => vi.advanceTimersByTimeAsync(4000));
  await waitFor(() => expect(container.textContent).toBe(''));
});

test('names both files when Steno wrote beside an edited copy', async () => {
  setup({ editedCopy: 'Sales/Kickoff.md', vaultRelPath: 'Sales/Kickoff (n1).md' });
  expect((await screen.findByRole('status')).textContent).toBe(
    '“Sales/Kickoff” was edited in Obsidian. Steno keeps its version in “Sales/Kickoff (n1)”.'
  );
});

test('offers to replace only the second copy once both were edited', async () => {
  h.replaceObsidianCopy.mockResolvedValue({ success: true });
  const second = { vaultRelPath: 'Sales/Kickoff (n1).md', path: '/vault/Sales/Kickoff (n1).md' };
  setup({ stem: 'n1', conflict: { ...conflict, ...second }, editedCopy: 'Sales/Kickoff.md' });
  expect(await screen.findByText(/^“Sales\/Kickoff” and Steno’s own copy/)).toBeTruthy();
  fireEvent.click(
    screen.getByRole('button', { name: 'Use Steno’s version of Sales/Kickoff (n1)' })
  );
  fireEvent.click(screen.getByRole('button', { name: 'Replace' }));
  await waitFor(() => expect(h.replaceObsidianCopy.mock.calls).toEqual([['n1', second.path]]));
});
