import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { ChatAttachment } from '@/lib/ipc';
import { stepLabel } from './ChatAgentTrail';
import { useComposerAttachments } from './ComposerAttachments';

const chat = { pickAttachments: vi.fn(), attachFiles: vi.fn(), removeAttachment: vi.fn() };
vi.mock('@/lib/ipc', () => ({
  ipc: () => ({ chat, recording: { getPathForFile: (f: File) => (f.name.startsWith('web-') ? '' : `/docs/${f.name}`) } }),
}));

const doc = (id: string): ChatAttachment => ({ id, name: `${id}.pdf`, kind: 'pdf', chars: 10, truncated: false });
const ok = (...ids: string[]) => ({ success: true as const, attachments: ids.map(doc), errors: [] });
const file = (name: string) => new File(['x'], name);
const ids = (list: ChatAttachment[]) => list.map((a) => a.id);
const setup = (owner = 'chat-1') =>
  renderHook((props: { owner: string }) => useComposerAttachments({ owner: props.owner }), { initialProps: { owner } });

beforeEach(() => {
  chat.removeAttachment.mockResolvedValue({ success: true, removed: true });
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

test('a pending document stays with the chat it was added to, also when it finishes after a switch', async () => {
  let finish!: (v: ReturnType<typeof ok>) => void;
  chat.pickAttachments.mockReturnValue(new Promise((r) => { finish = r; }));
  const { result, rerender } = setup();
  act(() => result.current.pick());
  expect(result.current.busy).toBe(true);

  rerender({ owner: 'chat-2' });
  expect(result.current.busy).toBe(false);
  await act(async () => finish(ok('a')));
  expect(result.current.pending).toEqual([]);

  rerender({ owner: 'chat-1' });
  expect(ids(result.current.pending)).toEqual(['a']);
  expect(result.current.busy).toBe(false);
});

test('a second drop waits for the first, and only as many files as fit are read', async () => {
  chat.attachFiles.mockResolvedValueOnce(ok('a', 'b', 'c')).mockResolvedValueOnce(ok('d', 'e'));
  const { result } = setup();
  act(() => {
    result.current.addFiles(['1.txt', '2.txt', '3.txt'].map(file));
    result.current.addFiles(['4.txt', '5.txt', '6.txt'].map(file));
  });
  await waitFor(() => expect(result.current.busy).toBe(false));
  expect(chat.attachFiles.mock.calls[1][0].map((f: File) => f.name)).toEqual(['4.txt', '5.txt']);
  expect(ids(result.current.pending)).toEqual(['a', 'b', 'c', 'd', 'e']);
  expect(result.current.error).toBe('Attach up to 5 files per message.');
});

test('a file with no path says so and never reaches the backend', () => {
  const { result } = setup();
  act(() => result.current.addFiles([file('web-page.txt')]));
  expect(result.current.error).toContain('web-page.txt');
  expect(chat.attachFiles).not.toHaveBeenCalled();
});

test('leaving the page deletes unsent text but not that of a message being sent', async () => {
  chat.pickAttachments.mockResolvedValueOnce(ok('sending')).mockResolvedValueOnce(ok('unsent'));
  const { result, unmount } = setup();
  await act(async () => result.current.pick());
  const sending = result.current.pending;
  act(() => result.current.hold(sending));
  await act(async () => result.current.pick());
  // While the message is being saved its card cannot be removed either.
  act(() => result.current.remove(sending[0]));
  expect(ids(result.current.pending)).toEqual(['sending', 'unsent']);
  unmount();
  expect(chat.removeAttachment.mock.calls.map((c) => c[0])).toEqual(['unsent']);
});

test('sending takes only the documents of that message out of the composer', async () => {
  chat.pickAttachments.mockResolvedValueOnce(ok('a')).mockResolvedValueOnce(ok('b'));
  const { result } = setup();
  await act(async () => result.current.pick());
  const message = result.current.pending;
  await act(async () => result.current.pick());
  act(() => result.current.sent(message));
  expect(ids(result.current.pending)).toEqual(['b']);
  expect(chat.removeAttachment).not.toHaveBeenCalled();
});

test('the trace says when documents were shortened or left out', () => {
  const step = { id: 'context', source: 'context' as const, connection: '', tool: 'notes', title: null, count: 3 };
  expect(stepLabel({ ...step, documents: 2, documentsShortened: 1 })).toBe('Read 2 documents · shortened to fit the model · 3 notes');
  expect(stepLabel({ ...step, documents: 1, documentsMissing: 1 })).toBe('Read 1 document · 3 notes · 1 document was no longer available');
  expect(stepLabel({ ...step, documentsOmitted: 1 })).toBe('Read 3 notes · 1 document left out, too long for the model');
  expect(stepLabel({ ...step, tool: 'none', count: undefined, documentsOmitted: 2 })).toBe('2 documents left out, too long for the model');
});

test('an error stays when the next file, already waiting, is fine', async () => {
  chat.attachFiles
    .mockResolvedValueOnce({ success: true, attachments: [], errors: [{ name: 'locked.pdf', code: 'encrypted', error: 'Password-protected.' }] })
    .mockResolvedValueOnce(ok('b'))
    .mockResolvedValueOnce(ok('c'));
  const { result } = setup();
  act(() => {
    result.current.addFiles([file('locked.pdf')]);
    result.current.addFiles([file('b.txt')]);
  });
  await waitFor(() => expect(result.current.busy).toBe(false));
  expect(ids(result.current.pending)).toEqual(['b']);
  expect(result.current.error).toContain('locked.pdf');
  // The next thing the user does starts afresh.
  await act(async () => result.current.addFiles([file('c.txt')]));
  expect(result.current.error).toBeNull();
});
