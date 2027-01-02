import * as React from 'react';
import { afterEach, expect, test, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';

type Handlers = { onChunk?: (c: string) => void; onDone?: () => void };
const h = vi.hoisted(() => ({
  load: vi.fn(),
  save: vi.fn(),
  handlers: null as Handlers | null,
  provider: 'local',
  orgSignedIn: false,
  notSetUp: false,
}));
vi.mock('@/lib/ipc', () => ({
  ipc: () => ({
    chat: { load: h.load, save: h.save },
    subscribeQueryStream: (_id: string, handlers: Handlers) => {
      h.handlers = handlers;
      return () => {};
    },
    query: { chatContext: vi.fn(), cancel: vi.fn() },
  }),
}));
// Render every row: jsdom has no layout for the virtualizer to measure.
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, key: index, start: 0 })),
    getTotalSize: () => 0,
    measureElement: () => {},
    scrollToIndex: () => {},
  }),
}));
vi.mock('@/hooks/useAi', () => ({ useAiProvider: () => ({ data: { ai_provider: h.provider } }) }));
vi.mock('@/hooks/useModels', () => ({ useLocalAiNotSetUp: () => h.notSetUp }));
vi.mock('@/hooks/useOrg', () => ({ useOrgSession: () => ({ data: { signedIn: h.orgSignedIn } }) }));
vi.mock('@/hooks/useRecipes', () => ({ useRecipes: () => [] }));
vi.mock('@/components/MeetingsShell', () => ({
  MeetingsShell: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));
vi.mock('@/components/FolderScopePicker', () => ({
  FolderScopePicker: () => null,
  ORG_SHARED_SCOPE: '__org_shared__',
  GENERAL_SCOPE: '__general__',
}));
vi.mock('@/components/ModelIndicator', () => ({ ModelIndicator: () => null }));
vi.mock('@/components/ChatHistoryRow', () => ({ ChatHistoryRow: () => null }));
vi.mock('@/routes/Chat', () => ({ consumePendingNewChat: () => null }));

const { ChatConversation } = await import('./ChatConversation');
const { ChatTurnPersister } = await import('@/components/ChatTurnPersister');
const { StreamingProvider } = await import('@/hooks/useStreamingQuery');

afterEach(() => {
  cleanup();
  h.provider = 'local';
  h.orgSignedIn = false;
  h.notSetUp = false;
});

const ANSWER = 'The team ships on Friday.';

async function askAndFinish(sessionId: string) {
  h.load.mockResolvedValue({
    success: true,
    data: { sessions: [{ id: sessionId, name: 'Chat', summaryFile: '__global__', messages: [], createdAt: 1, updatedAt: 1 }] },
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <StreamingProvider>
        <ChatTurnPersister />
        <ChatConversation sessionId={sessionId} />
      </StreamingProvider>
    </QueryClientProvider>,
  );
  const input = (await screen.findByRole('textbox')) as HTMLInputElement;
  await waitFor(() => expect(input.disabled).toBe(false));
  fireEvent.change(input, { target: { value: 'When do we ship?' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(h.handlers).not.toBeNull());
  act(() => {
    h.handlers!.onChunk!(ANSWER);
    h.handlers!.onDone!();
  });
}

test('a finished answer shows once while it is being saved, and once after', async () => {
  h.handlers = null;
  let finishSave!: () => void;
  h.save
    .mockReset()
    .mockResolvedValueOnce({ success: true }) // the question
    .mockReturnValueOnce(new Promise((resolve) => { finishSave = () => resolve({ success: true }); })); // the answer
  await askAndFinish('s-saving');

  // The answer is in the session (optimistic cache) while the write is pending.
  await waitFor(() => expect(h.save).toHaveBeenCalledTimes(2));
  await act(() => new Promise((r) => setTimeout(r, 20)));
  expect(screen.getAllByText(ANSWER)).toHaveLength(1);

  await act(async () => finishSave());
  await act(() => new Promise((r) => setTimeout(r, 20)));
  expect(screen.getAllByText(ANSWER)).toHaveLength(1);
});

test('an answer whose save failed stays on screen once', async () => {
  h.handlers = null;
  h.save
    .mockReset()
    .mockResolvedValueOnce({ success: true })
    .mockResolvedValue({ success: false, error: 'disk full' });
  await askAndFinish('s-failed');

  await screen.findByTestId('chat-save-failed', {}, { timeout: 4000 });
  expect(screen.getAllByText(ANSWER)).toHaveLength(1);
});

test('an answer whose save was rejected stays on screen once', async () => {
  h.handlers = null;
  h.save
    .mockReset()
    .mockResolvedValueOnce({ success: true })
    .mockResolvedValueOnce({ success: false, error: 'disk full' })
    .mockRejectedValue(new Error('ipc gone'));
  await askAndFinish('s-rejected');

  await screen.findByTestId('chat-save-failed', {}, { timeout: 4000 });
  expect(screen.getAllByText(ANSWER)).toHaveLength(1);
});

function renderConversation(sessionId: string, scopeFolderId: string | null) {
  h.load.mockResolvedValue({
    success: true,
    data: {
      sessions: [{
        id: sessionId,
        name: 'Chat',
        summaryFile: '__global__',
        scopeFolderId,
        messages: [{ role: 'user', content: 'First question', ts: 1 }],
        createdAt: 1,
        updatedAt: 1,
      }],
    },
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <StreamingProvider>
        <ChatConversation sessionId={sessionId} />
      </StreamingProvider>
    </QueryClientProvider>,
  );
}

// The organisation provider answers every scope, so a chat that started on the
// Chat tab must accept follow-ups outside the shared-notes scope too.
test.each([
  ['all notes', null],
  ['a personal folder', 'folder-1'],
])('a signed-in organisation user can follow up in %s', async (_label, scope) => {
  h.provider = 'adapter';
  h.orgSignedIn = true;
  renderConversation(`s-org-${scope ?? 'all'}`, scope);

  await screen.findByText('First question');
  await waitFor(() => expect((screen.getByRole('textbox') as HTMLInputElement).disabled).toBe(false));
});

test('a signed-out organisation user cannot follow up outside the shared notes', async () => {
  h.provider = 'adapter';
  renderConversation('s-org-signed-out', null);

  await screen.findByText('First question');
  expect((screen.getByRole('textbox') as HTMLInputElement).disabled).toBe(true);
});

test('after "Set up notes later" the chat says so instead of taking a question', async () => {
  h.notSetUp = true;
  renderConversation('s-not-set-up', null);

  await screen.findByText('First question');
  expect(screen.getByTestId('chat-provider-required').textContent).toContain('not set up yet');
  expect((screen.getByRole('textbox') as HTMLInputElement).disabled).toBe(true);
});

test('shared notes are still answered by the organisation after "Set up notes later"', async () => {
  h.notSetUp = true;
  renderConversation('s-not-set-up-org', '__org_shared__');

  await screen.findByText('First question');
  await waitFor(() => expect((screen.getByRole('textbox') as HTMLInputElement).disabled).toBe(false));
  expect(screen.queryByTestId('chat-provider-required')).toBeNull();
});
